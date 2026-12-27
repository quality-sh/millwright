'use strict';

// Named Millwright workload profiles (`--profile=<name>` / `MILLWRIGHT_PROFILE` / `profile` config key).
//
// Profiles are thin, explicit, overridable presets sitting between built-in defaults and
// project config overrides:
//   built-in defaults < named profile defaults < millwright.config.* < MILLWRIGHT_* env < explicit CLI flags.

const PROFILES = Object.freeze({
  compat: Object.freeze({
    workerIsolation: 'process',
    assetCache: false,
    lazyPaint: false,
    v8CodeCache: false,
    fastHeadless: false,
    warmContexts: false,
    packRenderers: Object.freeze({ enabled: false }),
    nodeHosts: '1',
    adaptive: false,
  }),
  balanced: Object.freeze({
    workerIsolation: 'virtual',
    assetCache: true,
    lazyPaint: true,
    v8CodeCache: false,
    warmContexts: true,
    packRenderers: Object.freeze({ enabled: false }),
    nodeHosts: '1',
  }),
  'spa-heavy': Object.freeze({
    workerIsolation: 'virtual',
    assetCache: true,
    lazyPaint: true,
    v8CodeCache: true,
    warmContexts: true,
    packRenderers: Object.freeze({ enabled: false }),
    nodeHosts: '1',
  }),
  'io-dense': Object.freeze({
    workerIsolation: 'virtual',
    assetCache: true,
    lazyPaint: true,
    v8CodeCache: false,
    warmContexts: true,
    packRenderers: Object.freeze({
      enabled: true,
      originMode: 'passthrough',
      hostInvariantAssets: false,
    }),
    adaptive: true,
    nodeHosts: '1',
  }),
});

const VALID_PROFILES = Object.freeze(Object.keys(PROFILES));

// @provenance rule: rule_mw_profile_preset_precedence
/** @param {string | null | undefined} name */
function resolveProfileDefaults(name) {
  if (name === undefined || name === null || name === '')
    return {};
  if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(PROFILES, name)) {
    throw new Error(
      `[millwright] Unknown profile "${name}" (valid profiles: ${VALID_PROFILES.join(', ')})`,
    );
  }
  const preset = PROFILES[/** @type {keyof typeof PROFILES} */ (name)];
  const cloned = { ...preset };
  if (preset.packRenderers) {
    cloned.packRenderers = { ...preset.packRenderers };
  }
  return cloned;
}

module.exports = {
  VALID_PROFILES,
  PROFILES,
  resolveProfileDefaults,
};
