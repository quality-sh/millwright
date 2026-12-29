import type * as Stats from './upstreamStats.js';
import http2 from 'node:http2';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import { PassThrough, type Readable } from 'node:stream';

export type Response = Readable &
  Pick<http.IncomingMessage, 'statusCode' | 'statusMessage' | 'headers' | 'rawHeaders'>;
interface Job {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  headers: http.OutgoingHttpHeaders;
  path: string;
  respond: (res: Response) => void;
  fail: (err: unknown) => void;
  fallback: () => void;
}

class OriginPool {
  private readonly pending: Job[] = [];
  private used = false;
  private active = 0;
  private limit = 0;
  private closed = false;
  private h1 = false;
  private socket: tls.TLSSocket | null = null;
  private session: http2.ClientHttp2Session | null = null;

  constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly metrics: typeof Stats | null,
  ) {}

  enqueue(job: Job) {
    this.pending.push(job);
    this.drain();
  }

  drain() {
    if (this.closed || !this.pending.length) {
      return;
    }
    if (!this.socket && !this.h1) {
      return this.connect();
    }
    while (this.pending.length && (this.h1 || this.active < this.limit)) {
      const job = this.pending.shift();
      if (!job) {
        break;
      }
      this.dispatch(job);
    }
  }
  private dispatch(job: Job) {
    if (job.req.destroyed || job.res.destroyed) {
      job.fail(new Error('Client closed'));
      return;
    }
    try {
      if (this.h1) {
        job.fallback();
      } else {
        this.send(job);
      }
    } catch (err) {
      job.fail(err);
    }
  }

  connect() {
    const socket = (this.socket = tls.connect({
      host: this.host,
      port: this.port,
      servername: net.isIP(this.host) ? undefined : this.host,
      ALPNProtocols: ['h2', 'http/1.1'],
    }));
    this.metrics?.socket(socket);
    socket.once('error', (err: Error) => {
      if (!this.session) {
        this.failPending(err);
      }
    });
    socket.once('close', () => {
      if (this.session || this.socket !== socket) {
        return;
      }
      this.socket = null;
      if (!this.h1) {
        this.failPending(new Error('ALPN connection closed'));
      }
    });
    socket.once('secureConnect', () => {
      if (this.closed) {
        return socket.destroy();
      }
      if (socket.alpnProtocol !== 'h2') {
        this.h1 = true;
        socket.destroy();
        return this.drain();
      }
      const host = net.isIPv6(this.host) ? `[${this.host}]` : this.host;
      const session = (this.session = http2.connect(`https://${host}:${this.port}`, {
        createConnection: () => socket,
        settings: { enablePush: false },
      }));
      this.used = false;
      session.on('remoteSettings', (settings: http2.Settings) => {
        if (session.closed || session.destroyed) {
          return;
        }
        this.limit = Math.min(128, settings.maxConcurrentStreams ?? 128);
        this.drain();
      });
      session.on('goaway', () => {
        this.limit = 0;
        session.close();
      });
      session.on('error', (err: Error) => {
        this.metrics?.error(err, 'session');
        this.failPending(err);
      });
      session.once('close', () => {
        this.session = this.socket = null;
        this.limit = 0;
        this.drain();
      });
    });
  }

  // @provenance rule: rule_mw_h2_replay

  /** @function send */
  send({ req, headers, path, respond, fail }: Job) {
    if (!this.session) {
      throw new Error('No upstream session');
    }
    const { host, ...fields } = headers;
    const stream = this.session.request(
      {
        ':method': req.method,
        ':path': path,
        ':authority': host,
        ...fields,
      },
      { endStream: false },
    );
    this.active++;
    this.metrics?.request('h2', this.used);
    this.used = true;
    let response: PassThrough | undefined;
    let finished = false;
    const abort = (err: Error) => {
      if (finished) {
        return;
      }
      finished = true;
      response?.destroy(err);
      fail(err);
    };
    stream.once('response', (headers, flags, raw) => {
      const statusCode = headers[':status'] || 502;
      delete headers[':status'];
      const rawHeaders = [];
      for (let i = 0; i < raw.length; i += 2) {
        if (!raw[i].startsWith(':')) {
          rawHeaders.push(raw[i], raw[i + 1]);
        }
      }
      const body = Object.assign(new PassThrough(), {
        statusCode,
        statusMessage: http.STATUS_CODES[statusCode] || '',
        headers,
        rawHeaders,
      });
      response = body;
      body.on('error', fail);
      respond(body);
      stream.pipe(response, { end: false });
    });
    stream.on('error', abort);
    stream.once('aborted', () => abort(new Error('Upstream aborted')));
    stream.once('end', () => {
      if (!response || stream.rstCode) {
        return abort(new Error('Upstream reset'));
      }
      finished = true;
      response.end();
    });
    stream.once('close', () => {
      abort(new Error('Upstream closed'));
      this.active--;
      this.drain();
    });
    req.once('aborted', () => stream.destroy());
    req.pipe(stream);
  }

  failPending(err: Error) {
    for (const job of this.pending.splice(0)) {
      job.fail(err);
    }
  }

  close() {
    this.closed = true;
    this.failPending(new Error('Proxy closed'));
    this.session?.destroy();
    this.socket?.destroy();
  }
}

export { OriginPool };
