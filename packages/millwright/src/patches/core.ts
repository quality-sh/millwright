import { pathToFileURL } from 'node:url';
import { replaceExact } from './exact.js';
import path from 'node:path';
import { runtimeDir, lazyPaintDriverPath, timewarpPath } from './runtime.js';
import { patchChannels } from './channels.js';
import { patchStacks } from './stacks.js';

export interface CoreSettings {
  chromiumArm: string;
  lifecycle: boolean;
  strictIsolation: boolean;
  fastStacks: boolean;
  diagnostics: boolean;
  raceStacks: boolean;
  channelFastPath: boolean;
  noStream: boolean;
}

// @provenance rule: rule_mw_mega_stack
// @provenance rule: rule_mw_lazy_world
export function patchCoreBundleJs(source: string, options: CoreSettings) {
  source = patchWorldLifecycle(source, options.chromiumArm, options.lifecycle);
  source = patchStacks(source, options.fastStacks, options.diagnostics, options.raceStacks);
  if (options.channelFastPath) {
    source = patchChannels(source, options.diagnostics);
  }
  source = patchChromiumFeatures(source, options.noStream);
  source = patchIsolation(source, options.strictIsolation);
  return patchPaint(source);
}

function patchWorldLifecycle(source: string, chromiumArm: string, lifecycle: boolean) {
  if (lifecycle || chromiumArm === 'v8-safe' || chromiumArm === 'v8-optin') {
    const pool: string = pathToFileURL(path.join(runtimeDir, 'browserPool.mjs')).href;
    const pipeArgs =
      '\n        chromeArguments.push(`--user-data-dir=${userDataDir}`);\n        chromeArguments.push("--remote-debugging-pipe");';
    source = replaceExact(
      source,
      'chromium-experiment-args',
      'const chromeArguments = this._innerDefaultArgs(options);' + pipeArgs,
      `const chromeArguments = (await import(${JSON.stringify(pool)})).experimentArgs(this._innerDefaultArgs(options), ${JSON.stringify(chromiumArm)});` +
        pipeArgs,
    );
  }
  if (lifecycle) {
    source = replaceExact(
      source,
      'blank-world-init',
      '              this._client._sendMayFail("Page.createIsolatedWorld", {',
      `              const createWorld = () => this._client._sendMayFail("Page.createIsolatedWorld", {`,
    );
    source = replaceExact(
      source,
      'blank-world-defer',
      '                worldName: this._crPage.utilityWorldName\n              });\n            }\n            const isInitialEmptyPage',
      `                worldName: this._crPage.utilityWorldName
              });
              if (this._isMainFrame() && localFrames.length === 1 && ["", ":", "about:blank"].includes(frame.url()))
                frame.__mwCreateWorld = createWorld;
              else
                createWorld();
            }
            const isInitialEmptyPage`,
    );
    source = replaceExact(
      source,
      'blank-world-demand',
      'return this._contextData.get(world).contextPromise.then(',
      `const data = this._contextData.get(world);
        let ready = data.contextPromise;
        if (world === "utility" && this.__mwCreateWorld && !data.context && !this._detachedScope.isClosed()) {
          const create = this.__mwCreateWorld;
          if (!this.__mwPendingWorld) {
            // Only contextCreated confirms the world; a successful command does not.
            const attempt = async () => {
              for (let i = 0; i < 2; ++i) {
                const reply = await create().catch(() => undefined);
                if (reply?.executionContextId || this.__mwCreateWorld !== create || this._detachedScope.isClosed())
                  return data.contextPromise;
              }
              throw new Error("Could not create isolated world");
            };
            const pending = Promise.race([ready, attempt()]).finally(() => {
              if (this.__mwPendingWorld === pending) this.__mwPendingWorld = undefined;
            });
            this.__mwPendingWorld = pending;
          }
          ready = this.__mwPendingWorld;
        }
        return ready.then(`,
    );
    source = replaceExact(
      source,
      'blank-world-clear',
      'contextCreated(world, context2) {',
      'contextCreated(world, context2) {\n        if (world === "utility") this.__mwCreateWorld = undefined;',
    );
  }
  return source;
}

function patchChromiumFeatures(source: string, noStream: boolean) {
  source = replaceExact(
    source,
    'v8-slot-features',
    '        const chromeArguments = [...chromiumSwitches()];\n        chromeArguments.push("--enable-unsafe-swiftshader");',
    `        const chromeArguments = [...chromiumSwitches()];
        if (args.includes("--disable-features=BackgroundResourceFetch")) {
          const prefix = "--disable-features=";
          const index = chromeArguments.findIndex(arg => arg.startsWith(prefix));
          const features = new Set(disabledFeatures);
          for (let i = args.length - 1; i >= 0; --i) {
            if (!args[i].startsWith(prefix)) continue;
            for (const name of args[i].slice(prefix.length).split(",")) features.add(name);
            args.splice(i, 1);
          }
          chromeArguments[index] = prefix + [...features].join(",");
        }
        chromeArguments.push("--enable-unsafe-swiftshader");`,
  );

  if (noStream) {
    source = replaceExact(
      source,
      'experiment-module-cache',
      '    disabledFeatures = [\n',
      '    disabledFeatures = [\n      "ScriptStreaming",\n',
    );
  }

  return source;
}

function patchIsolation(source: string, strictIsolation: boolean) {
  source = replaceExact(
    source,
    'defect-trial-blocks-input-with-force-and-drag',
    'progress3.log(`  performing ${actionName} action`);\n          await action(progress3, point);',
    'progress3.log(`  performing ${actionName} action`);\n          if (!(options.trial && (force || actionName === "move and up" || actionName === "move and down")))\n            await action(progress3, point);',
  );

  source = replaceExact(
    source,
    'reuse-context-hygiene-reset',
    'await this.setStorageState(progress2, this._options.storageState, "resetForReuse");\n        await page?.resetForReuse(progress2);',
    [
      'await this.setStorageState(progress2, this._options.storageState, "resetForReuse");',
      '        await progress2.race(this.clearPermissions()).catch(() => {});',
      '        await progress2.race(this.setGeolocation(this._options.geolocation)).catch(() => {});',
      '        await progress2.race(this.setExtraHTTPHeaders(this._options.extraHTTPHeaders || [])).catch(() => {});',
      '        await progress2.race(this.setOffline(!!this._options.offline)).catch(() => {});',
      '        await page?.resetForReuse(progress2);',
    ].join('\n'),
  );

  source = replaceExact(
    source,
    'security-t1-01-socks-loopback',
    'launchOptions.socksProxyPort = await socksProxy.listen(0);',
    'launchOptions.socksProxyPort = await socksProxy.listen(0, "127.0.0.1");',
  );
  source = replaceExact(
    source,
    'security-t1-01-socks-cleanup-on-launch-error',
    'const browser = await controller.run((progress2) => browserType.launch(progress2, launchOptions), launchOptions.timeout);',
    'let browser;\n        try {\n          browser = await controller.run((progress2) => browserType.launch(progress2, launchOptions), launchOptions.timeout);\n        } catch (launchErr) {\n          if (socksProxy) await socksProxy.close().catch(() => {});\n          throw launchErr;\n        }',
  );

  source = replaceExact(
    source,
    'security-t1-02-filter-launch-options-firefox',
    'firefoxUserPrefs: isUnderTest() || allowUnsafe ? options.firefoxUserPrefs : void 0,',
    'firefoxUserPrefs: allowUnsafe ? options.firefoxUserPrefs : void 0,',
  );
  source = replaceExact(
    source,
    'security-t1-02-filter-launch-options-exec',
    'executablePath: isUnderTest() || allowUnsafe ? options.executablePath : void 0,',
    'executablePath: allowUnsafe ? options.executablePath : void 0,',
  );

  source = replaceExact(
    source,
    'security-t1-03-hide-wspath-json',
    'response2.end(JSON.stringify({\n                wsEndpointPath: this._options.path\n              }));',
    'response2.end(JSON.stringify({\n                ok: true\n              }));',
  );

  source = replaceExact(
    source,
    'security-t1-06-cswsh-origin-port',
    [
      '      _isAllowedOrigin(origin) {',
      '        if (!origin)',
      '          return true;',
      '        try {',
      '          const hostname = new URL(origin).hostname.toLowerCase();',
      '          const bracketed = hostname.includes(":") ? `[${hostname}]` : hostname;',
      '          return this._allowedHosts.has(hostname) || this._allowedHosts.has(bracketed);',
      '        } catch {',
      '          return false;',
      '        }',
      '      }',
    ].join('\n'),
    [
      '      _isAllowedOrigin(origin) {',
      '        if (!origin)',
      '          return true;',
      '        try {',
      '          const parsed = new URL(origin);',
      '          const host = parsed.host.toLowerCase();',
      '          const serverPort = this.server?.address()?.port;',
      '          const originPort = parsed.port || (parsed.protocol === "https:" ? "443" : "80");',
      '          if (serverPort && String(serverPort) !== String(originPort))',
      '            return false;',
      '          const hostname = parsed.hostname.toLowerCase();',
      '          const bracketed = hostname.includes(":") ? `[${hostname}]` : hostname;',
      '          return this._allowedHosts.has(host) || this._allowedHosts.has(hostname) || this._allowedHosts.has(bracketed);',
      '        } catch {',
      '          return false;',
      '        }',
      '      }',
    ].join('\n'),
  );

  source = replaceExact(
    source,
    'security-t1-15-createTempFiles-rootDirName',
    'const tempDirWithRootName = params2.rootDirName ? import_path35.default.join(tmpDir, import_path35.default.basename(params2.rootDirName)) : tmpDir;',
    'const tempDirWithRootName = params2.rootDirName ? (() => { const base = import_path35.default.basename(params2.rootDirName); if (!base || base === "." || base === ".." || base !== params2.rootDirName || /[\\\\/]/.test(params2.rootDirName)) throw new Error("Invalid rootDirName: " + params2.rootDirName); return import_path35.default.join(tmpDir, base); })() : tmpDir;',
  );

  if (strictIsolation) {
    const validate = 'function validateBrowserContextOptions(options, browserOptions) {';
    source = replaceExact(
      source,
      'strict-context-tls',
      validate,
      `${validate}
  if (options.ignoreHTTPSErrors || options.clientCertificates?.length)
    throw new Error("[millwright] --strict-isolation forbids ignoreHTTPSErrors and clientCertificates");`,
    );
  }

  return source;
}

function patchPaint(source: string) {
  const lazyPaintPrelude =
    [
      `const { attachLazyPaintDriver: __mwAttachLazyPaint } = require(${JSON.stringify(lazyPaintDriverPath)});`,
      `const { attachTimewarpCDP: __mwAttachTimewarp } = require(${JSON.stringify(timewarpPath)});`,
    ].join('\n') + '\n';
  source = lazyPaintPrelude + source;

  source = replaceExact(
    source,
    'lazy-paint-crpage-attach',
    'this._mainFrameSession = new FrameSession(this, client, targetId, null);',
    'this._mainFrameSession = new FrameSession(this, client, targetId, null);\n        __mwAttachLazyPaint(client, this._page);\n        __mwAttachTimewarp(client);',
  );

  source = replaceExact(
    source,
    'lazy-paint-focus-layout',
    'async _focus(progress2, resetSelectionIfNotFocused) {',
    [
      'async _focus(progress2, resetSelectionIfNotFocused) {',
      '        const driver = this._page.delegate._mainFrameSession?._client?.__mwLazyPaint;',
      '        if (driver) await progress2.race(driver._flushGeometry());',
    ].join('\n'),
  );

  source = replaceExact(
    source,
    'lazy-paint-explicit-page-cdp-session',
    'return rootSession.attachToTarget(targetId);',
    [
      'const __mwSession = await rootSession.attachToTarget(targetId);',
      '        const __mwPage = page instanceof Page ? page : page._page;',
      '        __mwPage.delegate._mainFrameSession._client.__mwLazyPaint?.wrapSession(__mwSession._session);',
      '        return __mwSession;',
    ].join('\n'),
  );

  source = replaceExact(
    source,
    'lazy-paint-capture-screenshot',
    'const result2 = await progress2.race(this._mainFrameSession._client.send("Page.captureScreenshot", { format: format2, quality, clip, captureBeyondViewport: !fitsViewport }));',
    'const __mwLpCap = this._mainFrameSession._client.__mwLazyPaint;\n        const result2 = await progress2.race(__mwLpCap ? __mwLpCap.withPaint(() => this._mainFrameSession._client.send("Page.captureScreenshot", { format: format2, quality, clip, captureBeyondViewport: !fitsViewport })) : this._mainFrameSession._client.send("Page.captureScreenshot", { format: format2, quality, clip, captureBeyondViewport: !fitsViewport }));',
  );

  source = replaceExact(
    source,
    'lazy-paint-start-screencast',
    [
      '      startScreencast(options) {',
      '        this._mainFrameSession._client.send("Page.startScreencast", {',
    ].join('\n'),
    [
      '      startScreencast(options) {',
      '        if (this._mainFrameSession._client.__mwLazyPaint) this._mainFrameSession._client.__mwLazyPaint.acquireScreencast();',
      '        this._mainFrameSession._client.send("Page.startScreencast", {',
    ].join('\n'),
  );

  source = replaceExact(
    source,
    'lazy-paint-stop-screencast',
    [
      '      stopScreencast() {',
      '        this._mainFrameSession._client._sendMayFail("Page.stopScreencast").catch(() => {',
    ].join('\n'),
    [
      '      stopScreencast() {',
      '        if (this._mainFrameSession._client.__mwLazyPaint) this._mainFrameSession._client.__mwLazyPaint.releaseScreencast();',
      '        this._mainFrameSession._client._sendMayFail("Page.stopScreencast").catch(() => {',
    ].join('\n'),
  );

  source = replaceExact(
    source,
    'lazy-paint-print-to-pdf',
    '        const result2 = await this._client.send("Page.printToPDF", {',
    '        const __mwSendPdf = (p) => this._client.__mwLazyPaint ? this._client.__mwLazyPaint.withPaint(() => this._client.send("Page.printToPDF", p)) : this._client.send("Page.printToPDF", p);\n        const result2 = await __mwSendPdf({',
  );

  return source;
}
