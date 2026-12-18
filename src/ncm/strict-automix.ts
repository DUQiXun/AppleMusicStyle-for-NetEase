// AutoMix only. Native volume has neither device identity nor an applied-write
// token. A call returning true is *not* a receipt. Never grant the second
// deck more headroom on that basis or use an interpolated UI playhead here.
import { getNCMState, getNCMStore } from "./store";
import { getNativeSeekTarget, ncmControls } from "./controls";
import { getNativePlaybackIdentity, isUserPlaybackSeeking, wasRecentManualPlaybackAdvanceFrom } from "./play-mode-bridge";

type Receipt = { at: number; value: number; seq: number };
type Clock = {
	load: symbol; at: number; duration: number; playId: string; resourceId: string; trackId: string; audioId: string;
	previous?: Receipt; progress?: Receipt; level?: Receipt;
};
type Native = NonNullable<ReturnType<typeof getNativeSeekTarget>>;
type Adapter = { callAdapter: (name: string, cb: (...args: unknown[]) => void, args: unknown[]) => unknown };
type HostWindow = Window & {
	__AMS_NATIVE_CLOCK__?: Clock;
	__AMS_STRICT_YIELD__?: (volume: boolean) => void;
	__AMS_STRICT_RAW__?: (kind: "level" | "progress", scoped: boolean, audioId?: string, pending?: boolean) => void;
	__AMS_STRICT_PROOF__?: Proof;
	__AMS_SHELL_GAIN_OWNER__?: symbol;
	__AMS_USER_VOLUME__?: { v: number; until: number };
	__AMS_MIX_VOLUME__?: { value: number; until: number; active: boolean; owner: symbol };
	__AMS_STRICT_RETIRED__?: string;
	__AMS_STRICT_UNPROVEN_OUTPUT__?: WeakSet<Adapter> | WeakMap<Adapter, string>;
	legacyNativeCmder?: { _envAdapter?: Adapter };
};
type Bound = {
	raw: Native; nativeId: string; clock: Clock; adapter: Adapter; method: Adapter["callAdapter"];
};
// Receiver-side markers, not native command IDs. A new seq and receipt
// time distinguish observations after a command from the existing cache.
type Mark = { at: number; progressSeq: number; levelSeq: number };
type Proof = {
	stage: string; at: number; volume?: number;
	position?: number; previousPosition?: number; progressAfterMs?: number;
	progressConfirmed?: boolean; volumeConfirmed?: boolean; targetPosition?: number;
	seekIssued?: boolean; leakMs?: number; confirmMs?: number; volumeProbe?: string;
	timedProofHandledLater?: true;
	reason?: string; driftMs?: number; pairErrorMs?: number;
};
type Transfer = {
	at: number; position: number; targetId: string; targetAudio: string; duration: number;
	repeat?: boolean;
	accepted?: Bound; seek?: Mark; restore?: Mark; issuedAt?: number;
	// Cover handover: mark/rejection for the native master write issued only after
	// the target position is proven.
	coverRestore?: Mark; coverRestoreFailed?: boolean;
	// Same-source handover: native target position is proven while still muted;
	// the transport layer then ramps native/aux gains as a linear complement.
	positionConfirmed?: boolean;
	timelySeekAt?: number;
	confirmedDrift?: Array<{ seq: number; at: number; drift: number }>;
	// Single-flight target-gain write and its last confirmed receipt.
	targetPending?: { level: number; seq: number; at: number };
	targetLevelConfirmed?: number;
	rampLevelConfirmed?: number;
	// Cover handover: aim the seek at the LIVE auxiliary position and allow a
	// bounded number of corrective re-seeks until the native target lands within
	// ALIGN_MS of the still-playing auxiliary deck.
	seekAttempts?: number; seekTarget?: number; verifiedDrift?: number;
	landings?: Array<{ seq: number; at: number; drift: number; offset: number }>;
	seekRefused?: boolean;
	identityPending?: "store-view" | "play-generation" | "resource" | "track" | "duration";
	// At most one same-value confirmation write to the confirmed target. It is
	// optional evidence for Volume only; progress continuity never depends on it.
	levelProbe?: { at: number; seq: number; value: number; state: "sent" | "rejected" };
};
type Attempt = {
	from: Bound; master: number; intent: HostWindow["__AMS_USER_VOLUME__"]; at: number;
	playingAt: number;
	confirmed: number; lastLevel: Receipt;
	waiting?: Receipt; changed: boolean; revoked: boolean; rejected: boolean;
	cut?: Transfer;
	origin: Receipt; lastProgress?: Receipt;
	aux?: { at: number; value: number; from: number; start: number; rate: number; integrated: number };
	auxOutput?: { at: number; value: number };
	auxWasOutput?: boolean;
	wideAuxRate?: number;
};
type Prepare = {
	from: Bound; master: number; intent: HostWindow["__AMS_USER_VOLUME__"];
	mark: Mark; requestedAt: number; deadlineAt: number;
	confirmed?: Receipt;
};

// Kept only by the transport controller for the currently expected successor.
// Native identity and output facade are private proof, never a generic seek hint.
export type AudibleRecovery = {
	fromNativeId: string; targetId: string; targetAudio: string; duration: number;
	positionMs: number; at: number; repeat: boolean;
	from: Bound; intent: HostWindow["__AMS_USER_VOLUME__"];
	master: number; consumed?: boolean;
};

const FRESH_MS = 250;
// Hidden renderers sometimes batch a scoped gain echo behind a 500ms JS stall.
// Never allow another write while one is pending, even during this grace period.
const GAIN_ACK_MS = 750;
// A delayed JS turn must not turn an otherwise valid moving pair into a
// decoder-stall verdict. 1500ms matches the hidden progress watchdog authority.
const MOTION_STALL_MS = 1500;
const ALIGN_MS = 120;
// Coalesced/quantized native progress callbacks (hidden page) can lag the wall
// clock by ~100ms over a few samples while still playing at 1x. Allow that
// cumulative lag, but keep single-pair jitter strict and the hidden watchdog
// (1500ms) as the stall authority.
const PROGRESS_DRIFT_MS = 350;
const ADVANCE_MS = 1800;
// Cover handover: keep the auxiliary deck audible while the muted native target
// loads, seeks and proves its position. Bound the wait so a stuck advance still
// returns to native playback.
const COVER_WAIT_MS = 8000;
// Strict alignment: the cover handoff only accepts the target when the native
// position is within this of the still-playing auxiliary deck.
const STRICT_ALIGN_MS = 18;
// A real host seek lands slightly ahead of the requested position (decoder
// preroll ~150-350 ms observed); the "reachable" bound must allow that or a
// perfectly good seek is classified as timeout.
const SEEK_LAND_TOLERANCE_MS = 450;
const SEEK_WAIT_MS = 900;
const PREPARE_DEADLINE_MS = 2000;
const STARTUP_GRACE_MS = 4000;
// A host switch can briefly report a non-playing state while the native
// session is still being replaced. Only a short dip is tolerated; a real
// pause still stalls motion and fails the normal checks.
const PLAYING_GRACE_MS = 350;
// Give a natural target Volume receipt a brief chance before the optional
// one-shot same-value confirmation. Seeking never waits for either.
const LEVEL_NATURAL_WAIT_MS = 80;
// Real hosts can deliver a short progress burst a few milliseconds before the
// new track's Load/clock exists. That gap may carry the outgoing deck's last
// callbacks or an early target callback. Tolerate only this short pre-binding
// gap; blank ids, unknown sources, post-binding contradictions and user
// intervention still cancel immediately.
const PRE_LOAD_GRACE_MS = 120;
const unit = (v: number) => Number.isFinite(v) && v >= 0 && v <= 1;
const fresh = (r: Receipt | undefined, now: number): r is Receipt =>
	!!r && Number.isFinite(r.at) && r.at <= now && now - r.at <= FRESH_MS &&
	Number.isSafeInteger(r.seq) && r.seq > 0 && Number.isFinite(r.value);
// Explicit zero must be exact; never treat a small nonzero level as a mute.
const same = (a: number, b: number) => a === b || (a > 0 && b > 0 && Math.abs(a - b) <= 1e-7);

function moving(clock: Clock, duration: number, now: number, maxAgeMs = FRESH_MS) {
	const a = clock.previous, b = clock.progress;
	const valid = (r: Receipt | undefined): r is Receipt => !!r && Number.isFinite(r.at) && r.at <= now &&
		now - r.at <= maxAgeMs && Number.isSafeInteger(r.seq) && r.seq > 0 && Number.isFinite(r.value);
	if (!Number.isFinite(clock.duration) || Math.abs(clock.duration - duration) > ALIGN_MS ||
		!valid(a) || !valid(b) || a.at < clock.at || b.at <= a.at || b.seq !== a.seq + 1 ||
		a.value < 0 || b.value > duration || b.value <= a.value) return false;
	const elapsed = b.at - a.at;
	// Quantized/bursty hidden callbacks can deliver 30-60ms of progress in a
	// short burst; ALIGN_MS already bounds the single-pair error elsewhere.
	return Math.abs((b.value - a.value) - elapsed) <= Math.max(ALIGN_MS, elapsed * 0.35);
}

function mark(c: Clock, now: number): Mark {
	return { at: now, progressSeq: c.progress?.seq ?? 0, levelSeq: c.level?.seq ?? 0 };
}
function observedAfter(r: Receipt | undefined, m: Mark, seq: number, now: number) {
	return fresh(r, now) && r.seq > seq && r.at >= m.at;
}
function positionPairAfter(c: Clock, m: Mark, now: number) {
	return observedAfter(c.previous, m, m.progressSeq, now) && observedAfter(c.progress, m, m.progressSeq, now);
}
const nearTarget = (value: number, target: number) => Math.abs(value - target) <= ALIGN_MS;
// Raw progress callbacks carry the decoder time at receipt time. Project that
// sample to `now` before comparing it with a live <audio>.currentTime; otherwise
// callback cadence is mistaken for real drift and causes repeated seeks.
function progressAt(c: Clock, now: number): number | undefined {
	const p = c.progress;
	if (!p || !Number.isFinite(p.value) || !Number.isFinite(p.at) || p.at > now) return undefined;
	// Strict handover never changes the native rate: project the receipt to the
	// comparison instant at 1x instead of inferring a 2x rate from one short pair.
	return p.value + Math.max(0, now - p.at);
}
// A host seek can land with a measured decoder offset. Derive that offset from
// the actual post-seek pair instead of applying a fixed preroll coefficient.
function measuredLandingOffset(c: Clock, seek: Mark, target: number): number | undefined {
	const p1 = c.previous, p2 = c.progress;
	if (!p1 || !p2 || p1.at < seek.at || p2.at <= p1.at) return undefined;
	const o1 = p1.value - (target + (p1.at - seek.at));
	const o2 = p2.value - (target + (p2.at - seek.at));
	if (!Number.isFinite(o1) || !Number.isFinite(o2)) return undefined;
	const offset = (o1 + o2) / 2;
	return Math.max(-SEEK_LAND_TOLERANCE_MS, Math.min(SEEK_LAND_TOLERANCE_MS, offset));
}
// Progress and Volume are confirmed independently. Position continuity requires
// two consecutive raw, post-seek decoder samples that are moving at ~1x, sit at
// or after the frozen auxiliary exit position, and never lead the maximum
// reachable position since the seek was sent.
function progressConfirmedAfterSeek(c: Clock, seek: Mark, target: number, now: number) {
	const p1 = c.previous, p2 = c.progress;
	if (!fresh(p1, now) || !fresh(p2, now)) return false;
	if (p1.seq <= seek.progressSeq || p2.seq <= seek.progressSeq || p2.seq !== p1.seq + 1 ||
		p1.at < seek.at || p2.at <= p1.at) return false;
	if (!Number.isFinite(c.duration) || c.duration <= 0 || p1.value < 0 || p2.value > c.duration) return false;
	const dt = p2.at - p1.at;
	if (dt > 1000 || p2.value <= p1.value || Math.abs((p2.value - p1.value) - dt) > Math.max(ALIGN_MS, dt * 0.35)) return false;
	if (p1.value < target - ALIGN_MS || p2.value < target - ALIGN_MS) return false;
	if (p1.value > target + (p1.at - seek.at) + SEEK_LAND_TOLERANCE_MS) return false;
	if (p2.value > target + (p2.at - seek.at) + SEEK_LAND_TOLERANCE_MS) return false;
	return true;
}

// The auxiliary exits at its actual currentTime, so a post-seek sample should
// reach the frozen position no later than seek.at plus the observed latency.
function seekLeakMs(c: Clock, seek: Mark, target: number, issuedAt: number) {
	const p1 = c.previous;
	if (!p1) return undefined;
	const appliedAt = p1.at - Math.max(0, p1.value - target);
	return Math.max(0, Math.round(appliedAt - issuedAt));
}

function snapshot(w: HostWindow): Bound | undefined {
	const raw = getNativeSeekTarget(), p = getNCMState()?.playing;
	const nativeId = getNativePlaybackIdentity();
	const clock = w.__AMS_NATIVE_CLOCK__, adapter = w.legacyNativeCmder?._envAdapter;
	if (!raw || !clock || typeof clock.load !== "symbol" || !Number.isFinite(clock.at) ||
		!clock.audioId || !nativeId || raw.playId !== clock.playId || raw.trackId !== clock.trackId ||
		raw.resourceId !== clock.resourceId || String(p?.resourceTrackId ?? "") !== raw.trackId ||
		!Number.isFinite(raw.durationMs) || raw.durationMs <= 0 || typeof adapter?.callAdapter !== "function")
		return;
	return { raw, nativeId, clock, adapter, method: adapter.callAdapter };
}
function sameOutputFacade(b: Bound, w: HostWindow) {
	return !!b.raw.store && b.raw.store === getNCMStore(true) &&
		b.adapter === w.legacyNativeCmder?._envAdapter && b.method === b.adapter.callAdapter;
}
function sameLoad(b: Bound, w: HostWindow) {
	return sameOutputFacade(b, w) && w.__AMS_NATIVE_CLOCK__ === b.clock &&
		getNativePlaybackIdentity() === b.nativeId &&
		String(getNCMState()?.playing?.resourceTrackId ?? "") === b.raw.trackId;
}

// Compare phases in wall milliseconds and convert back to B's source time.
function align(p: Parameters<typeof import("./dual-crossfade").alignIncomingBeat>[0]) {
	const bad = { accepted: false, offsetMs: p.requestedOffsetMs, phaseErrorMs: 0 };
	const ra = p.rateA ?? 1, rb = p.rateB;
	if (![p.aPositionMs, p.requestedOffsetMs, p.aBeatOffsetMs, p.bBeatOffsetMs, ra, rb, p.aBpm, p.bBpm]
		.every(Number.isFinite) || Math.min(ra, rb, p.aBpm, p.bBpm) <= 0) return bad;
	const pa = 60000 / p.aBpm, pb = 60000 / p.bBpm;
	const mod = (x: number, y: number) => (x % y + y) % y;
	const wrap = Math.min(pa / ra, pb / rb), limit = p.windowMs ?? wrap / 2;
	const da = mod(p.aPositionMs - p.aBeatOffsetMs, pa) / ra;
	const db = mod(p.requestedOffsetMs - p.bBeatOffsetMs, pb) / rb;
	let error = da - db;
	if (error > wrap / 2) error -= wrap;
	else if (error < -wrap / 2) error += wrap;
	const ms = p.requestedOffsetMs + error * rb;
	return Number.isFinite(ms) && ms >= 0 && Number.isFinite(limit) && limit >= 0 && Math.abs(error) <= limit + 0.001
		? { accepted: true, offsetMs: ms, phaseErrorMs: error } : bad;
}

export function createStrictAutoMix(owner: symbol, cancel: () => void, onPrepared?: () => void, outputLeadMs = 0) {
	const w = window as HostWindow;
	let mix: Attempt | undefined;
	let prepare: Prepare | undefined;
	let failedPrepareLoad: symbol | undefined;
	const owns = () => w.__AMS_SHELL_GAIN_OWNER__ === owner;
	// Old renderers used a session-wide WeakSet. Capture its current failure
	// once, then discard the legacy container so future native generations recover.
	const legacy = w.__AMS_STRICT_UNPROVEN_OUTPUT__;
	if (legacy && typeof (legacy as WeakMap<Adapter, string>).get !== "function") {
		const migrated = new WeakMap<Adapter, string>();
		const adapter = w.legacyNativeCmder?._envAdapter;
		const identity = getNativePlaybackIdentity();
		if (adapter && identity && (legacy as WeakSet<Adapter>).has(adapter)) migrated.set(adapter, identity);
		w.__AMS_STRICT_UNPROVEN_OUTPUT__ = migrated;
	}
	// A failed handoff poisons only the exact native play identity that failed.
	// A new track has a new playId and must be allowed to AutoMix again; the old
	// session-wide adapter mark silently disabled every later transition.
	function unprovenOutput(adapter: Adapter, nativeId: string) {
		const s = w.__AMS_STRICT_UNPROVEN_OUTPUT__;
		if (!s) return false;
		if (typeof (s as WeakMap<Adapter, string>).get === "function") {
			const failed = (s as WeakMap<Adapter, string>).get(adapter);
			return !!failed && failed === nativeId;
		}
		// A legacy container installed by another hot-reloaded instance is
		// migrated at its first bound identity, never retained across tracks.
		const migrated = new WeakMap<Adapter, string>();
		if ((s as WeakSet<Adapter>).has(adapter)) migrated.set(adapter, nativeId);
		w.__AMS_STRICT_UNPROVEN_OUTPUT__ = migrated;
		return migrated.get(adapter) === nativeId;
	}
	function healthy(b: Bound, now: number) {
		// Visibility is not a playback authority. Native progress/volume callbacks keep
		// arriving while the window is minimized, so the mix scheduler must stay alive.
		return owns() && sameOutputFacade(b, w) && !unprovenOutput(b.adapter, b.nativeId) &&
			Number(getNCMState()?.playing?.playingState) === 2 &&
			!isUserPlaybackSeeking() && !wasRecentManualPlaybackAdvanceFrom(b.nativeId) &&
			moving(b.clock, b.raw.durationMs, now);
	}
	const devices = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
	function proof(stage: string, b?: Bound, m?: Mark, extra?: Partial<Proof>) {
		if (!owns()) return;
		if (!b && !extra && w.__AMS_STRICT_PROOF__?.stage === stage) return;
		const c = b?.clock;
		w.__AMS_STRICT_PROOF__ = {
			stage, at: performance.now(),
			...(c?.level ? { volume: c.level.value } : {}),
			...(c?.progress ? { position: c.progress.value } : {}),
			...(c?.previous ? { previousPosition: c.previous.value } : {}),
			...(m && c?.previous ? { progressAfterMs: c.previous.at - m.at } : {}),
			...(extra ?? {}),
		};
	}
	function yieldMix(userVolume = false) {
		if (!mix) {
			if (prepare) failPrepare(userVolume ? "user-volume" : "user-action");
			return;
		}
		// A real user-volume command follows synchronously, so never restore over it.
		if (userVolume) mix.revoked = true;
		proof("cancelled-by-user");
		cancel();
	}
	function deviceChanged() {
		if (!mix) {
			if (prepare) failPrepare("device");
			return;
		}
		mix.revoked = true;
		proof("unconfirmed-output-changed");
		cancel();
	}
	// A real host switch can briefly report a non-playing state while the
	// native session is replaced. Only a short dip is tolerated; motion checks
	// and the grace deadline still stop a real pause.
	function playingOk(a: Attempt, now: number) {
		const state = Number(getNCMState()?.playing?.playingState);
		if (state === 2) { a.playingAt = now; return true; }
		return Number.isFinite(now) && now - a.playingAt <= PLAYING_GRACE_MS;
	}
	// Expiration of an old slider hint is housekeeping, not a new gesture.
	// A new object, even for the same level, always wins over the transition.
	function unchangedVolume(previous: HostWindow["__AMS_USER_VOLUME__"]) {
		const latest = w.__AMS_USER_VOLUME__;
		return latest === previous || (!latest && !!previous && previous.until <= Date.now());
	}
	function validReason(a: Attempt, now: number): string | undefined {
		if (a.revoked) return "revoked";
		if (a.rejected) return "write-rejected";
		if (!owns() || !sameOutputFacade(a.from, w)) return "output-changed";
		if (!unchangedVolume(a.intent)) return "user-volume-intent";
		if (!playingOk(a, now)) return "playing-state";
		if (isUserPlaybackSeeking()) return "user-seeking";
		if (wasRecentManualPlaybackAdvanceFrom(a.from.nativeId)) return "manual-advance";
		return undefined;
	}
	function valid(a: Attempt, now: number) { return !validReason(a, now); }
	// Progress and Volume are independent evidence. A confirmed level receipt
	// stays authoritative while no gain write is in flight; it must not age out
	// merely because the fade gain (and therefore the host Volume event) is
	// unchanged. Any new/contradictory callback is still validated here.
	function currentLevelReason(a: Attempt, now: number): string | undefined {
		const c = a.from.clock, level = c.level, pending = a.waiting;
		if (!level) return "level-missing";
		if (!unit(level.value)) return "level-invalid";
		if (level.at < c.at) return "level-before-load";
		if (level.at < a.lastLevel.at || level.seq < a.lastLevel.seq) return "level-regressed";
		// A just-issued gain write may legitimately still be waiting for its first
		// scoped echo while the previous confirmed receipt ages past FRESH_MS.
		const oldWhilePending = !!pending && level === a.lastLevel && now - pending.at <= GAIN_ACK_MS;
		const settled = !pending && level === a.lastLevel && same(level.value, a.confirmed);
		if ((!fresh(level, now) && !oldWhilePending && !settled)) return "level-stale";
		if (pending && now - pending.at > GAIN_ACK_MS) return "level-pending-timeout";
		if (level.seq === a.lastLevel.seq) return level === a.lastLevel ? undefined : "level-replaced-same-seq";
		// Any contradictory reading, including an out-of-order echo, closes
		// the lane. No "corrective" writes against an external volume change.
		if (pending && same(level.value, a.confirmed) && level.at >= pending.at) {
			// Some hosts repeat a level while its successor is in flight.
			// Reserve the whole old level; this is NOT an acknowledgement.
			a.lastLevel = level;
			return undefined;
		}
		if (!same(level.value, pending?.value ?? a.confirmed)) return pending ? "level-mismatch-pending" : "level-mismatch";
		if (pending && level.at < pending.at) return "level-echo-before-write";
		a.lastLevel = level;
		a.confirmed = level.value;
		a.waiting = undefined;
		return undefined;
	}
	function currentLevel(a: Attempt, now: number) { return currentLevelReason(a, now) === undefined; }
	function clearPrepareHooks() {
		if (w.__AMS_STRICT_YIELD__ === yieldMix) delete w.__AMS_STRICT_YIELD__;
		if (w.__AMS_STRICT_RAW__ === observeRaw) delete w.__AMS_STRICT_RAW__;
		devices?.removeEventListener?.("devicechange", deviceChanged);
	}
	function failPrepare(reason: string) {
		const p = prepare;
		if (!p) return false;
		prepare = undefined;
		failedPrepareLoad = p.from.clock.load;
		clearPrepareHooks();
		if (owns()) {
			w.__AMS_STRICT_RETIRED__ = p.from.nativeId;
			proof("unconfirmed-prepare-" + reason, p.from, p.mark);
		}
		return false;
	}
	function prepareValid(p: Prepare, now: number) {
		return sameLoad(p.from, w) && healthy(p.from, now) && unchangedVolume(p.intent);
	}
	function checkPrepare(now: number): boolean {
		const p = prepare;
		if (!p) return false;
		if (!prepareValid(p, now)) return failPrepare("session");
		const c = p.from.clock, level = c.level;
		if (p.confirmed) {
			// The first scoped receipt remains authoritative while no further
			// callback arrives. A fade can hold the same master gain beyond
			// FRESH_MS, so silence must not age out into a permanent
			// prepare-expired lock. Only a newer contradiction, or a replaced
			// clock without the confirmed receipt, fails here.
			if (level && level !== p.confirmed && level.seq > p.confirmed.seq) {
				if (!same(level.value, p.master)) return failPrepare("mismatch");
				if (level.at < p.requestedAt || level.seq <= p.mark.levelSeq) return failPrepare("expired");
				p.confirmed = level;
			}
			return true;
		}
		if (now > p.deadlineAt) return failPrepare("timeout");
		if (level && level.seq > p.mark.levelSeq && level.at >= p.requestedAt) {
			if (!same(level.value, p.master)) return failPrepare("mismatch");
			if (!fresh(level, now)) return failPrepare("stale");
			p.confirmed = level;
			return true;
		}
		return false;
	}
	function observeRaw(kind: "level" | "progress", scoped: boolean, audioId?: string, pending?: boolean) {
		const now = performance.now();
		if (!mix) {
			if (!prepare) return;
			if (!scoped || !prepareValid(prepare, now)) {
				failPrepare("raw-" + kind);
				return;
			}
			if (kind === "level" && checkPrepare(now)) onPrepared?.();
			return;
		}
		const a = mix, cut = a.cut, dispatched = cut?.issuedAt !== undefined;
		const rejectRaw = () => {
			// A contradictory or unbound callback must not disappear in
			// a later matching heartbeat. Do not write back over it.
			a.revoked = true;
			proof("unconfirmed-raw-" + kind);
			cancel();
		};
		if (!dispatched) {
			// Before Next only the bound outgoing session is authorized.
			if (!scoped || (audioId !== undefined && audioId !== a.from.clock.audioId) ||
				!sameLoad(a.from, w) || (kind === "level" && !currentLevel(a, now))) return rejectRaw();
			return;
		}
		if (!cut || cut.issuedAt === undefined) return rejectRaw();
		const bound = snapshot(w);
		const targetBound = !!bound && bound.clock !== a.from.clock && sameLoad(bound, w);
		// A scoped progress tail from the outgoing deck can arrive before the
		// target Load/clock exists, while the outgoing clock is still the only
		// bound session. With Next in flight, no target bound and no seek issued,
		// that callback carries no usable identity or evidence. Drop it instead
		// of cancelling the relay, but keep user/transport checks authoritative.
		// Once a B clock exists, every blank, foreign or stale ID still aborts.
		if (kind === "progress" && !cut.accepted && !cut.seek && !targetBound && valid(a, now)) return;
		if (audioId === undefined) {
			// Older observer without source classification: only a scoped callback
			// on the still-bound outgoing or already-bound target session is safe.
			if (!scoped) return rejectRaw();
			if (bound && bound.clock === a.from.clock && sameLoad(bound, w)) {
				if (kind === "level" && !currentLevel(a, now)) return rejectRaw();
				return;
			}
			if (bound && bound.nativeId !== a.from.nativeId && sameLoad(bound, w)) {
				if (kind === "level" && !same(bound.clock.level?.value ?? -1, a.master)) return rejectRaw();
				return;
			}
			return rejectRaw();
		}
		// An empty id is never a receipt: local setVolume and unscoped host
		// callbacks arrive that way. It cancels before and after binding.
		if (!audioId) return rejectRaw();
		const isBoundB = !!bound && bound.nativeId !== a.from.nativeId && sameLoad(bound, w);
		const outgoingBound = !!bound && bound.clock === a.from.clock && sameLoad(bound, w);
		if (outgoingBound && scoped && audioId === a.from.clock.audioId) {
			// The host has not replaced the outgoing session yet (a delayed Next
			// acknowledgement). Its own scoped callbacks remain valid.
			if (kind === "level" && !currentLevel(a, now)) return rejectRaw();
			return;
		}
		if (isBoundB) {
			// Once the target clock is bound, every raw callback must belong to
			// that exact session. Foreign/stale sources, blank ids and unscoped
			// callbacks are contradictions and cancel immediately.
			if (!scoped || audioId !== bound.clock.audioId) return rejectRaw();
			if (kind === "level") {
				const level = bound.clock.level;
				// Before the target position is proven the muted target may report 0
				// (inherited) or master (host reset). Once proven, the same-source
				// handover legitimately writes intermediate complementary gains.
				const allowed = cut.positionConfirmed ? unit(level?.value ?? NaN) :
					unit(level?.value ?? NaN) && (same(level!.value, 0) || same(level!.value, a.master));
				if (!level || !allowed || level.at < bound.clock.at) return rejectRaw();
				if (cut.targetPending) {
					const pending = cut.targetPending;
					if (level.seq > pending.seq && level.at >= pending.at) {
						if (!same(level.value, pending.level)) {
							// The host can repeat its last applied level while a new gain
							// is queued. It is neither rejection nor acknowledgement.
							// Keep the single flight and its complementary auxiliary gain.
							if (same(level.value, cut.targetLevelConfirmed ?? 0)) return;
							cut.targetPending = undefined;
							cut.coverRestoreFailed = true;
							return rejectRaw();
						}
						if (cut.coverRestore && same(level.value, a.master)) cut.targetLevelConfirmed = level.value;
						else {
							cut.rampLevelConfirmed = level.value;
							cut.targetLevelConfirmed = level.value;
						}
						cut.targetPending = undefined;
					}
				}
				if (cut.positionConfirmed) onPrepared?.();
			} else {
				const p = bound.clock.progress;
				if (!p || !Number.isFinite(p.value) || p.value < 0 || p.value > bound.clock.duration) return rejectRaw();
				// Remember only the receipt time. The live clock must still prove
				// motion and alignment when a delayed scheduler resumes.
				if (cut.accepted?.clock === bound.clock && cut.seek && !cut.timelySeekAt &&
					p.at < cut.issuedAt + ADVANCE_MS && p.at <= cut.seek.at + SEEK_WAIT_MS &&
					progressConfirmedAfterSeek(bound.clock, cut.seek, cut.seekTarget ?? cut.position, now))
					cut.timelySeekAt = p.at;
			}
			return;
		}
		// No target binding yet. After Next a real host can emit a short burst
		// of raw progress a few milliseconds BEFORE the new Load/clock exists:
		// either the outgoing deck's last unbound callbacks or an early target
		// callback. Tolerate only bounded windows and let target identity be
		// judged once the store/Load aligns.
		const gap = now - cut.issuedAt;
		if (gap < 0) return rejectRaw();
		// A real Load for the current native session exists; Redux is converging.
		if (pending) return gap <= ADVANCE_MS + 50 ? undefined : rejectRaw();
		// The outgoing deck may still emit its last callbacks in the tiny gap
		// before the new Load. Beyond that it is a contradiction, not a tail.
		if (audioId === a.from.clock.audioId) return gap <= PRE_LOAD_GRACE_MS ? undefined : rejectRaw();
		// An early callback that carries the target track's native resource hint
		// is tolerated while alignment is pending, bounded by the advance window.
		const hint = /^(\d+)_/.exec(audioId)?.[1];
		if (hint && (hint === cut.targetId || hint === cut.targetAudio)) return gap <= ADVANCE_MS + 50 ? undefined : rejectRaw();
		// Unknown/foreign source before binding still cancels immediately.
		return rejectRaw();
	}
	function commit(a: Attempt, v: number) {
		if (!unit(v) || !owns() || !sameOutputFacade(a.from, w)) return false;
		const pending = a.waiting;
		const reject = () => {
			// An old negative acknowledgement cannot cancel a later session.
			if (mix !== a) return;
			if (a.waiting === pending) a.waiting = undefined;
			a.rejected = true;
		};
		try {
			const result = a.from.method.call(a.from.adapter, "audioplayer.setVolume", (ack) => {
				// Positive or late replies never authorize another operation.
				if (ack === false) reject();
			}, ["", "", v]);
			if (result && typeof (result as PromiseLike<unknown>).then === "function") {
				void Promise.resolve(result).then(x => { if (x === false) reject(); }, reject);
			}
			if (result === false) reject();
			return result !== false && !a.rejected;
		} catch { reject(); return false; }
	}
	function ready(b: Bound, now: number) {
		const level = b.clock.level;
		return fresh(level, now) && unit(level.value) && level.at >= b.clock.at &&
			moving(b.clock, b.raw.durationMs, now);
	}
	// A prepare receipt already proved the master level for this Load. Once it
	// is confirmed, the same value remains authoritative even if the host goes
	// quiet for longer than FRESH_MS while the gain curve holds steady.
	function readyWithPrepare(b: Bound, master: number, now: number) {
		const p = prepare, level = b.clock.level;
		if (p && p.confirmed && p.from.clock === b.clock && level === p.confirmed &&
			same(level.value, master) && level.at >= b.clock.at &&
			moving(b.clock, b.raw.durationMs, now)) return true;
		return ready(b, now);
	}
	function startupReady(a: Attempt, now: number) {
		const c = a.from.clock, level = c.level;
		if (!level || !unit(level.value) || level.at < c.at || level.seq < a.lastLevel.seq) return false;
		if (!same(level.value, a.master) || now - a.at > STARTUP_GRACE_MS) return false;
		if (level.seq > a.lastLevel.seq) a.lastLevel = level;
		a.confirmed = level.value;
		return moving(c, a.from.raw.durationMs, now, MOTION_STALL_MS);
	}
	function readyForAttemptReason(a: Attempt, now: number): string | undefined {
		const c = a.from.clock, level = c.level;
		if (!level) return "level-missing";
		if (!unit(level.value)) return "level-invalid";
		if (level.at < c.at) return "level-before-load";
		if (level.seq < a.lastLevel.seq) return "level-regressed";
		if (a.waiting) {
			if (now - a.waiting.at > GAIN_ACK_MS) return "level-pending-timeout";
			if (!fresh(level, now) && level !== a.lastLevel) return "level-stale";
			return moving(c, a.from.raw.durationMs, now, MOTION_STALL_MS) ? undefined : "motion-stalled";
		}
		// No write in flight: the last confirmed scoped receipt stays valid even
		// if no new Volume event arrived because the gain did not change. A fresh
		// new receipt is passed through to currentLevel for validation.
		if (level === a.lastLevel && same(level.value, a.confirmed)) {
			return moving(c, a.from.raw.durationMs, now, MOTION_STALL_MS) ? undefined : "motion-stalled";
		}
		if (fresh(level, now)) return moving(c, a.from.raw.durationMs, now, MOTION_STALL_MS) ? undefined : "motion-stalled";
		return "level-stale";
	}
	function readyForAttempt(a: Attempt, now: number) { return readyForAttemptReason(a, now) === undefined; }
	function release() {
		if (!mix) {
			if (prepare) failPrepare("released");
			return;
		}
		const a = mix;
		mix = undefined;
		if (w.__AMS_STRICT_YIELD__ === yieldMix) delete w.__AMS_STRICT_YIELD__;
		if (w.__AMS_STRICT_RAW__ === observeRaw) delete w.__AMS_STRICT_RAW__;
		if (w.__AMS_MIX_VOLUME__?.owner === owner) delete w.__AMS_MIX_VOLUME__;
		devices?.removeEventListener?.("devicechange", deviceChanged);
		if (!owns()) return;
		// Includes aborted attempts and remounts. Never auto-restart the same playId.
		w.__AMS_STRICT_RETIRED__ = a.from.nativeId;
		const stage = w.__AMS_STRICT_PROOF__?.stage;
		if (a.cut?.accepted && stage && sameOutputFacade(a.from, w) &&
			(stage.endsWith("-volume-unknown") || [
				"unconfirmed-target-restarted", "unconfirmed-seek-refused",
				"unconfirmed-seek-timeout", "unconfirmed-target-level", "unconfirmed-raw-level",
			].includes(stage))) {
			// This handoff failed to prove the target session. Keep that exact
			// native play identity on plain native playback (do not play that
			// intro twice), but do not poison the adapter for the rest of the
			// session: a later track has a new playId and may mix again.
			const failedId = a.cut.accepted.nativeId;
			unprovenOutput(a.from.adapter, failedId);
			const marks = (w.__AMS_STRICT_UNPROVEN_OUTPUT__ ??= new WeakMap()) as WeakMap<Adapter, string>;
			marks.set(a.from.adapter, failedId);
		}
		if (stage && !stage.startsWith("observed-") && !stage.startsWith("unconfirmed-") &&
			stage !== "cancelled-by-user") proof("unconfirmed-cancelled");
		if (a.revoked || !a.changed || a.cut?.restore || !unchangedVolume(a.intent)) return;
		try {
			const bound = a.from, level = bound.clock.level;
			if (!sameLoad(bound, w) || !fresh(level, performance.now()) || level.at < bound.clock.at ||
				same(level.value, a.master)) return;
			// A rejected write is not a gain lease. Release the observed A
			// adjustment only. Do not write gain into the new B session.
			// Do not race a pending setter. It may still be applied later,
			// in another session. No host cancellation primitive exists.
			if (!a.waiting && same(level.value, a.confirmed) && level.value < a.master) commit(a, a.master);
		} catch { /* never rebind, replay or send an unscoped retry */ }
	}

	const terminalProof = (stage?: string) => !!stage &&
		(stage.startsWith("observed-") || stage.startsWith("unconfirmed-") || stage === "cancelled-by-user");
	function failCheck(reason: string, extra?: Partial<Proof>) {
		const current = w.__AMS_STRICT_PROOF__?.stage;
		if (!terminalProof(current)) {
			proof("unconfirmed-check-" + reason, mix?.from, undefined, { reason, ...(extra ?? {}) });
		}
		return false;
	}
	// Called by the transport layer before it aborts an active strict attempt so
	// non-check aborts (auxiliary invalid, scheduler gap, watchdog, dispatch
	// refusal, user transport) are recorded with their own reason instead of the
	// generic unconfirmed-cancelled fallback.
	function noteAbort(reason: string) {
		if (!owns() || !mix) return;
		if (terminalProof(w.__AMS_STRICT_PROOF__?.stage)) return;
		proof("unconfirmed-abort-" + reason, mix.from, undefined, { reason });
	}
	function targetMismatch(target: Native, a: Attempt, cut: Transfer): Transfer["identityPending"] {
		if (target.playId === a.from.raw.playId) return "play-generation";
		if (target.resourceId !== cut.targetId) return "resource";
		if (target.trackId !== cut.targetAudio) return "track";
		if (!Number.isFinite(target.durationMs) || target.durationMs <= 0 ||
			Math.abs(target.durationMs - cut.duration) > ALIGN_MS) return "duration";
	}
	function probeEcho(a: Attempt, c: Clock, cut: Transfer) {
		const probe = cut.levelProbe, level = c.level;
		if (!probe || probe.state !== "sent" || !level) return false;
		return level.seq > probe.seq && level.at >= probe.at && level.at >= c.at && same(level.value, a.master);
	}
	// Optional single same-value confirmation on the already-confirmed target.
	// Never sent to another track, never over a changed manual intent, and its
	// absence is recorded as volume-unknown rather than fabricated.
	function maybeConfirmLevel(a: Attempt, b: Bound, cut: Transfer, now: number) {
		if (cut.levelProbe || b.clock.level) return;
		if (!sameLoad(b, w) || !valid(a, now) || !unchangedVolume(a.intent)) return;
		if (cut.issuedAt === undefined || now - cut.issuedAt < LEVEL_NATURAL_WAIT_MS) return;
		const target = getNativeSeekTarget();
		const again = snapshot(w);
		if (!target || target.store !== b.raw.store || target.playId !== b.raw.playId ||
			targetMismatch(target, a, cut) || !moving(b.clock, b.raw.durationMs, now) ||
			getNativePlaybackIdentity() !== b.nativeId ||
			!again || again.clock !== b.clock || again.nativeId !== b.nativeId ||
			again.raw.playId !== b.raw.playId || again.raw.trackId !== b.raw.trackId ||
			again.raw.resourceId !== b.raw.resourceId || !unit(a.master)) return;
		const probe: NonNullable<Transfer["levelProbe"]> = { at: now, seq: 0, value: a.master, state: "sent" };
		cut.levelProbe = probe;
		const reject = () => { if (probe.state === "sent") probe.state = "rejected"; };
		try {
			const result = b.method.call(b.adapter, "audioplayer.setVolume", (ack) => {
				// A positive or late reply is never a Volume receipt.
				if (ack === false) reject();
			}, ["", "", a.master]);
			if (result && typeof (result as PromiseLike<unknown>).then === "function") {
				void Promise.resolve(result).then(x => { if (x === false) reject(); }, reject);
			}
			if (result === false) reject();
		} catch { reject(); }
	}
	function classifySeekFailure(cut: Transfer, now: number) {
		const c = cut.accepted?.clock, seek = cut.seek;
		const target = cut.seekTarget ?? cut.position;
		const p = c?.progress, prev = c?.previous;
		// Post-seek decoder samples stayed near the start of the track instead of
		// reaching the auxiliary position: native restarted from zero.
		if (c && seek && p && prev && p.at >= seek.at && prev.at >= seek.at && fresh(p, now) &&
			p.value < target - ALIGN_MS && prev.value < target - ALIGN_MS &&
			cut.issuedAt !== undefined && p.value <= Math.max(1500, p.at - cut.issuedAt + ALIGN_MS)) return "target-restarted";
		return "seek-timeout";
	}

	// A delayed JS check is not evidence that the decoder was late. Only consume
	// the already-received, still-fresh proof on the very same bound output.
	// This path is read-only: never issue or repeat seek, gain or Next past a deadline.
	function consumeTimelyTargetProof(a: Attempt, cut: Transfer, now: number, aux?: number) {
		const { accepted, seek, issuedAt } = cut;
		if (!accepted || !seek || issuedAt === undefined || cut.seekRefused ||
			!valid(a, now) || unprovenOutput(accepted.adapter, accepted.nativeId) ||
			!sameLoad(accepted, w) || Number(getNCMState()?.playing?.playingState) !== 2 ||
			wasRecentManualPlaybackAdvanceFrom(accepted.nativeId)) return false;
		const b = snapshot(w);
		if (!b || b.nativeId !== accepted.nativeId || b.clock !== accepted.clock ||
			b.raw.store !== a.from.raw.store || targetMismatch(b.raw, a, cut) ||
			b.clock === a.from.clock || b.clock.audioId === a.from.clock.audioId ||
			b.clock.at < issuedAt || b.clock.at > now || !sameLoad(b, w)) return false;
		const c = b.clock, { previous, progress, level } = c;
		if (!Number.isFinite(c.duration) || Math.abs(c.duration - cut.duration) > ALIGN_MS ||
			Math.abs(c.duration - b.raw.durationMs) > ALIGN_MS) return false;
		if (!cut.timelySeekAt || !fresh(previous, now) || !fresh(progress, now) ||
			!progressConfirmedAfterSeek(c, seek, cut.seekTarget ?? cut.position, now) ||
			!level || level.at < c.at || level.at > now || level.at >= issuedAt + ADVANCE_MS ||
			level.at > seek.at + SEEK_WAIT_MS || !Number.isSafeInteger(level.seq) || level.seq <= 0 ||
			!Number.isFinite(level.at) || !unit(level.value) || !same(level.value, a.master) ||
			cut.targetPending || cut.coverRestore || !Number.isFinite(aux) || !(aux! > 0)) return false;
		const drift = progress.value + now - progress.at - aux! - outputLeadMs;
		if (Math.abs(drift) > STRICT_ALIGN_MS ||
			Math.abs(previous.value + now - previous.at - aux! - outputLeadMs) > STRICT_ALIGN_MS) return false;
		const leak = seekLeakMs(c, seek, cut.seekTarget ?? cut.position, issuedAt);
		proof("observed-after-seek", b, seek, { progressConfirmed: true, volumeConfirmed: true,
			targetPosition: Math.round(cut.seekTarget ?? cut.position), seekIssued: true, ...(leak !== undefined ? { leakMs: leak } : {}),
			driftMs: Math.round(drift), confirmMs: Math.round(cut.timelySeekAt - issuedAt), timedProofHandledLater: true,
			volumeProbe: cut.levelProbe ? (probeEcho(a, c, cut) ? "echo" : cut.levelProbe.state) : "none" });
		return true;
	}

	return {
		align,
		captureRecovery(targetId: string, targetAudio: string, duration: number, now: number, repeat = false): AudibleRecovery | undefined {
			const a = mix, output = a?.auxOutput;
			// Never replay a same-track generation through ambiguous reused callback
			// IDs, never carry an uncertain seek/Next, and never infer heard time.
			if (!a || a.cut?.issuedAt !== undefined || repeat || !a.auxWasOutput || !output ||
				!valid(a, now) || !sameLoad(a.from, w) || now < output.at || now - output.at > 1800 ||
				!targetId || !targetAudio || targetId === a.from.raw.resourceId ||
				!Number.isFinite(duration) || output.value < 400 || output.value >= duration - 2000) return;
			return { fromNativeId: a.from.nativeId, targetId, targetAudio, duration,
				positionMs: output.value, at: now, repeat, from: a.from, intent: a.intent, master: a.master };
		},
		recover(r: AudibleRecovery, now: number): "wait" | "done" | "cancel" {
			if (r.consumed || mix || !owns() || now < r.at || now - r.at > 35000 ||
				!sameOutputFacade(r.from, w) || !unchangedVolume(r.intent) ||
				isUserPlaybackSeeking() || wasRecentManualPlaybackAdvanceFrom(r.fromNativeId) ||
				Number(getNCMState()?.playing?.playingState) !== 2) return "cancel";
			const identity = getNativePlaybackIdentity();
			if (identity === r.fromNativeId) return "wait";
			const b = snapshot(w);
			if (!b) return "wait";
			if (b.raw.resourceId !== r.targetId || b.raw.trackId !== r.targetAudio ||
				b.raw.playId === r.from.raw.playId || b.clock.load === r.from.clock.load ||
				b.clock.audioId === r.from.clock.audioId || b.clock.at < r.at ||
				Math.abs(b.raw.durationMs - r.duration) > ALIGN_MS ||
				wasRecentManualPlaybackAdvanceFrom(b.nativeId)) return "cancel";
			if (!sameLoad(b, w) || !moving(b.clock, b.raw.durationMs, now)) return "wait";
			const p = b.clock.progress!, previous = b.clock.previous!;
			const naturalLimit = Math.min(1500, now - b.clock.at + ALIGN_MS);
			if (p.value > naturalLimit || previous.value > naturalLimit || now - b.clock.at > ADVANCE_MS) return "cancel";
			if (p.value >= r.positionMs - ALIGN_MS) return "cancel";
			// Consume before dispatch to prevent synchronous reentry or a refused
			// command from turning into an unbounded delayed seek loop.
			r.consumed = true;
			proof("recovery-seek-requested", b, undefined, { targetPosition: Math.round(r.positionMs), seekIssued: true });
			return ncmControls.seek(r.positionMs / 1000, b.raw) ? "done" : "cancel";
		},
		planningPosition(resource: string, audio: string, now: number, master: number) {
			if (!unit(master) || master === 0) return;
			const from = snapshot(w);
			if (!from || !sameLoad(from, w) || !healthy(from, now) ||
				w.__AMS_STRICT_RETIRED__ === from.nativeId || failedPrepareLoad === from.clock.load) return;
			if (prepare) {
				if (prepare.from.clock !== from.clock) { failPrepare("session"); return; }
				checkPrepare(now);
				if (!prepare) return;
				// Planning only: don't tear down the successor URL/epoch while the
				// same-value receipt is pending. position() and begin() still require it.
			}
			return progressAt(from.clock, now) ?? from.clock.progress!.value;
		},
		position(resource: string, audio: string, now: number, master: number) {
			const c = w.__AMS_NATIVE_CLOCK__;
			const p = getNCMState()?.playing;
			const duration = Number(p?.curPlaying?.track?.duration);
			if (!c || !p || c.resourceId !== resource || c.trackId !== audio ||
				c.playId !== String(p.playId ?? "") || c.trackId !== String(p.resourceTrackId ?? "") ||
				!Number.isFinite(duration) || Number(p.playingState) !== 2 || !moving(c, duration, now)) return;
			if (!mix) {
				const from = snapshot(w);
				if (!from || !sameLoad(from, w) || !healthy(from, now) ||
					w.__AMS_STRICT_RETIRED__ === from.nativeId || failedPrepareLoad === c.load) return;
				if (prepare) {
					if (prepare.from.clock !== c || !checkPrepare(now) || !prepare.confirmed ||
						!same(prepare.confirmed.value, master) ||
						c.level !== prepare.confirmed || c.level.at < c.previous!.at) return;
					return progressAt(c, now) ?? c.progress!.value;
				}
				if (!unit(master) || master === 0 || !fresh(c.level, now) ||
					c.level.at < c.previous!.at || !same(c.level.value, master)) return;
			}
			return progressAt(c, now) ?? c.progress!.value;
		},
		get prepareDeadlineMs() { return PREPARE_DEADLINE_MS; },
		get preparingInitialVolume() { return !!prepare; },
		cancelPreparation() {
			if (!mix && prepare) failPrepare("mode-changed");
		},
		prepareInitialVolume(resource: string, audio: string, nativeId: string, master: number, now: number): boolean {
			if (mix || !owns() || isUserPlaybackSeeking() ||
				wasRecentManualPlaybackAdvanceFrom(nativeId)) return false;
			const from = snapshot(w);
			if (!from || from.raw.resourceId !== resource || from.raw.trackId !== audio ||
				from.nativeId !== nativeId || !sameLoad(from, w) ||
				w.__AMS_STRICT_RETIRED__ === nativeId || failedPrepareLoad === from.clock.load ||
				unprovenOutput(from.adapter, nativeId) ||
				!moving(from.clock, from.raw.durationMs, now)) return false;
			if (prepare) {
				if (prepare.from.clock.load !== from.clock.load) { failPrepare("session"); return false; }
				return checkPrepare(now);
			}
			if (!unit(master) || master === 0) return false;
			const level = from.clock.level;
			if (level && fresh(level, now) && same(level.value, master) && level.at >= from.clock.previous!.at) return true;
			// Cold-start bootstrap: with no scoped receipt for this Load, one same-value
			// request can establish the authoritative native level. If a receipt already
			// belongs to this Load it must match master; never overwrite a contradictory reading.
			if (level && level.at >= from.clock.at && (!unit(level.value) || !same(level.value, master))) return false;
			const p: Prepare = {
				from, master, intent: w.__AMS_USER_VOLUME__,
				mark: mark(from.clock, now), requestedAt: now, deadlineAt: now + PREPARE_DEADLINE_MS,
			};
			prepare = p;
			w.__AMS_STRICT_YIELD__ = yieldMix;
			w.__AMS_STRICT_RAW__ = observeRaw;
			devices?.addEventListener?.("devicechange", deviceChanged);
			const reject = () => { if (prepare === p) failPrepare("rejected"); };
			try {
				const result = from.method.call(from.adapter, "audioplayer.setVolume", (ack) => {
					// Only a false acknowledgement rejects early. Positive/null replies are never receipts.
					if (ack === false) reject();
				}, ["", "", master]);
				if (result && typeof (result as PromiseLike<unknown>).then === "function") {
					void Promise.resolve(result).then(x => { if (x === false) reject(); }, reject);
				}
				if (result === false) { reject(); return false; }
			} catch { failPrepare("threw"); return false; }
			return checkPrepare(now);
		},
		get active() { return !!mix; },
		get crossing() { return !!mix?.cut; },
		retired: (id: string) => !!id && w.__AMS_STRICT_RETIRED__ === id,
		begin(resource: string, audio: string, nativeId: string, master: number, now: number) {
			if (mix || !owns() || !unit(master) || master === 0 ||
				w.__AMS_STRICT_RETIRED__ === nativeId) return false;
			const from = snapshot(w);
			if (!from || from.raw.resourceId !== resource || from.raw.trackId !== audio ||
				from.nativeId !== nativeId || !healthy(from, now) || !readyWithPrepare(from, master, now) || from.clock.level!.at < from.clock.previous!.at ||
				!same(from.clock.level!.value, master)) return false;
			if (prepare) {
				if (prepare.from.clock !== from.clock || !checkPrepare(now) || !prepare.confirmed ||
					from.clock.level !== prepare.confirmed) return false;
			}
			const attempt: Attempt = { from, master, intent: w.__AMS_USER_VOLUME__, at: now, playingAt: now,
				confirmed: from.clock.level!.value, lastLevel: from.clock.level!, origin: from.clock.progress!,
				lastProgress: from.clock.progress, changed: false, revoked: false, rejected: false };
			if (!valid(attempt, now)) return false;
			prepare = undefined;
			mix = attempt;
			w.__AMS_STRICT_YIELD__ = yieldMix;
			w.__AMS_STRICT_RAW__ = observeRaw;
			proof("source-observed", from);
			w.__AMS_MIX_VOLUME__ = { owner, value: master, until: Date.now() + 35000, active: true };
			devices?.addEventListener?.("devicechange", deviceChanged);
			return true;
		},
		check(now: number) {
			const a = mix;
			if (!a) return false;
			if (a.cut) return failCheck("cut-already-issued");
			const invalid = validReason(a, now);
			if (invalid) return failCheck(invalid);
			if (!sameLoad(a.from, w)) return failCheck("session-load-changed");
			if (!a.changed) {
				if (!startupReady(a, now)) return failCheck("startup-not-ready");
			} else {
				const readyReason = readyForAttemptReason(a, now);
				if (readyReason) return failCheck(readyReason);
				const levelReason = currentLevelReason(a, now);
				if (levelReason) return failCheck(levelReason);
			}
			const p = a.from.clock.progress;
			if (!p) return failCheck("progress-missing");
			const last = a.lastProgress;
			if (last && p !== last) {
				if (p.at < last.at) return failCheck("progress-time-regressed");
				if (p.seq <= last.seq) return failCheck("progress-seq-regressed");
				const dt = p.at - last.at;
				const pairError = Math.abs((p.value - last.value) - dt);
				const drift = (p.value - a.origin.value) - (p.at - a.origin.at);
				if (p.value - last.value < -ALIGN_MS) return failCheck("progress-backward", { pairErrorMs: Math.round(pairError), driftMs: Math.round(drift) });
				// `last` is the last sample observed by a previous tick, not
				// necessarily clock.previous. Coalesced/bursty host callbacks can
				// therefore show a larger cross-tick step while the actual adjacent
				// raw pair (already validated by moving()) is continuous. Only reject
				// backward motion or sustained cumulative drift here.
			}
			const drift = (p.value - a.origin.value) - (p.at - a.origin.at);
			if (Math.abs(drift) > PROGRESS_DRIFT_MS) return failCheck("progress-drift", { driftMs: Math.round(drift) });
			a.lastProgress = p;
			return true;
		},
		authorizeWideAuxRate(rate: number, overlapMs: number, now: number) {
			const a=mix;
			if (!a || !owns() || !valid(a,now) || a.changed || a.cut || a.aux || a.wideAuxRate !== undefined ||
				!Number.isFinite(rate) || rate < .75 || rate > 1.25 || Math.abs(rate-1) <= .060001 ||
				!Number.isFinite(overlapMs) || overlapMs < 6500 || overlapMs > 30000) return false;
			a.wideAuxRate=rate;
			return true;
		},
		observeAux(position: number, rate: number, now: number, final: boolean) {
			const a = mix, last = a?.aux, approved=a?.wideAuxRate;
			const low=approved === undefined ? .94 : Math.min(1,approved)-1e-9;
			const high=approved === undefined ? 1.06 : Math.max(1,approved)+1e-9;
			if (!a || !Number.isFinite(position) || position < 0 || !Number.isFinite(rate) || rate < low || rate > high ||
				(final && Math.abs(rate - 1) > 1e-6)) return "invalid";
			let integrated = last?.integrated ?? 0;
			if (last) {
				const dt = now - last.at, delta = position - last.value;
				if (dt < 0 || dt > MOTION_STALL_MS || delta < 0 || Math.abs(rate - last.rate) > .03) return "invalid";
				// Chromium can coalesce currentTime while the audio device keeps playing.
				// Hold both gains on a duplicate, then validate the next advancing sample.
				if (!delta) return "wait";
				integrated += dt * (rate + last.rate) / 2;
				if (Math.abs(delta - dt * (rate + last.rate) / 2) > ALIGN_MS ||
					Math.abs(position - last.start - integrated) > PROGRESS_DRIFT_MS) return "invalid";
			}
			a.aux = { at: now, value: position, from: last?.from ?? now, start: last?.start ?? position, rate, integrated };
			return last ? "moving" : "wait";
		},
		// A warm, muted decoder is not a played intro. Require local output
		// at two successive moving samples; this is path/gain evidence, not PCM.
		observeAuxOutput(output: boolean) {
			const a = mix;
			if (!a?.aux) return;
			const { at, value } = a.aux;
			const previous = a.auxOutput;
			if (!output) { a.auxOutput = undefined; return; }
			if (!previous || at > previous.at) {
				if (previous && value > previous.value) a.auxWasOutput = true;
				a.auxOutput = { at, value };
			}
		},
		// Single flight. On lowering native A, reserve its PREVIOUS level
		// until an actual, fresh, track-scoped Volume event confirms the drop.
		gain(requested: number, now: number) {
			const a = mix;
			if (!a || !unit(requested) || requested > a.master || !this.check(now)) return;
			if (!a.waiting && !same(a.confirmed, requested)) {
				a.waiting = { value: requested, at: now, seq: a.lastLevel.seq };
				if (!commit(a, requested) || mix !== a) return;
				a.changed = true;
				if (!this.check(performance.now())) return;
			}
			// Equal-power crossfade: A and B are normalized to unit POWER (each up to
			// ~0.707 master at midpoint), so B must NOT be capped to master - A (that
			// was the unit-SUM budget which made the mid-crossfade RMS dip ~3 dB).
			// Cap B only at the master level itself; A is already a confirmed write.
			const reserve = Math.max(a.confirmed, a.waiting?.value ?? 0);
			return { cap: a.master, zero: reserve === 0 && !a.waiting };
		},
		cut(targetId: string, targetAudio: string, duration: number, position: number, now: number, repeat = false) {
			const a = mix;
			if (!a || !this.check(now) || a.confirmed !== 0 || a.waiting || !targetId || !targetAudio ||
				!a.auxWasOutput || !a.auxOutput || now - a.auxOutput.at > FRESH_MS ||
				!Number.isFinite(position) || !Number.isFinite(duration) || position <= 400 || position >= duration - 2000 ||
				Math.abs(position - a.auxOutput.value) > ALIGN_MS) return false;
			if (repeat && (targetId !== a.from.raw.resourceId || targetAudio !== a.from.raw.trackId)) return false;
			a.cut = { at: now, position, targetId, targetAudio, duration, repeat };
			return true;
		},
		// Cover handover: the outgoing native deck is already confirmed silent
		// by the crossfade gain curve (confirmed === 0, no write in flight).
		// Dispatch Next while it is still muted and keep the auxiliary deck
		// audible. Restoring the outgoing master before Next was what made the
		// old song tail audible again for ~175 ms right before the switch.
		releaseBeforeNext(now: number): "wait" | "ready" | "abort" {
			const a = mix, cut = a?.cut;
			const fail = (): "abort" => { proof("unconfirmed-source-return"); return "abort"; };
			if (!a || !cut || cut.issuedAt !== undefined || now - cut.at > FRESH_MS ||
				!valid(a, now) || !sameLoad(a.from, w) || !readyForAttempt(a, now)) return fail();
			if (a.waiting || !same(a.confirmed, 0)) return fail();
			cut.restore = undefined;
			cut.coverRestore = undefined;
			cut.coverRestoreFailed = undefined;
			cut.issuedAt = now;
			proof("cover-dispatch", a.from, undefined);
			return "ready";
		},
		noteAbort,
		// True while the cover handover has issued the native master restore write
		// and is waiting for its receipt (aux is still audible until "observed").
		get restoringLevel() { return !!mix?.cut?.coverRestore; },
		// Last native target level confirmed by the host. The transport layer uses
		// this receipt-driven value to keep the same-source auxiliary gain
		// complementary until the final master receipt arrives.
		get targetLevel() {
			const cut = mix?.cut, level = cut?.accepted?.clock.level;
			if (!cut || !cut.positionConfirmed) return undefined;
			if (cut.coverRestore) {
				const m = cut.coverRestore;
				if (level && unit(level.value) && level.at >= m.at && level.seq > m.levelSeq && same(level.value, mix!.master)) return mix!.master;
				return cut.rampLevelConfirmed;
			}
			if (cut.targetLevelConfirmed !== undefined) return cut.targetLevelConfirmed;
			return level && unit(level.value) && (same(level.value, 0) || same(level.value, mix!.master)) ? level.value : undefined;
		},
		get targetPending() {
			const cut = mix?.cut, pending = cut?.targetPending;
			if (!pending) return false;
			if (performance.now() - pending.at > GAIN_ACK_MS) {
				cut!.targetPending = undefined;
				cut!.coverRestoreFailed = true;
				return false;
			}
			return true;
		},
		get pendingReturn() { return !!mix?.cut && mix.cut.issuedAt === undefined; },
		// Cover handover. The auxiliary deck stays audible; the native target
		// loads and seeks SILENTLY (it inherited the muted master). Only after two
		// consecutive raw samples prove the target is at the frozen auxiliary exit
		// position do we write the native master back and wait for its receipt.
		waitForTarget(now: number, auxPositionMs?: number): "wait" | "ready" | "observed" | "unconfirmed" {
			const a = mix, cut = a?.cut;
			const fail = (reason: string, b?: Bound, m?: Mark) => { proof("unconfirmed-" + reason, b, m); return "unconfirmed" as const; };
			if (!a || !cut || cut.issuedAt === undefined || now < cut.issuedAt) return fail("session");
			if (cut.seekRefused) return fail("seek-refused", cut.accepted, cut.seek);
			if (a.revoked || a.rejected || !owns() || !sameOutputFacade(a.from, w) ||
				!unchangedVolume(a.intent) || isUserPlaybackSeeking() ||
				wasRecentManualPlaybackAdvanceFrom(a.from.nativeId) || !playingOk(a, now)) return fail("session", cut.accepted, cut.seek);
			// Every path, including the final restore, must expire its pending
			// write. The transport no longer reads targetPending after requesting
			// master, so a timeout hidden only in that getter could wait forever.
			if (cut.targetPending && now - cut.targetPending.at > GAIN_ACK_MS) {
				cut.targetPending = undefined;
				cut.coverRestoreFailed = true;
			}
			if (cut.coverRestoreFailed) return fail("target-level", cut.accepted, cut.seek);
			if (now - cut.issuedAt >= COVER_WAIT_MS) {
				if (consumeTimelyTargetProof(a, cut, now, auxPositionMs)) return "observed";
				if (cut.positionConfirmed) return fail("target-level", cut.accepted, cut.seek);
				if (cut.seek) return fail(classifySeekFailure(cut, now), cut.accepted, cut.seek);
				return fail(cut.identityPending ? "target-identity" : "advance-timeout", cut.accepted);
			}
			if (cut.positionConfirmed && cut.accepted) {
				if (!sameLoad(cut.accepted, w) || getNativePlaybackIdentity() !== cut.accepted.nativeId) return fail("target-session", cut.accepted);
				// Initial alignment is not a perpetual motion proof. A stalled
				// decoder must not take over merely because its gain echo arrived.
				const clock = cut.accepted.clock;
				if (fresh(clock.progress, now) && clock.previous && clock.progress.at - clock.previous.at > FRESH_MS &&
					clock.progress.at - clock.previous.at < MOTION_STALL_MS && clock.progress.value > clock.previous.value &&
					clock.progress.seq === clock.previous.seq + 1) {
					cut.confirmedDrift = [];
					return "wait";
				}
				if (!moving(clock, cut.duration, now, MOTION_STALL_MS)) return fail("target-motion", cut.accepted, cut.seek);
				// Position proof must remain true through the receipt-paced gain
				// transfer. A delayed gain echo used to complete a handover after
				// the two decoders had diverged, producing a skip as aux vanished.
				const c = cut.accepted.clock, nativeNow = progressAt(c, now), p = c.progress;
				if (nativeNow === undefined || !fresh(p, now) || !fresh(c.previous, now) ||
					typeof auxPositionMs !== "number" || !Number.isFinite(auxPositionMs) || auxPositionMs <= 0) return "wait";
				const liveDrift = nativeNow - auxPositionMs - outputLeadMs;
				const samples = cut.confirmedDrift ??= [];
				// A blocked renderer can drain half a second of queued progress
				// in a few milliseconds. Those callbacks describe past output.
				const dt = p.at - c.previous.at;
				if (Math.abs(p.value - c.previous.value - dt) > 24) {
					samples.length = 0;
					return "wait";
				}
				if (samples[samples.length - 1]?.seq !== p.seq) {
					samples.push({ seq: p.seq, at: p.at, drift: liveDrift });
					while (samples.length > 48 || p.at - samples[0].at > 380) samples.shift();
				}
				// Volume callbacks often complete the entire ramp in <80ms. They
				// cannot substitute for independent native progress samples.
				if (samples.length < 3 || p.at - samples[0].at < 110) return "wait";
				const drifts = samples.map(s => s.drift).sort((x, y) => x - y);
				const drift = drifts[drifts.length >> 1];
				if (Math.abs(drift) > STRICT_ALIGN_MS) {
					// While still muted, remeasure after a scheduling stall before
					// spending a bounded correction. Never seek during audible gain.
					if (outputLeadMs > 0 && cut.seek && !cut.coverRestore && !cut.targetPending &&
						cut.rampLevelConfirmed === undefined && c.level?.value === 0 && (cut.seekAttempts ?? 0) < 4) {
						cut.landings = [];
						cut.confirmedDrift = [];
						cut.positionConfirmed = false;
						return "wait";
					}
					return fail("target-alignment-lost", cut.accepted, cut.seek);
				}
				// Even a repeated seq must be compared against today's live aux.
				if (Math.abs(liveDrift) > STRICT_ALIGN_MS) return "wait";
				if (!cut.coverRestore) return cut.targetPending ? "wait" : "ready";
				if (cut.coverRestoreFailed) return fail("target-level", cut.accepted);
				const lv = cut.accepted.clock.level, m = cut.coverRestore;
				if (lv && unit(lv.value) && lv.at >= m.at && lv.seq > m.levelSeq && same(lv.value, a.master)) {
					proof(cut.seek ? "observed-after-seek" : "observed-without-seek", cut.accepted, cut.seek, {
						driftMs: Math.round(liveDrift), progressConfirmed: true, volumeConfirmed: true,
						targetPosition: Math.round(cut.seekTarget ?? cut.position), seekIssued: !!cut.seek,
					});
					return "observed";
				}
				return "wait";
			}
			const live = getNativePlaybackIdentity();
			if (live === a.from.nativeId) {
				if (cut.accepted || cut.seek) return fail("returned-to-source", cut.accepted, cut.seek);
				return "wait";
			}
			if (!live) return cut.accepted ? fail("target-session", cut.accepted, cut.seek) : "wait";
			if (wasRecentManualPlaybackAdvanceFrom(live)) return fail("target-session", cut.accepted, cut.seek);
			const target = getNativeSeekTarget(), b = snapshot(w);
			if (target && target.store !== a.from.raw.store) return fail("target-identity", cut.accepted, cut.seek);
			const mismatch = target ? targetMismatch(target, a, cut) : "store-view";
			if (mismatch) {
				if (cut.accepted || (b && b.clock !== a.from.clock && sameLoad(b, w) &&
					(mismatch === "resource" || mismatch === "track"))) return fail("target-identity", cut.accepted, cut.seek);
				if (cut.identityPending !== mismatch) proof("target-identity-pending", undefined, undefined, { reason: mismatch });
				cut.identityPending = mismatch;
				return "wait";
			}
			cut.identityPending = undefined;
			if (!b) return cut.accepted ? fail("target-clock", cut.accepted, cut.seek) : "wait";
			if (b.clock === a.from.clock || b.clock.at < cut.issuedAt || b.clock.at > now ||
				b.clock.audioId === a.from.clock.audioId || b.nativeId !== live ||
				!sameLoad(b, w) || (cut.accepted && b.clock !== cut.accepted.clock)) return fail("target-load", cut.accepted, cut.seek);
			if (!Number.isFinite(b.clock.duration) || Math.abs(b.clock.duration - cut.duration) > ALIGN_MS ||
				Math.abs(b.clock.duration - b.raw.durationMs) > ALIGN_MS) return fail("target-duration", b, cut.seek);
			cut.accepted = b;
			if (Number(getNCMState()?.playing?.playingState) !== 2) return "wait";
			const c = b.clock;
			// Cover: the muted target inherits 0; after our restore write it reports master.
			if (c.level && c.level.at >= c.at && (!unit(c.level.value) ||
				!(same(c.level.value, 0) || same(c.level.value, a.master)))) return fail("target-level", b, cut.seek);
			const seek = cut.seek;
			if (mix !== a || !valid(a, now) || !sameLoad(b, w)) return fail("target-session", b, cut.seek);
			// Position is proven while the native target is still silent. Return
			// `ready` so the transport layer can run a linear complementary gain
			// handover; it then calls restoreTargetMaster() and waits for `observed`.
			const settle = (seekMark?: Mark): "wait" | "ready" | "observed" | "unconfirmed" => {
				cut.positionConfirmed = true;
				const lv0 = c.level;
				if (!cut.coverRestore && lv0 && unit(lv0.value) && lv0.at >= c.at && same(lv0.value, a.master)) return "observed";
				if (!cut.coverRestore) return "ready";
				if (cut.coverRestoreFailed) return fail("target-level", b, seekMark);
				const lv = c.level, m = cut.coverRestore;
				if (!lv || !unit(lv.value) || lv.at < m.at || lv.seq <= m.levelSeq || !same(lv.value, a.master)) return "wait";
				return "observed";
			};
			const prior = c.previous, current = c.progress;
			// The auxiliary deck keeps playing under cover; aim the seek at where it
			// is NOW (not the frozen cut position captured ~200 ms ago).
			const liveAux = (): number | undefined => {
				if (typeof auxPositionMs === "number" && Number.isFinite(auxPositionMs) && auxPositionMs > 0) return auxPositionMs + outputLeadMs;
				return a.aux && a.aux.value > 0 && now - a.aux.at <= FRESH_MS * 2 ? a.aux.value + outputLeadMs : undefined;
			};
			const aimSeek = (targetMs: number, label: string) => {
				cut.landings = [];
				cut.timelySeekAt = undefined;
				cut.seekTarget = targetMs;
				cut.seekAttempts = (cut.seekAttempts ?? 0) + 1;
				cut.seek = mark(c, now);
				proof(label, b, cut.seek, { targetPosition: Math.round(targetMs) });
				const sent = ncmControls.seek(targetMs / 1000, b.raw, () => {
					if (mix === a && a.cut === cut) cut.seekRefused = true;
				});
				return sent && !cut.seekRefused;
			};
			if (!seek) {
				// Two fresh raw samples are needed before deciding position.
				if (!prior || !current || !fresh(prior, now) || !fresh(current, now) || prior.at < c.at ||
					current.at <= prior.at || current.seq !== prior.seq + 1 || prior.value < 0 ||
					current.value <= prior.value || current.value > b.raw.durationMs) return "wait";
				const dt = current.at - prior.at;
				if (Math.abs((current.value - prior.value) - dt) > Math.max(50, dt * 0.35)) return "wait";
				const target0 = liveAux();
				if (target0 === undefined) return "wait";
				const nativeNow = progressAt(c, now);
				if (nativeNow === undefined) return "wait";
				// Native already continues at the auxiliary position. Compare both
				// clocks at `now`, never a stale callback value against live aux time.
				if (Math.abs(nativeNow - target0) <= STRICT_ALIGN_MS) {
					const settled = settle(undefined);
					if (settled === "ready") {
						proof("aligned-without-seek", b, undefined, { progressConfirmed: true, volumeConfirmed: false, targetPosition: Math.round(target0),
							seekIssued: false, leakMs: 0, confirmMs: Math.round(now - cut.issuedAt) });
					} else if (settled === "observed") {
						proof("observed-without-seek", b, undefined, { progressConfirmed: true, volumeConfirmed: true, targetPosition: Math.round(target0),
							seekIssued: false, leakMs: 0, confirmMs: Math.round(now - cut.issuedAt) });
					}
					return settled;
				}
				// Never rewind a resumed song, seek a user-edited position, or
				// project the old B clock through time it was no longer audible.
				if (nativeNow > target0 + ALIGN_MS ||
					current.value > Math.min(1500, current.at - cut.issuedAt + ALIGN_MS) && nativeNow >= target0 ||
					!valid(a, now) || !sameLoad(b, w)) return fail("target-already-positioned", b);
				if (!aimSeek(target0, "seek-pending")) return fail("seek-refused", b, cut.seek);
				return "wait";
			}
			// Issuing a seek is not success. Require two consecutive raw post-seek
			// decoder samples at/after the seek target and moving at ~1x. The cover
			// window (COVER_WAIT_MS) bounds the wait; 900 ms was too tight when a
			// hidden target buffers before the decoder repositions.
			const seekTarget = cut.seekTarget ?? cut.position;
			if (!progressConfirmedAfterSeek(c, seek, seekTarget, now)) return "wait";
			// Some decoders echo the requested position before the seek has
			// taken effect. Reject that echo and a second queued old sample.
			const auxNow = liveAux();
			const nativeNow = progressAt(c, now);
			if (auxNow === undefined || nativeNow === undefined) return "wait";
			let drift = nativeNow - auxNow;
			const p1 = c.previous!, p2 = c.progress!;
			const jitter = Math.abs((p2.value - p1.value) - (p2.at - p1.at));
			let landing = measuredLandingOffset(c, seek, seekTarget);
			if (outputLeadMs > 0) {
				// The host can acknowledge a seek while still draining the old
				// decoder queue. Sample distinct receipts, never scheduler ticks.
				if (p2.at - seek.at < 100 || jitter > 45) return "wait";
				const samples = cut.landings ??= [];
				if (samples[samples.length - 1]?.seq !== p2.seq) {
					samples.push({ seq: p2.seq, at: p2.at, drift, offset: p2.value - seekTarget - (p2.at - seek.at) });
					while (samples.length > 9 || p2.at - samples[0].at > 380) samples.shift();
				}
				if (samples.length < 3 || p2.at - samples[0].at < 110) return "wait";
				const median = (v: number[]) => {
					v.sort((a, b) => a - b);
					return (v[(v.length - 1) >> 1] + v[v.length >> 1]) / 2;
				};
				const center = median(samples.map(s => s.drift));
				if ((Math.abs(center) <= STRICT_ALIGN_MS && Math.abs(drift) > STRICT_ALIGN_MS) || Math.abs(drift - center) > 28 || median(samples.map(s => Math.abs(s.drift - center))) > 18) return "wait";
				drift = center;
				landing = Math.max(-SEEK_LAND_TOLERANCE_MS, Math.min(SEEK_LAND_TOLERANCE_MS, median(samples.map(s => s.offset))));
				// A correction may be sent muted. Only unmute after the queued
				// audio and the provisional decoder position have cleared.
				if (Math.abs(drift) <= STRICT_ALIGN_MS && p2.at - seek.at < Math.max(800, outputLeadMs + 165)) return "wait";
			} else if (now - seek.at < 155 || (jitter > 35 && Math.abs(drift) > STRICT_ALIGN_MS)) return "wait";
			if (Math.abs(drift) > STRICT_ALIGN_MS) {
				if (now - seek.at < 240) return "wait";
				if ((cut.seekAttempts ?? 0) >= 4) {
					// Do not call a failed last attempt aligned. Allow late
					// decoder samples to settle, with the original cover timeout.
					return "wait";
				}
				if (!aimSeek(Math.max(0, auxNow - (landing ?? drift)), "seek-correcting")) return fail("seek-refused", b, cut.seek);
				return "wait";
			}
			cut.verifiedDrift = drift;
			const settled = settle(seek);
			if (settled !== "observed") {
				if (settled === "ready") {
					const leak = seekLeakMs(c, seek, seekTarget, cut.issuedAt);
					proof("aligned-after-seek", b, seek, { driftMs: Math.round(drift), progressConfirmed: true, volumeConfirmed: false, targetPosition: Math.round(seekTarget),
						seekIssued: true, ...(leak !== undefined ? { leakMs: leak } : {}),
						confirmMs: Math.round(now - cut.issuedAt) });
				}
				return settled;
			}
			const leak = seekLeakMs(c, seek, seekTarget, cut.issuedAt);
			proof("observed-after-seek", b, seek, { driftMs: Math.round(drift), progressConfirmed: true, volumeConfirmed: true, targetPosition: Math.round(seekTarget),
				seekIssued: true, ...(leak !== undefined ? { leakMs: leak } : {}),
				confirmMs: Math.round(now - cut.issuedAt) });
			return "observed";
		},
		// Write an intermediate target level during the same-source handover.
		// This is a temporary playback gain, never persisted user volume.
		setTargetGain(level: number, now: number): boolean {
			const a = mix, cut = a?.cut, b = cut?.accepted;
			if (!a || !cut || !b || !cut.positionConfirmed || cut.coverRestoreFailed || !unit(level) || level > a.master ||
				cut.targetPending || !valid(a, now) || !sameLoad(b, w)) return false;
			const c = b.clock;
			const request = { level, seq: c.level?.seq ?? 0, at: now };
			cut.targetLevelConfirmed ??= c.level?.value;
			cut.targetPending = request;
			const reject = () => {
				if (mix === a && a.cut === cut && cut.targetPending === request) {
					cut.targetPending = undefined;
					cut.coverRestoreFailed = true;
				}
			};
			try {
				const result = b.method.call(b.adapter, "audioplayer.setVolume", (ack) => {
					if (ack === false) reject();
				}, ["", "", level]);
				if (result === false) { reject(); return false; }
				if (result && typeof (result as PromiseLike<unknown>).then === "function") {
					void Promise.resolve(result).then((x) => { if (x === false) reject(); }, reject);
				}
				return true;
			} catch { reject(); return false; }
		},
		// Final master restore. Single-flight: never queue behind an unconfirmed
		// ramp write, so an old low receipt cannot clobber the master restore.
		restoreTargetMaster(now: number): boolean {
			const a = mix, cut = a?.cut, b = cut?.accepted;
			if (!a || !cut || !b || !cut.positionConfirmed || cut.coverRestoreFailed || cut.targetPending ||
				!valid(a, now) || !sameLoad(b, w)) return false;
			const request = { level: a.master, seq: b.clock.level?.seq ?? 0, at: now };
			cut.coverRestore = mark(b.clock, now);
			proof("cover-restore-pending", b);
			cut.targetPending = request;
			const reject = () => {
				if (mix === a && a.cut === cut && cut.targetPending === request) {
					cut.targetPending = undefined;
					cut.coverRestoreFailed = true;
				}
			};
			try {
				const result = b.method.call(b.adapter, "audioplayer.setVolume", (ack) => {
					if (ack === false) reject();
				}, ["", "", a.master]);
				if (result === false) { reject(); return false; }
				if (result && typeof (result as PromiseLike<unknown>).then === "function") {
					void Promise.resolve(result).then((x) => { if (x === false) reject(); }, reject);
				}
				return true;
			} catch { reject(); return false; }
		},
		release,
	};
}
