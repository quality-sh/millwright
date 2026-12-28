const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { setImmediate: tick } = require('node:timers/promises');

function core() {
  const Module = require('node:module');
  const path = require('node:path');
  require('../packages/millwright/src/patchLoader');
  const file = path.join(path.dirname(require.resolve('playwright-core/package.json')), 'lib/coreBundle.js');
  const mod = new Module(file);
  mod.filename = file;
  mod.paths = Module._nodeModulePaths(path.dirname(file));
  mod._compile(require('node:fs').readFileSync(file, 'utf8') + `
    init_frames(); init_crConnection(); init_channelOwner(); init_validator();
    setCoreDir(__dirname); setBoxedStackPrefixes(['/boxed/']);
    module.exports = { Frame, ExecutionContext, ManualPromise, CRSession, ChannelOwner, captureLibraryStackTrace,
      sms: require('./utilsBundle').sourceMapSupport };`, file);
  return mod.exports;
}

const { Frame, ExecutionContext, ManualPromise } = core();
function blank(create) {
  const data = { contextPromise: new ManualPromise() };
  return Object.assign(Object.create(Frame.prototype), {
    _page: { delegate: {} }, _contextData: new Map([['utility', data]]),
    _detachedScope: { isClosed: () => false }, __mwCreateWorld: create,
  });
}
function confirm(frame) {
  const context = Object.create(ExecutionContext.prototype);
  frame.contextCreated('utility', context);
  return context;
}

// @provenance verification: examples
// @provenance rule: rule_mw_lazy_world
test('immediate eval retries transient failure once and shares pending world per popup', async () => {
  for (const page of ['main', 'popup']) {
    let calls = 0;
    const frame = blank(async () => ++calls === 1 ? undefined : { executionContextId: 1 });
    const contexts = [frame.context('utility'), frame.context('utility')];
    await tick();
    assert.equal(calls, 2, page);
    assert.ok(frame.__mwCreateWorld);
    const context = confirm(frame);
    assert.deepEqual(await Promise.all(contexts), [context, context]);
    assert.equal(frame.__mwCreateWorld, undefined);
  }
});

test('navigation wins a pending world creation; detach suppresses retries', async () => {
  for (const detached of [true, false]) {
    const pending = Promise.withResolvers();
    let calls = 0;
    const frame = blank(() => { calls++; return pending.promise; });
    const result = frame.context('utility');
    if (detached) {
      frame._detachedScope.isClosed = () => true;
      frame._contextData.get('utility').contextPromise.resolve({ destroyedReason: 'detached' });
      await assert.rejects(result, /detached/);
    } else assert.equal(await Promise.resolve(confirm(frame)), await result);
    pending.resolve(undefined);
    await tick();
    assert.equal(calls, 1);
  }
});

test('persistent world failure rejects current evaluation and later demand retries', async () => {
  const frame = blank(async () => undefined);
  await assert.rejects(frame.context('utility'), /isolated world/i);
  frame.__mwCreateWorld = async () => ({ executionContextId: 2 });
  const result = frame.context('utility');
  const context = confirm(frame);
  assert.equal(await result, context);
});

async function probe() {
  const { CRSession, ChannelOwner, captureLibraryStackTrace: capture, sms } = core();
  const vm = require('node:vm');
  sms.install({ environment: 'node', handleUncaughtExceptions: false, retrieveSourceMap(file) {
    if (file === '/suite.js') return { url: file, map: { version: 3, sources: ['suite.ts'], names: [], mappings: 'AAKA' } };
  } });
  const mapped = vm.runInThisContext('(capture) => capture()', { filename: '/suite.js' });
  const boxed = vm.runInThisContext('(fn) => fn()', { filename: '/boxed/step.js' });
  const frames = boxed(() => mapped(capture)).frames;
  // Exercise the installed worker's actual test.step({box:true}) location selection.
  const Module = require('node:module');
  const path = require('node:path');
  const root = path.dirname(require.resolve('playwright/package.json'));
  const file = path.join(root, 'lib/worker/workerProcessEntry.js');
  const worker = new Module(file);
  worker.filename = file;
  worker.paths = Module._nodeModulePaths(root);
  globalThis.__MILLWRIGHT_CAPTURE_WORKER_CREATE__ = true;
  worker._compile(require('node:fs').readFileSync(file, 'utf8') + '\nmodule.exports = TestInfoImpl;', file);
  require('playwright-core/lib/coreBundle').utils.setBoxedStackPrefixes([root]);
  const info = { _lastStepId: 0, _steps: [], _stepMap: new Map(), _parentStep: () => null };
  function userStep() {
    return worker.exports.prototype._addStep.call(info, { title: 'box', category: 'test.step', box: true, group: 'internal' });
  }
  const step = mapped(userStep);
  step.complete({ error: new Error('boxed fault') });
  const stepLocation = step.location;
  const stepError = step.error.stack.split('\n')[1];
  const evaluated = eval('capture()').frames.filter(f => f.file.includes('eval'));
  const prepare = Error.prepareStackTrace;
  Error.prepareStackTrace = () => 'Error\n    at custom (/custom.ts:12:4)';
  const custom = capture().frames;
  Error.prepareStackTrace = prepare;
  const session = Object.assign(Object.create(CRSession.prototype), { _connection: { _rawSend: () => 1 }, _callbacks: new Map() });
  async function sendOrigin() { return await session.send('Page.test'); }
  const protocol = [];
  for (const crash of [false, true]) {
    const result = sendOrigin();
    if (crash) session._markAsCrashed();
    else session._onMessage({ id: 1, error: { message: 'fault' } });
    const err = await result.catch(e => e);
    protocol.push([err.type, err.message, err.stack.includes('sendOrigin')]);
  }
  const channel = ChannelOwner.prototype._createChannel.call({ _type: 'Frame', _wrapApiCall: fn => fn({ internal: true }), _validatorToWireContext: () => ({}) }, { fallback: 7 });
  const errors = [];
  for (const value of [null, {}, { url: 1 }]) {
    const err = await channel.goto(value).catch(e => e);
    errors.push([err.name, err.message]);
  }
  console.log(JSON.stringify({ stepLocation, stepError, mapped: frames[0], boxed: frames.some(f => f.file.startsWith('/boxed/')), evaluated, custom, protocol, errors, fallback: channel.fallback, counters: globalThis.__mwFastPathFallbacks }));
}

// @provenance verification: examples
// @provenance rule: rule_mw_mega_stack
test('differential stack and channel behavior across both independent switches', () => {
  let baseline;
  for (const [stack, channel, diagnostics] of ['000', '011', '101', '111', '110']) {
    const result = spawnSync(process.execPath, ['-e', `const core = ${core}; (${probe})();`], { cwd: __dirname, encoding: 'utf8', env: { ...process.env,
      MILLWRIGHT_EXP_STACK_FASTPATH: stack, MILLWRIGHT_EXP_CHANNEL_FASTPATH: channel, MILLWRIGHT_FASTPATH_DIAGNOSTICS: diagnostics } });
    assert.equal(result.status, 0, result.stderr.slice(0, 1000));
    const { counters, ...observed } = JSON.parse(result.stdout);
    baseline ??= observed;
    assert.deepEqual(observed, baseline);
    assert.equal(observed.mapped.file, '/suite.ts');
    assert.equal(observed.mapped.line, 6);
    assert.equal(observed.boxed, false);
    assert.equal(observed.stepLocation.file, '/suite.ts');
    assert.match(observed.stepError, /suite.ts:6:1/);
    assert.ok(observed.protocol.every(p => p[2]));
    assert.ok(observed.errors.every(e => e[1].includes('expected')));
    if (diagnostics === '0') { assert.equal(counters, undefined); continue; }
    if (stack === '1') assert.ok(counters.stack >= 2);
    if (channel === '1') assert.ok(counters.channel >= 1);
  }
});
