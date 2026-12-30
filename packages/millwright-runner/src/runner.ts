#!/usr/bin/env node
import { flags } from './flags.ts';
import { startServers, stopServers, type Server } from './server.ts';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { connect } from 'node:net';
import { request } from 'playwright-core';
import { writeFile, mkdir } from 'node:fs/promises';
import { checkPath } from './dsl.ts';
import { Worker } from 'node:worker_threads';
import { join, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { report } from './report.ts';
import { label, catalog, testId, type Event, type Test } from './results.ts';
import { packed, Supervisor, type Launch } from './engine.ts';
import { schedule, stopScheduler } from './scheduler.ts';
import type { Request, Outcome, Attempt, Reply } from './host.ts';
import type { Group, Plan } from './plan.ts';
import type { Identity } from './dsl.ts';

const supervisor = new Supervisor();
const debugServers = process.env.DEBUG?.includes('pw:webserver');
const shutdowns: (() => Promise<void>)[] = [];
async function available(server: Server, timeout: number) {
  if (server.port) {
    return new Promise<boolean>((done) => {
      const socket = connect(server.port!, 'localhost');
      const end = (ok: boolean) => {
        socket.destroy();
        done(ok);
      };
      socket
        .setTimeout(timeout)
        .once('connect', () => end(true))
        .once('error', () => end(false))
        .once('timeout', () => end(false));
    });
  }
  if (!server.url) return false;
  if (debugServers) console.error('HTTP GET: ' + new URL(server.url).href);
  const api = await request.newContext({ ignoreHTTPSErrors: server.ignoreHTTPSErrors });
  try {
    const res = await api.get(server.url, { timeout, headers: { Accept: '*/*' } });
    return res.status() < 404;
  } catch {
    return false;
  } finally {
    await api.dispose();
  }
}
function launchService(server: Server, cwd: string, vars: NodeJS.ProcessEnv) {
  const child = spawn(server.command, {
    cwd,
    shell: true,
    detached: true,
    env: { ...process.env, ...vars, PLAYWRIGHT_TEST: '1', BROWSER: 'none', ...server.env },
  });
  const ready = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  child
    .once('error', ready.reject)
    .once('exit', (code, signal) => {
      ready.reject(Error(`Process from config.webServer was not able to start. Exit code: ${code ?? signal}`));
    })
    .once('close', () => closed.resolve());
  const pid = child.pid;
  if (pid)
    shutdowns.push(async () => {
      try {
        if (server.gracefulShutdown) {
          const { signal, timeout } = server.gracefulShutdown;
          process.kill(-pid, signal);
          await Promise.race([closed.promise, delay(timeout, undefined, { ref: false })]);
        }
        process.kill(-pid, 'SIGKILL');
      } catch (e) {
        if (!(e instanceof Error && 'code' in e && e.code === 'ESRCH')) throw e;
      }
      await closed.promise;
    });
  if (debugServers) console.error('Process started', pid);
  for (const stream of ['stdout', 'stderr'] as const) {
    const pattern = server.wait?.[stream];
    let text = '';
    child[stream].setEncoding('utf8').on('data', (chunk: string) => {
      if (debugServers || (server[stream] ?? (stream === 'stderr' ? 'pipe' : 'ignore')) === 'pipe')
        process.stderr.write(`[${server.name ?? 'WebServer'}] ${chunk}`);
      if (!pattern) return;
      text = (text + chunk).slice(-65536);
      const match = pattern.exec(stripVTControlCharacters(text));
      if (!match) return;
      for (const [key, value] of Object.entries(match.groups ?? {})) vars[key.toUpperCase()] = value;
      ready.resolve();
    });
  }
  return ready;
}
function standard(server: Server, vars: NodeJS.ProcessEnv) {
  return (
    server.command &&
    !server.wait &&
    !server.gracefulShutdown &&
    !server.ignoreHTTPSErrors &&
    !debugServers &&
    !Object.keys(vars).length
  );
}
async function service(server: Server, plan: Plan, vars: NodeJS.ProcessEnv) {
  const { port, url, timeout = 60000 } = server;
  if (server.command?.trim() === '') throw Error('config.webServer.command cannot be empty');
  if (port && url) throw Error("Exactly one of 'port' or 'url' is required in config.webServer.");
  if (standard(server, vars)) return startServers({ ...plan, webServer: server });
  const end = Date.now() + timeout;
  if (await available(server, Math.min(timeout, 1000))) {
    if (server.reuseExistingServer) return;
    throw Error(
      `${url ?? `http://localhost:${port}`} is already used, make sure that nothing is running on the port/url`,
    );
  }
  if (!server.command) throw Error('config.webServer.command is required to start a server');
  const ready = launchService(server, resolve(plan.configDir, server.cwd ?? '.'), vars);
  return waitForService(server, ready, end, timeout);
}
async function waitForService(server: Server, ready: PromiseWithResolvers<void>, end: number, timeout: number) {
  const { port, url } = server;
  const timer = setTimeout(
    () => ready.reject(Error(`Timed out waiting ${timeout}ms from config.webServer.`)),
    Math.max(1, end - Date.now()),
  );
  try {
    while (port || url) {
      const probe = available(server, Math.max(1, Math.min(1000, end - Date.now())));
      if (await Promise.race([ready.promise.then(() => true), probe])) break;
      if (await Promise.race([ready.promise.then(() => true), delay(100, false)])) break;
    }
    if (!port && !url) await ready.promise;
    if (debugServers) console.error('WebServer available');
  } finally {
    clearTimeout(timer);
  }
}
async function stopServices() {
  stopServers();
  for (const stop of shutdowns.splice(0).reverse()) await stop();
}
let hostErrors = 0;
let reporter: Awaited<ReturnType<typeof report>> | undefined;
const pendingEvents: (Event | Error)[] = [];
function deliver(event: Event | Error) {
  try {
    if (event instanceof Error) {
      if (reporter) {
        reporter.error({ message: event.message, stack: event.stack });
      } else {
        console.error(event);
      }
    } else if (reporter) {
      reporter.event(event);
    } else if (event.kind === 'output') {
      process[event.stream].write(event.chunk);
    }
  } catch (e) {
    console.error(e);
  }
}
function receive(event: Event | Error) {
  if (reporter) {
    deliver(event);
  } else {
    pendingEvents.push(event);
  }
}
function flush() {
  pendingEvents.splice(0).forEach(deliver);
}
type HostMessage =
  { seq: number; result: Reply; error?: Error } | { launch: Launch } | { unowned: Error } | { event: Event };
class Host {
  thread = new Worker(new URL('./host.' + import.meta.url.split('.').at(-1), import.meta.url), {
    argv: process.argv.slice(2),
  });
  seq = 0;
  pending = new Map<number, PromiseWithResolvers<Reply>>();
  exited = false;
  constructor() {
    this.thread.on('message', (message: HostMessage) => {
      if ('event' in message) {
        receive(message.event);
        return;
      }
      if ('launch' in message) {
        void supervisor.serve(message.launch);
        return;
      }
      if ('unowned' in message) {
        hostErrors++;
        receive(message.unowned);
        return;
      }
      const { seq, result, error } = message;
      const call = this.pending.get(seq);
      this.pending.delete(seq);
      if (error) {
        call?.reject(error);
      } else {
        call?.resolve(result);
      }
    });
    this.thread.on('error', (e) => this.fail(e));
    this.thread.on('exit', (code) => this.fail(Error(`Worker exited unexpectedly (${code})`)));
  }
  fail(e: Error) {
    this.exited = true;
    for (const p of this.pending.values()) {
      p.reject(e);
    }
    this.pending.clear();
  }
  call(request: Request) {
    if (this.exited) {
      throw Error('Worker exited unexpectedly');
    }
    const seq = ++this.seq;
    const pending = Promise.withResolvers<Reply>();
    this.pending.set(seq, pending);
    this.thread.postMessage({ seq, request });
    return pending.promise;
  }
  async close() {
    if (this.exited) {
      return;
    }
    try {
      await this.call({ kind: 'close' });
    } finally {
      this.exited = true;
      await this.thread.terminate();
    }
  }
}
let host: Host;
let ready: Promise<Plan>;
let stopping = false;
function start(resume = false) {
  host = new Host();
  ready = host.call({ kind: resume ? 'resume' : 'discover' }).then((reply) => {
    if (reply.kind !== 'plan') {
      throw Error('Expected catalog');
    }
    return reply.plan;
  });
  return ready;
}
async function execute(attempt: Attempt): Promise<Outcome> {
  try {
    if (host.exited && !stopping) {
      start(true);
    }
    await ready;
    const reply = await host.call({ kind: 'attempt', attempt });
    if (reply.kind !== 'result') {
      throw Error('Expected outcome');
    }
    return reply.outcome;
  } catch (e) {
    return {
      status: 'failed',
      expectedStatus: 'passed',
      errors: [{ message: String(e), stack: e instanceof Error ? e.stack : undefined }],
      attachments: [],
      peakOverlap: 0,
    };
  }
}
let worker = 0,
  attemptId = 0;
async function attemptResult(blocked: boolean, attempt: Attempt): Promise<Outcome> {
  if (blocked) {
    return { status: 'skipped', expectedStatus: 'passed', errors: [], attachments: [], peakOverlap: 0 };
  }
  return execute(attempt);
}
function retries(test: Group['tests'][number], result: Outcome) {
  if (!test.rules) return test.retries;
  const matches = (re?: RegExp) =>
    !re || result.errors.some((e) => new RegExp(re).test(stripVTControlCharacters(e.message)));
  return Math.max(0, ...test.rules.filter((r) => matches(r.condition)).map((r) => r.count));
}
function unexpected(result: Outcome) {
  return result.status !== 'skipped' && result.status !== result.expectedStatus;
}
function initialRetry(job: Group) {
  return job.retry ?? 0;
}
function flaky(retry: number, plan: Plan) {
  return retry && plan.failOnFlakyTests;
}
function halt(job: Group, stop: () => boolean, limit: number, count: number) {
  return stopping || stop() || (!job.cleanup && limit > 0 && count >= limit);
}
function nextIndex(group: Group, i: number) {
  return group.tests[i + 1]?.index ?? -1;
}
const projects = new Map<string, Plan['projects'][number]>();
const outputs = new Map<string, number>();
const indices = new Map<number, number>();
function identity(job: Group, i: number, parallelIndex: number, retry: number): Identity {
  const workerIndex = indices.get(parallelIndex) ?? worker++;
  indices.set(parallelIndex, workerIndex);
  const { title, titlePath, tags, annotations, expectTimeout, line, column } = job.tests[i];
  const project = projects.get(job.project)!;
  const file = titlePath[1].replace(/(\.(spec|test))?\.[^.]+$/, '');
  const name = [
    file,
    ...titlePath.slice(2),
    job.project,
    retry ? `retry${retry}` : '',
    job.repeat ? `repeat${job.repeat}` : '',
  ]
    .filter(Boolean)
    .join('-')
    .replace(/[^\w-]+/g, '-');
  const base = join(project.outputDir, name.slice(0, 180) || 'test');
  let outputDir = base;
  while (outputs.has(outputDir)) {
    const count = (outputs.get(base) ?? 0) + 1;
    outputs.set(base, count);
    outputDir = `${base}-${count}`;
  }
  outputs.set(outputDir, 0);
  return {
    testId: testId(job, job.tests[i]),
    attemptId: ++attemptId,
    title,
    titlePath,
    tags,
    annotations,
    expectTimeout,
    project,
    line,
    column,
    repeatEachIndex: job.repeat,
    file: job.file,
    retry,
    workerIndex,
    parallelIndex,
    outputDir,
  };
}
function segment(job: Group, i: number) {
  const serial = job.tests[i].serial;
  let end = i;
  if (serial >= 0) {
    while (job.tests[end + 1]?.serial === serial) {
      end++;
    }
  }
  return end;
}
async function run() {
  const plan = await start();
  if (plan.list && !plan.error) {
    return list(plan);
  }
  return runPlan(plan);
}
function list(plan: Plan) {
  flush();
  const tests = catalog(plan).suite.allTests();
  console.log('Listing tests:');
  for (const test of tests) {
    console.log(`  ${label(test)}`);
  }
  const files = new Set(tests.map((t) => t.location.file)).size;
  console.log(`Total: ${tests.length} test${tests.length === 1 ? '' : 's'} in ${files} file${files === 1 ? '' : 's'}`);
  return hostErrors ? 1 : 0;
}
function configureProxy(plan: Plan) {
  const env = process.env;
  if (!packed && !env.MW_PROXY_BINARY) {
    return;
  }
  const origins = new Set(
    plan.projects.flatMap(({ baseURL }) =>
      typeof baseURL === 'string' && /^https?:/.test(baseURL) ? [new URL(baseURL).origin] : [],
    ),
  );
  if (origins.size === 1) {
    env.MW_SUT_ORIGIN ??= [...origins][0];
  }
  if (env.MW_SUT_ORIGIN && env.MW_PROXY_BINARY) {
    env.MW_ASSET_PROXY = env.MW_PROXY_BINARY;
  }
}
async function runPlan(plan: Plan) {
  configureProxy(plan);
  for (const project of plan.projects) {
    projects.set(project.name, project);
  }
  const output = (reporter = await report(plan));
  flush();
  if (plan.error) {
    output.error({
      message: plan.error.message,
      stack: plan.error.message.startsWith('No tests found') ? String(plan.error) : plan.error.stack,
    });
    return output.finish(1);
  }
  if (plan.globalTimeout) {
    setTimeout(() => terminate(1), plan.globalTimeout).unref();
  }
  try {
    const vars = {};
    for (const server of [plan.webServer ?? []].flat()) await service(server, plan, vars);
    await host.call({ kind: 'setup', vars });
  } catch (e) {
    output.error({
      message: e instanceof Error ? e.message : String(e),
      stack: e instanceof Error ? e.stack : undefined,
    });
    return output.finish(1);
  }
  let failures = 0;
  async function group(job: Group, slot: number, stop: () => boolean, defer: (retry: Group) => void) {
    let count = 0;
    const blocked = new Set<number>();
    for (let start = 0; start < job.tests.length;) {
      if (blocked.has(job.tests[start].index)) {
        start++;
        continue;
      }
      const end = segment(job, start);
      for (let retry = initialRetry(job); ; retry++) {
        let limit: number | undefined;
        let affected: number[] = [];
        for (let i = start; i <= end; i++) {
          if (halt(job, stop, plan.maxFailures, failures)) {
            return count;
          }
          const test = job.tests[i];
          const id = identity(job, i, slot, retry);
          output.begin(id, test);
          const outcome = await attemptResult(limit !== undefined, { id, test, next: nextIndex(job, i) });
          output.end(id, outcome);
          if (unexpected(outcome)) {
            limit = retries(test, outcome);
            affected = outcome.blocked ?? [];
          }
        }
        if (limit === undefined) {
          if (flaky(retry, plan)) {
            failures++;
            count++;
          }
          break;
        }
        indices.delete(slot);
        if (retry >= limit) {
          affected.forEach((i) => blocked.add(i));
          failures++;
          count++;
          break;
        }
        if (plan.deferred) {
          defer({
            ...job,
            key: `${job.key}:retry:${start}:${retry}`,
            retry: retry + 1,
            tests: job.tests.slice(start, end + 1),
          });
          break;
        }
      }
      start = end + 1;
    }
    return count;
  }
  await phases(plan, group);
  if (stopping) {
    return 1;
  }
  await host.close();
  await saveLast(plan, output.suite.allTests(), failures + hostErrors);
  return output.finish(failures + hostErrors);
}
async function saveLast(plan: Plan, tests: Test[], failures: number) {
  const last = join(plan.outputDir, '.last-run.json');
  checkPath(last);
  await mkdir(plan.outputDir, { recursive: true });
  const failedTests = tests.filter((t) => t.outcome() === 'unexpected').map((t) => t.id);
  await writeFile(last, JSON.stringify({ status: failures ? 'failed' : 'passed', failedTests }));
}
async function phases(plan: Plan, group: Parameters<typeof schedule>[1]) {
  const failed = new Set<string>();
  for (const groups of Map.groupBy(plan.groups, (g) => g.phase).values()) {
    if (stopping) {
      return 1;
    }
    indices.clear();
    const job = groups[0];
    if (job.dependencies.some((d) => failed.has(d))) {
      failed.add(job.project);
      continue;
    }
    if (await schedule({ ...plan, groups }, group)) {
      failed.add(job.project);
    }
  }
}
async function shutdown() {
  stopScheduler();
  if (stopping) {
    return;
  }
  try {
    await host?.close();
  } finally {
    flush();
    await stopServices();
    await supervisor.close();
  }
}
function terminate(code: number) {
  if (stopping) {
    return;
  }
  stopping = true;
  flush();
  stopScheduler();
  void Promise.allSettled([
    stopServices(),
    host?.thread.terminate(),
    supervisor.close(),
    reporter?.finish(1, true),
  ]).then(() => process.exit(code));
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => terminate(signal === 'SIGINT' ? 130 : 143));
}
const args = process.argv.slice(2);
const command = ['merge-reports', 'show-report'].includes(args[0]);
if (command || flags.some((a) => ['--watch', '--pause', '--debug', '--ui'].includes(a))) {
  process.exitCode =
    spawnSync('npx', ['playwright', ...(command ? args : ['test', ...args])], { stdio: 'inherit' }).status ?? 1;
} else {
  process.exitCode = await run()
    .finally(shutdown)
    .catch((error) => {
      console.error(error);
      return 1;
    });
}
