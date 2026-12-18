export type DispatchRecord = { type: string; payload?: any };
export const storeStub: any = {
  state: null,
  store: null,
  mirror: null,
  persisted: null,
  dispatchCalls: [] as DispatchRecord[],
  onDispatch: null as null | ((action: DispatchRecord) => unknown),
};
export const playback: any = { paused: false, position: 0, volume: 0.6 };

export function resetStoreStub() {
  storeStub.state = null;
  storeStub.store = null;
  storeStub.mirror = null;
  storeStub.persisted = null;
  storeStub.dispatchCalls = [];
  storeStub.onDispatch = null;
  playback.paused = false;
  playback.position = 0;
  playback.volume = 0.6;
}

export function getNCMState(_verify = false) { return storeStub.state; }
export function getNCMStore(_verify = false) { return storeStub.store; }
export function useNCMStore() { return storeStub.mirror; }
export function readUserVolume() { return storeStub.persisted; }
export function rememberUserVolume(volume: number) {
  const v = Math.max(0, Math.min(1, Number(volume) || 0));
  storeStub.persisted = v;
  (globalThis as any).window.__AMS_USER_VOLUME__ = { v, until: Date.now() + 60_000 };
  try { globalThis.localStorage?.setItem("ams-user-volume", String(v)); } catch { /* offline */ }
}
