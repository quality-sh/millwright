import type { IncomingHttpHeaders as Headers, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import type { Response } from './upstreamH2.js';
import type { Route, SyntheticOriginRouter } from './syntheticOriginRouter.js';

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

export const CACHE_HEADER_EXCLUSIONS = new Set([...HOP_BY_HOP_HEADERS, 'content-length', 'set-cookie']);

function connectionExclusions(base: ReadonlySet<string>, connection: string) {
  const drop = new Set(base);
  for (const token of connection.split(',')) {
    const name = token.trim().toLowerCase();
    if (name) {
      drop.add(name);
    }
  }
  return drop;
}

function stripHopByHopRawHeaders(rawHeaders: string[]) {
  let drop = HOP_BY_HOP_HEADERS;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (rawHeaders[i].toLowerCase() === 'connection') {
      drop = connectionExclusions(drop, rawHeaders[i + 1] || '');
    }
  }
  const out = [];
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i];
    const value = rawHeaders[i + 1];
    if (drop.has(name.toLowerCase())) {
      continue;
    }
    out.push(name, value);
  }
  return out;
}

export function stripHopByHopHeaders(headers: Headers, base = HOP_BY_HOP_HEADERS) {
  const drop = typeof headers.connection === 'string' ? connectionExclusions(base, headers.connection) : base;
  const clean: OutgoingHttpHeaders = {};
  for (const k of Object.keys(headers)) {
    const v = headers[k];
    if (v === undefined) {
      continue;
    }
    if (drop.has(k.toLowerCase())) {
      continue;
    }
    clean[k] = v;
  }
  return clean;
}

export function responseHeaders(upstream: Response, router: SyntheticOriginRouter, route: Route) {
  return upstream.rawHeaders?.length
    ? router.rewriteResponseRawHeaders(stripHopByHopRawHeaders(upstream.rawHeaders), route)
    : router.rewriteResponseHeadersObj(stripHopByHopHeaders(upstream.headers), route);
}

export function bufferResponse(
  upstream: Response,
  client: ServerResponse,
  limit: number,
  onOverflow: () => void,
  complete: (body: Buffer) => void,
) {
  let chunks: Buffer[] | null = [];
  let total = 0;
  upstream.on('data', (chunk: Buffer) => {
    if (chunks) {
      total += chunk.length;
      chunks.push(chunk);
      if (total <= limit) {
        return;
      }
      onOverflow();
      chunk = chunks.length === 1 ? chunk : Buffer.concat(chunks, total);
      chunks = null;
    }
    if (!client.write(chunk)) {
      upstream.pause();
      client.once('drain', () => upstream.resume());
    }
  });
  upstream.on('end', () => {
    if (upstream.destroyed) {
      return;
    }
    if (!chunks) {
      return void client.end();
    }
    complete(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total));
  });
}
