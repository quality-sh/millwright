export {};
declare global {
  var __MILLWRIGHT_HOST_BRIDGE__:
    | {
        notifyV8DirAdd(dir: string): void;
        notifyV8DirDel(dir: string): void;
        hostId: number;
        hostGen: number;
        registerSyntheticOriginAsync(syntheticHost: string, realHost: string): Promise<void>;
        unregisterSyntheticOrigin(syntheticHost: string): void;
      }
    | undefined;
}
