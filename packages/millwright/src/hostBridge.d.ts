/** Installed by the worker host for sharded virtual workers only. */
declare var __MILLWRIGHT_HOST_BRIDGE__: {
  hostId: number;
  hostGen: number;
  registerSyntheticOriginAsync(syntheticHost: string, realHost: string): Promise<void>;
  unregisterSyntheticOrigin(syntheticHost: string): void;
} | undefined;
