import type { NormalizedConfig, Profile } from './types/contracts.js';

const PROFILES: Readonly<Record<Profile, Readonly<NormalizedConfig>>> = Object.freeze({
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

function isProfile(name: string): name is Profile {
  return VALID_PROFILES.includes(name);
}
// @provenance rule: rule_mw_profile_preset_precedence
function resolveProfileDefaults(name?: string | null): NormalizedConfig {
  if (name === undefined || name === null || name === '') {
    return {};
  }
  if (!isProfile(name)) {
    throw new Error(`[millwright] Unknown profile "${name}" (valid profiles: ${VALID_PROFILES.join(', ')})`);
  }
  const preset = PROFILES[name];
  const cloned = { ...preset };
  if (preset.packRenderers) {
    cloned.packRenderers = { ...preset.packRenderers };
  }
  return cloned;
}

export { VALID_PROFILES, PROFILES, resolveProfileDefaults };
