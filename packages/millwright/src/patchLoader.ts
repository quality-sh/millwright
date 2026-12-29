import Module from 'node:module';
import * as core from './patches/core.js';
import type { CoreSettings } from './patches/core.js';
import * as cache from './patches/cache.js';
import * as stacks from './patches/stacks.js';
import * as runner from './patches/runner.js';
import * as fixtures from './patches/fixtures.js';
import * as workers from './patches/workers.js';

function hasCompiler(
  target: Module,
): target is Module & { _compile: (content: string, filename: string) => unknown } {
  return '_compile' in target && typeof target._compile === 'function';
}
declare global {
  var __MILLWRIGHT_PATCH_LOADER_INSTALLED__: boolean | undefined;
  var __mwFastPathFallbacks: { stack: number; channel: number } | undefined;
}

if (!globalThis.__MILLWRIGHT_PATCH_LOADER_INSTALLED__) {
  globalThis.__MILLWRIGHT_PATCH_LOADER_INSTALLED__ = true;

  const strictIsolation = process.env.MILLWRIGHT_STRICT_ISOLATION === '1';
  const defaults = process.env.MILLWRIGHT_MEGA_STACK !== '0';
  const enabled = (value: string | undefined) => (value === undefined ? defaults : value === '1');
  const diagnostics = process.env.MILLWRIGHT_FASTPATH_DIAGNOSTICS === '1';
  if (diagnostics) {
    globalThis.__mwFastPathFallbacks = { stack: 0, channel: 0 };
  }
  const fastStacks = enabled(process.env.MILLWRIGHT_EXP_STACK_FASTPATH);
  const chromiumArm = process.env.MILLWRIGHT_EXPERIMENT_CHROMIUM ?? (defaults ? 'chromium-combo' : '');
  const lifecycle = ['page-lifecycle', 'chromium-combo', 'st-bs-notf'].includes(chromiumArm);

  const coreSettings = () => ({
    chromiumArm,
    lifecycle,
    strictIsolation,
    fastStacks,
    diagnostics,
    raceStacks: enabled(process.env.MILLWRIGHT_EXPERIMENT_RACE_STACKS),
    channelFastPath: enabled(process.env.MILLWRIGHT_EXP_CHANNEL_FASTPATH),
    noStream: process.env.MILLWRIGHT_EXPERIMENT_NO_STREAM === '1',
  });
  const patchCore = core.patchCoreBundleJs;
  let coreBundle: (source: string, settings: CoreSettings, filename: string) => string = patchCore;
  if (process.env.MILLWRIGHT_PATCH_CACHE === '1' && typeof Module.enableCompileCache === 'function') {
    coreBundle = cache.cacheCorePatches(__filename, patchCore);
  }

  function patchPlaywright(content: string, filename: string) {
    const file = filename.includes('\\') ? filename.replaceAll('\\', '/') : filename;
    if (file.endsWith('/playwright-core/lib/coreBundle.js')) {
      return coreBundle(content, coreSettings(), filename);
    }
    if (file.endsWith('/playwright-core/lib/utilsBundle.js')) {
      return stacks.patchUtilsBundleJs(content, fastStacks);
    }
    if (file.endsWith('/playwright/lib/runner/index.js')) {
      return runner.patchRunnerIndexJs(content, lifecycle, enabled(process.env.MILLWRIGHT_WAVE0_PACE));
    }
    if (file.endsWith('/playwright/lib/index.js')) {
      return fixtures.patchPlaywrightIndexJs(content);
    }
    if (!file.includes('/playwright/lib/')) {
      return content;
    }

    if (file.endsWith('/playwright/lib/globals.js')) {
      return workers.patchGlobalsJs(content);
    }
    if (file.endsWith('/playwright/lib/matchers/expect.js')) {
      return workers.patchExpectJs(content);
    }
    if (file.endsWith('/playwright/lib/common/index.js')) {
      return workers.patchCommonIndexJs(content);
    }
    if (file.endsWith('/playwright/lib/worker/workerProcessEntry.js')) {
      return workers.patchWorkerProcessEntryJs(
        content,
        lifecycle,
        enabled(process.env.MILLWRIGHT_EXPERIMENT_STEP_STACKS),
      );
    }
    return content;
  }

  const prototype = Module.prototype;
  if (!hasCompiler(prototype)) {
    throw new Error('Node module compiler unavailable');
  }
  const origCompile = prototype._compile;
  prototype._compile = function millwrightCompile(content: string, filename: string) {
    return origCompile.call(this, patchPlaywright(content, filename), filename);
  };
}
