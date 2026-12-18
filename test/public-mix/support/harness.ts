import { playback, storeStub, resetStoreStub } from "./stub-store";
import { resetBridgeStub } from "./stub-bridge";
import { resetMediaStub } from "./stub-media";

export const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

type Timer = { id: number; due: number; interval?: number; fn: () => void };

class FakeAudio extends EventTarget {
  private env: Harness;
  private listeners = new Map<string, Set<(ev: any) => void>>();
  private baseTime = 0;
  private playAt: number | null = null;
  private rate = 1;
  private clockFrozen = false;
  private frozenTime = 0;
  timeQuantumMs = 0;
  rateHistory: Array<{ at: number; rate: number; position: number }> = [];
  paused = true;
  muted = false;
  ended = false;
  seeking = false;
  readyState = 4;
  preservesPitch = true;
  volume = 1;
  loop = false;
  preload = "auto";
  crossOrigin: string | null = null;
  src = "";
  style: Record<string, string> = {};
  removed = false;
  constructor(env: Harness) {
    super(); this.env = env;
    this.rateHistory.push({ at: env.now, rate: this.rate, position: 0 });
  }
  private actualTime() {
    if (this.playAt === null || this.paused) return this.baseTime;
    const elapsed = Math.max(0, this.env.now - this.playAt) * this.rate / 1000;
    return this.baseTime + elapsed;
  }
  get playbackRate() { return this.rate; }
  set playbackRate(value: number) {
    if (!Number.isFinite(value) || value < 0) throw new RangeError("Invalid playbackRate");
    // Integrate the old rate before adopting the new one. A later rate command
    // cannot retroactively rescale time already decoded at the previous rate.
    this.baseTime = this.actualTime();
    if (this.playAt !== null) this.playAt = this.env.now;
    this.rate = value;
    this.rateHistory.push({ at: this.env.now, rate: value, position: this.baseTime });
  }
  get freezeClock() { return this.clockFrozen; }
  set freezeClock(value: boolean) {
    if (value && !this.clockFrozen) this.frozenTime = this.currentTime;
    // Freeze/coalescing affects observations only; the internal decoder timeline
    // keeps advancing and is revealed again when the simulated clock recovers.
    this.clockFrozen = value;
  }
  get currentTime() {
    if (this.clockFrozen) return this.frozenTime;
    const actual = this.actualTime();
    const quantum = this.timeQuantumMs / 1000;
    return Number.isFinite(quantum) && quantum > 0 ? Math.floor(actual / quantum) * quantum : actual;
  }
  set currentTime(value: number) {
    this.baseTime = Number.isFinite(value) ? Math.max(0, value) : 0;
    if (this.clockFrozen) this.frozenTime = this.baseTime;
    if (this.playAt !== null) this.playAt = this.env.now;
    this.dispatchFake("seeking");
    this.seeking = false;
    this.dispatchFake("seeked");
  }
  private dispatchFake(type: string) {
    const ev = new Event(type);
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev);
  }
  addEventListener(type: string, fn: any, _options?: any) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn); this.listeners.set(type, set);
  }
  removeEventListener(type: string, fn: any) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(event: Event) {
    this.dispatchFake(event.type);
    return true;
  }
  play() {
    if (!this.paused) return Promise.resolve();
    this.paused = false; this.playAt = this.env.now;
    if (this.env.deferAudioPlay) return new Promise<void>(resolve => this.env.deferredAudioPlays.push(resolve));
    return Promise.resolve();
  }
  pause() { if (this.paused) return; this.baseTime = this.actualTime(); this.playAt = null; this.paused = true; }
  load() {}
  removeAttribute(name: string) { if (name === "src") this.src = ""; }
  remove() { this.removed = true; this.env.audios = this.env.audios.filter((audio) => audio !== this); }
}

export class FakeButton extends EventTarget {
  disabled = false;
  style: Record<string, string> = {};
  onClick: (() => void) | null = null;
  constructor(public testid: string, private env: Harness) { super(); }
  getBoundingClientRect() { return { width: 24, height: 24, left: 0, top: 0, right: 24, bottom: 24 }; }
  matches(_selector: string) { return false; }
  click() {
    if (this.disabled) return;
    this.env.nativeClicks.push({ testid: this.testid, at: this.env.now });
    this.onClick?.();
  }
}

class FakeDocument extends EventTarget {
  hidden = false;
  documentElement = { dataset: {} as Record<string, string> };
  body = { appendChild: (el: FakeAudio) => { this.env.audios.push(el); } };
  constructor(private env: Harness) { super(); }
  createElement(tag: string) { if (tag === "audio") return new FakeAudio(this.env); return { style: {}, remove() {} } as any; }
  querySelectorAll(selector: string) {
    const match = /^\[data-testid="(.+)"\]$/.exec(selector);
    if (!match) return [];
    const button = this.env.buttons.get(match[1]);
    return button ? [button] : [];
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
}

class FakeWindow extends EventTarget {
  performance = { now: () => this.env.now };
  location = new URL("https://music.example.test/");
  legacyNativeCmder: any;
  constructor(private env: Harness) {
    super();
    this.legacyNativeCmder = { _envAdapter: { callAdapter: (...args: any[]) => this.env.callAdapter(...args) } };
  }
  setTimeout(fn: () => void, ms = 0) { return this.env.addTimer(fn, ms, false); }
  clearTimeout(id: number) { this.env.timers.delete(id); }
  setInterval(fn: () => void, ms = 0) { return this.env.addTimer(fn, ms, true); }
  clearInterval(id: number) { this.env.timers.delete(id); }
}

export type TrackSpec = { id: string; audioId: string; duration: number; playId: string; albumId?: string };
export type NativeClock = {
  load: symbol; at: number; duration: number; playId: string; resourceId: string; trackId: string; audioId: string;
  previous: { at: number; value: number; seq: number };
  progress: { at: number; value: number; seq: number };
  level: { at: number; value: number; seq: number };
};

export class Harness {
  deferAudioPlay = false;
  deferredAudioPlays: Array<() => void> = [];
  now = 0;
  timers = new Map<number, Timer>();
  nextTimer = 1;
  audios: FakeAudio[] = [];
  buttons = new Map<string, FakeButton>();
  nativeClicks: { testid: string; at: number }[] = [];
  adapterCalls: { name: string; args: any[]; at: number }[] = [];
  storage = new Map<string, string>();
  storageWrites: { key: string; value: string }[] = [];
  clock: NativeClock | null = null;
  progressAt = 0;
  progressValue = 0;
  progressSeq = 0;
  levelSeq = 0;
  currentSpec: TrackSpec | null = null;
  onBeforeTimer: (() => void) | null = null;
  onNextClick: (() => void) | null = null;
  deferVolumeAtOrAbove: number | null = null;
  deferVolumeValues: number[] = [];
  deferredVolumeReceipts: number[] = [];
  autoSeekLanding = true;
  onPrevClick: (() => void) | null = null;
  onPlayClick: (() => void) | null = null;
  window: FakeWindow;
  document: FakeDocument;

  constructor() {
    this.window = new FakeWindow(this);
    this.document = new FakeDocument(this);
    this.buttons.set("tid_playbar_play_btn", new FakeButton("tid_playbar_play_btn", this));
    this.buttons.set("tid_playbar_prev_btn", new FakeButton("tid_playbar_prev_btn", this));
    this.buttons.set("tid_playbar_next_btn", new FakeButton("tid_playbar_next_btn", this));
    this.buttons.get("tid_playbar_play_btn")!.onClick = () => this.onPlayClick?.();
    this.buttons.get("tid_playbar_prev_btn")!.onClick = () => this.onPrevClick?.();
    this.buttons.get("tid_playbar_next_btn")!.onClick = () => this.onNextClick?.();
    (this.window as any).__TEST_HOST__ = { playing: null };
    (this.document.body as any).removeChild = (el: FakeAudio) => { this.audios = this.audios.filter((a) => a !== el); };
    this.install();
  }

  install() {
    (globalThis as any).window = this.window;
    (globalThis as any).document = this.document;
    Object.defineProperty(globalThis, "performance", { value: this.window.performance, configurable: true });
    (globalThis as any).getComputedStyle = () => ({ display: "block", visibility: "visible" });
    (globalThis as any).localStorage = {
      getItem: (key: string) => this.storage.get(key) ?? null,
      setItem: (key: string, value: string) => { this.storage.set(String(key), String(value)); this.storageWrites.push({ key: String(key), value: String(value) }); },
      removeItem: (key: string) => { this.storage.delete(String(key)); },
      clear: () => { this.storage.clear(); },
    };
  }

  bump(ms: number) { this.now += Math.max(0, ms); }

  addTimer(fn: () => void, ms: number, interval: boolean) {
    const id = this.nextTimer++;
    this.timers.set(id, { id, due: this.now + Math.max(0, Number(ms) || 0), interval: interval ? Math.max(1, Number(ms) || 0) : undefined, fn });
    return id;
  }

  private advanceHostProgress(now: number) {
    const clock = this.clock;
    if (!clock || now <= this.progressAt) return;
    const playing = storeStub.state?.playing;
    if (Number(playing?.playingState) === 2) {
      const delta = now - this.progressAt;
      const next = Math.min(clock.duration, this.progressValue + delta);
      clock.previous = clock.progress;
      clock.progress = { at: now, value: next, seq: ++this.progressSeq };
      this.progressAt = now;
      this.progressValue = next;
      playback.position = next;
      this.emitRaw("progress", clock.audioId);
    }
  }

  async advance(ms: number) {
    const target = this.now + ms;
    let guard = 0;
    while (guard++ < 100_000) {
      let next: Timer | undefined;
      for (const timer of this.timers.values()) {
        if (timer.due <= target && (!next || timer.due < next.due || (timer.due === next.due && timer.id < next.id))) next = timer;
      }
      if (!next) break;
      this.now = Math.max(this.now, next.due);
      this.advanceHostProgress(this.now);
      this.onBeforeTimer?.();
      if (next.interval !== undefined) next.due = this.now + next.interval;
      else this.timers.delete(next.id);
      next.fn();
      await flush();
    }
    this.now = Math.max(this.now, target);
    this.advanceHostProgress(this.now);
    await flush();
  }

  emitRaw(kind: "level" | "progress", audioId?: string) {
    const hook = (this.window as any).__AMS_STRICT_RAW__;
    if (typeof hook === "function") hook(kind, true, audioId);
  }

  landClock(spec: TrackSpec, position: number, volume: number) {
    const at = this.now;
    const specResource = spec.id;
    const clock: NativeClock = {
      load: Symbol(`${spec.id}_${at}`), at: at - 20, duration: spec.duration, playId: spec.playId,
      resourceId: specResource, trackId: spec.audioId, audioId: spec.audioId,
      previous: { at, value: position, seq: ++this.progressSeq },
      progress: { at: at + 20, value: position + 20, seq: ++this.progressSeq },
      level: { at, value: volume, seq: ++this.levelSeq },
    };
    this.clock = clock;
    this.progressAt = clock.progress.at;
    this.progressValue = clock.progress.value;
    this.now = clock.progress.at;
    (this.window as any).__AMS_NATIVE_CLOCK__ = clock;
    return clock;
  }

  setHostTrack(spec: TrackSpec, options: { position?: number; volume?: number; playingState?: number; emit?: boolean; freshTarget?: boolean } = {}) {
    const position = options.position ?? 0;
    const volume = options.volume ?? playback.volume;
    const startedAt = this.now;
    this.currentSpec = spec;
    const playing = {
      playingState: options.playingState ?? 2,
      playId: spec.playId,
      resourceTrackId: spec.audioId,
      curPlaying: { resourceId: spec.id, track: { id: spec.audioId, duration: spec.duration } },
      playingVolume: volume,
    };
    const state = { playing, playingList: { curPlayingList: [] } };
    const mirror = { track: { id: spec.id, durationMs: spec.duration, albumId: spec.albumId ?? spec.id }, raw: state };
    storeStub.state = state;
    storeStub.store ??= { getState: () => storeStub.state, dispatch: (action: any) => this.dispatchStore(action) };
    storeStub.mirror = mirror;
    playback.position = position;
    (this.window as any).__TEST_HOST__ = state;
    const loadClock = options.freshTarget ? {
      load: Symbol(spec.id), at: startedAt + 1, duration: spec.duration, playId: spec.playId,
      resourceId: spec.id, trackId: spec.audioId, audioId: spec.audioId,
      previous: { at: startedAt + 1, value: position, seq: ++this.progressSeq },
      progress: { at: startedAt + 21, value: position + 20, seq: ++this.progressSeq },
      level: { at: startedAt + 1, value: volume, seq: ++this.levelSeq },
    } : {
      load: Symbol(spec.id), at: startedAt - 60, duration: spec.duration, playId: spec.playId,
      resourceId: spec.id, trackId: spec.audioId, audioId: spec.audioId,
      previous: { at: startedAt - 30, value: Math.max(0, position - 30), seq: ++this.progressSeq },
      progress: { at: startedAt, value: position, seq: ++this.progressSeq },
      level: { at: startedAt - 5, value: volume, seq: ++this.levelSeq },
    };
    (this.window as any).__AMS_NATIVE_CLOCK__ = loadClock;
    this.clock = loadClock;
    this.progressAt = loadClock.progress.at;
    this.progressValue = loadClock.progress.value;
    if (options.freshTarget) this.now = loadClock.progress.at;
    playback.position = this.progressValue;
    if (options.emit) this.emitRaw("progress", spec.audioId);
    return playing;
  }

  dispatchStore(action: any) {
    storeStub.dispatchCalls.push(action);
    const result = storeStub.onDispatch?.(action);
    if (result !== undefined) return result;
    if (action?.type === "playing/setVolume") {
      const v = Number(action.payload?.volume) || 0;
      if (storeStub.state?.playing) storeStub.state.playing.playingVolume = v;
    }
    return true;
  }

  callAdapter(name: string, cb: (...args: any[]) => void, args: any[]) {
    this.adapterCalls.push({ name, args: args.slice(), at: this.now });
    if (name === "audioplayer.setVolume") {
      const value = Number(args[2]);
      this.bump(1);
      cb?.(true);
      if ((this.deferVolumeAtOrAbove !== null && value >= this.deferVolumeAtOrAbove) ||
          this.deferVolumeValues.some((target) => Math.abs(target - value) < 1e-6)) {
        this.deferredVolumeReceipts.push(value);
        return true;
      }
      if (this.clock) this.clock.level = { at: this.now, value, seq: ++this.levelSeq };
      this.emitRaw("level", this.clock?.audioId);
      return true;
    }
    if (name === "audioplayer.seek") {
      const seconds = Number(args[2]);
      const issued = this.now;
      this.bump(1);
      const clock = this.clock;
      if (this.autoSeekLanding && clock && Number.isFinite(seconds)) this.landSeek(issued, seconds * 1000);
      cb?.(true);
      return true;
    }
    cb?.(true);
    return true;
  }

  landSeek(issued: number, target: number) {
    const clock = this.clock;
    if (!clock) return;
    clock.previous = { at: issued, value: target, seq: ++this.progressSeq };
    clock.progress = { at: this.now + 20, value: target + 20, seq: ++this.progressSeq };
    this.progressAt = clock.progress.at;
    this.progressValue = clock.progress.value;
    playback.position = clock.progress.value;
    this.emitRaw("progress", clock.audioId);
  }

  flushDeferredVolumeReceipts() {
    const pending = this.deferredVolumeReceipts.splice(0);
    if (!pending.length) return;
    const value = pending[pending.length - 1];
    this.bump(1);
    if (this.clock) this.clock.level = { at: this.now, value, seq: ++this.levelSeq };
    this.emitRaw("level", this.clock?.audioId);
  }

  adapterWrites(name: string) { return this.adapterCalls.filter((call) => call.name === name); }
  setUserVolume(v: number) {
    const value = Math.max(0, Math.min(1, v));
    playback.volume = value;
    storeStub.persisted = value;
    (this.window as any).__AMS_USER_VOLUME__ = { v: value, until: Date.now() + 60_000 };
    this.storage.set("ams-user-volume", String(value));
  }
  dispose() { for (const timer of this.timers.values()) clearTimeout(timer.id as any); this.timers.clear(); }
}

export async function newHarness(volume = 0.6) {
  resetStoreStub();
  resetBridgeStub();
  resetMediaStub();
  playback.volume = volume;
  const env = new Harness();
  env.setUserVolume(volume);
  return env;
}

export function automaticDecision(from: TrackSpec, target: TrackSpec, fromAudioId = from.audioId) {
  return {
    action: "play",
    target: { resourceId: target.id, trackId: target.audioId, track: { id: target.audioId, name: `Track ${target.id}`, duration: target.duration, lyricId: target.audioId, artists: [{ name: `Artist ${target.id}` }], album: { id: target.albumId ?? target.id, picUrl: `cover-${target.id}.jpg` } } },
    targetId: target.audioId,
    queueRevision: 1,
    nativePlaybackId: JSON.stringify([from.playId, fromAudioId]),
    modePending: false,
    userSeeking: false,
    playbackSession: `${from.playId}:${target.playId}`,
    backendMode: "playOrder",
    shuffle: false,
    repeat: "off",
  };
}

