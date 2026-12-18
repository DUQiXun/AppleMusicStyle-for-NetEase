export const bridgeStub: any = {
  seeking: false,
  manualFrom: "",
  manualBeginCalls: 0,
  automaticDecision: null,
  manualDecision: "auto",
  onAutomaticDecision: null as null | (() => any),
  onManualDecision: null as null | ((reason: string) => any),
};
export function resetBridgeStub() {
  bridgeStub.seeking = false;
  bridgeStub.manualFrom = "";
  bridgeStub.manualBeginCalls = 0;
  bridgeStub.automaticDecision = null;
  bridgeStub.manualDecision = "auto";
  bridgeStub.onAutomaticDecision = null;
  bridgeStub.onManualDecision = null;
}
export function isUserPlaybackSeeking() { return bridgeStub.seeking; }
export function wasRecentManualPlaybackAdvanceFrom(id: string) { return !!id && bridgeStub.manualFrom === id; }
bridgeStub._seekHold = null;
export function beginUserPlaybackSeek() {
  const baseline = getNativePlaybackIdentity();
  if (baseline === null) return null;
  const hold = { baseline };
  bridgeStub._seekHold = hold;
  bridgeStub.seeking = true;
  return {
    pendingHost() { if (hold === bridgeStub._seekHold) bridgeStub.seeking = true; },
    cancel() { if (hold === bridgeStub._seekHold) { bridgeStub._seekHold = null; bridgeStub.seeking = false; } },
  };
}
export function beginManualPlaybackAdvance() {
  bridgeStub.manualBeginCalls++;
  const baseline = getNativePlaybackIdentity();
  if (baseline) bridgeStub.manualFrom = baseline;
  return () => { if (bridgeStub.manualFrom === baseline) bridgeStub.manualFrom = ""; };
}
export function getNativePlaybackIdentity() {
  const playing = (globalThis as any).window?.__TEST_HOST__?.playing;
  if (!playing) return null;
  return JSON.stringify([String(playing.playId ?? ""), String(playing.resourceTrackId ?? "")]);
}
export function getPlaybackDecision(reason: string) {
  if (reason === "automatic") return bridgeStub.onAutomaticDecision?.() ?? bridgeStub.automaticDecision;
  return bridgeStub.onManualDecision?.(reason) ?? {
    action: "native", target: null, targetId: null, modePending: false, userSeeking: bridgeStub.seeking,
    shuffle: false, repeat: "off", backendMode: "playOrder",
  };
}
export function getPlayModeSnapshot() {
  return { shuffle: false, repeat: "off", backendMode: "playOrder", pending: false, available: true };
}
export function installPlayModeBridge() {}
export function stopPlayModeBridge() {}
export function setPlayIntent() { return true; }
