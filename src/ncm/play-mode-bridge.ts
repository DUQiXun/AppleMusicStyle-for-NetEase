import { getNCMState, getNCMStore } from "./store";
import type { NCMPlaying, NCMQueueItem, PlayingMode } from "./types";
import {
	currentQueueIndex, fromBackend, hostShuffleOrder, nextRepeat, queueAudioId, queueItemId,
	resolvePlayback, shuffledIndices, toBackend,
} from "./play-mode-decision";
import type { PlayIntent, PlaybackReason, RepeatState } from "./play-mode-decision";

const eventName = "ams:play-mode";
const storageKey = "ams.play-intent.v1";
const EMPTY: NCMQueueItem[] = [];
type Request = { mode: PlayingMode; intent: PlayIntent };
export type PlayModeSnapshot = PlayIntent & { backendMode: string; pending: boolean; available: boolean };

let confirmed = fromBackend("");
let observed = "";
let available = false;
let hasSeenStore = false;
let allowStoredIntent = false;
let pending: Request | null = null;
let modeTimer: ReturnType<typeof setTimeout> | undefined;
let observedStore: ReturnType<typeof getNCMStore>;
let unsubscribe: (() => void) | undefined;
let watchEpoch = 0;
let bridgeStopped = false;
let publication: { token: object; endpoint: object } | null = null;
type QueueStamp = {
	id: string | number | undefined; resourceId: string; audioId: string;
	displayOrder: number | undefined; randomOrder: number | undefined;
};
let queueStamp: QueueStamp[] = [];
let verifiedHostOrder: number[] | null = null;
let queueRevision = 0;
let combinedOrder: number[] | undefined;
let lastCombined = false;
let previousObserved = "";
let manualAdvance: { baseline: string; resource: string; audio: string; until: number; handoverUntil: number } | null = null;
let userSeek: { baseline: string; until: number } | null = null;

function publish() {
	if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(eventName));
}

function remember() {
	try {
		if (confirmed.shuffle && (confirmed.repeat === "one" || confirmed.repeat === "all")) {
			localStorage.setItem(storageKey, JSON.stringify({ ...confirmed, mode: observed }));
		} else {
			localStorage.removeItem(storageKey);
		}
	} catch { /* private/import-only context */ }
}

function readSaved(mode: string): PlayIntent | null {
	try {
		const saved = JSON.parse(localStorage.getItem(storageKey) ?? "null");
		if (saved?.mode === mode && saved.shuffle === true &&
			(saved.repeat === "one" || saved.repeat === "all") && toBackend(saved) === mode) {
			return { shuffle: true, repeat: saved.repeat };
		}
	} catch { /* invalid or unavailable storage */ }
	return null;
}

function clearPending() {
	pending = null;
	clearTimeout(modeTimer);
	modeTimer = undefined;
}

function observeBackend(mode: string) {
	if (!mode) {
		if (available || pending) {
			available = false;
			clearPending();
			manualAdvance = null;
			publish();
		}
		return;
	}
	const recovered = !available;
	available = true;
	if (pending && mode === pending.mode) {
		previousObserved = observed;
		observed = mode;
		confirmed = pending.intent;
		clearPending();
		remember();
		publish();
		return;
	}
	if (mode === observed) {
		if (recovered) publish();
		return;
	}
	const restore = allowStoredIntent;
	allowStoredIntent = false;
	previousObserved = observed;
	observed = mode;
	clearPending();
	confirmed = (restore ? readSaved(mode) : null) ?? fromBackend(mode);
	if (!restore) remember();
	publish();
}

function watchStore(verify = false) {
	// On teardown publish() synchronously notifies the still-mounted toolbar.
	// Its snapshot read must not reattach a host listener before unmount.
	if (bridgeStopped) return;
	const store = getNCMStore(verify);
	if (store !== observedStore) {
		const epoch = ++watchEpoch;
		const hadStore = hasSeenStore;
		try { unsubscribe?.(); } catch { /* the old host may already be torn down */ }
		unsubscribe = undefined;
		observedStore = store;
		clearPending();
		manualAdvance = null;
		userSeek = null;
		combinedOrder = undefined;
		lastCombined = false;
		previousObserved = "";
		observed = "";
		confirmed = fromBackend("");
		allowStoredIntent = !hadStore && !!store;
		if (hadStore) {
			queueStamp = [];
			verifiedHostOrder = null;
			++queueRevision;
		}
		if (store) {
			hasSeenStore = true;
			try {
				unsubscribe = store.subscribe(() => {
					// A stale callback from an old store is not confirmation of this store's intent.
					if (epoch !== watchEpoch || store !== observedStore || store !== getNCMStore()) return;
					const mode = String(getNCMState()?.playing?.playingMode ?? "");
					// Redux may publish progress at 60 Hz; only check React immediately for a real mode edge.
					if (mode === observed && available) return;
					if (store !== getNCMStore(true)) { watchStore(); return; }
					observeBackend(mode);
				});
			} catch { /* synchronous reads still observe and confirm the current mode */ }
		}
	}
	observeBackend(store ? String(getNCMState()?.playing?.playingMode ?? "") : "");
}

export function getPlayModeSnapshot(): PlayModeSnapshot {
	watchStore();
	return {
		...(available ? pending?.intent ?? confirmed : fromBackend("")),
		backendMode: available ? observed : "", pending: !!pending, available,
	};
}

function requestBackendMode(intent: PlayIntent, mode: PlayingMode, write: (mode: PlayingMode) => boolean): boolean {
	watchStore(true);
	if (!available || pending) return false;
	if (mode === observed) {
		if (confirmed.shuffle !== intent.shuffle || confirmed.repeat !== intent.repeat) {
			confirmed = intent;
			remember();
			publish();
		}
		return true;
	}
	const request = { mode, intent: { ...intent } };
	pending = request;
	modeTimer = setTimeout(() => {
		if (pending !== request) return;
		watchStore();
		if (pending === request) {
			clearPending();
			publish();
		}
	}, 800);
	let accepted = false;
	try { accepted = write(mode); } catch { /* an unavailable native transport must not leave pending UI */ }
	if (!accepted) {
		if (pending === request) clearPending();
		publish();
		return false;
	}
	// Redux dispatch returning does not prove the native mode changed.
	watchStore();
	publish();
	return true;
}

export function setPlayIntent(intent: PlayIntent, write: (mode: PlayingMode) => boolean): boolean {
	return requestBackendMode(intent, toBackend(intent), write);
}

export function changePlayIntent(
	command: "shuffle" | "repeat" | "one" | "order" | "ai",
	write: (mode: PlayingMode) => boolean,
): boolean {
	watchStore(true);
	const current = getPlayModeSnapshot();
	if (!current.available || current.pending) return false;
	if (command === "ai" && current.backendMode !== "playAi") {
		return requestBackendMode(fromBackend("playAi"), "playAi", write);
	}
	return setPlayIntent({
		shuffle: command === "order" || command === "ai" ? false
			: command === "shuffle" ? !current.shuffle : current.shuffle,
		repeat: command === "order" || command === "ai" ? "off"
			: command === "repeat" ? nextRepeat(current.repeat)
			: command === "one" ? (current.repeat === "one" ? "off" : "one") : current.repeat,
	}, write);
}

function updateQueue(queue: NCMQueueItem[]) {
	// Do not require Redux to replace the array: native integrations can update ranks in place.
	let membershipChanged = queue.length !== queueStamp.length;
	let changed = membershipChanged;
	if (!membershipChanged) for (let i = 0; i < queue.length; ++i) {
		const row = queue[i];
		const stamp = queueStamp[i];
		if (row?.id !== stamp.id || row?.displayOrder !== stamp.displayOrder ||
			queueItemId(row) !== stamp.resourceId || queueAudioId(row) !== stamp.audioId) {
			membershipChanged = changed = true;
			break;
		}
		if (!Object.is(row?.randomOrder, stamp.randomOrder)) changed = true;
	}
	if (!changed) return;
	queueStamp = Array.from(queue, row => ({ id: row?.id, resourceId: queueItemId(row), audioId: queueAudioId(row),
		displayOrder: row?.displayOrder, randomOrder: row?.randomOrder }));
	verifiedHostOrder = hostShuffleOrder(queue);
	++queueRevision;
	if (membershipChanged) combinedOrder = undefined;
}

function nativeIdentity(playing: NCMPlaying | undefined) {
	return JSON.stringify([String(playing?.playId ?? ""),
		queueItemId(playing?.curPlaying) || String(playing?.resourceTrackId ?? "")]);
}

export function getNativePlaybackIdentity(verify = false): string | null {
	const playing = getNCMState(verify)?.playing;
	return playing && (playing.playId || playing.curPlaying || playing.resourceTrackId)
		? nativeIdentity(playing) : null;
}

export function isUserPlaybackSeeking(): boolean {
	if (userSeek && (Date.now() >= userSeek.until || userSeek.baseline !== getNativePlaybackIdentity())) userSeek = null;
	return !!userSeek;
}

/** A user scrub takes precedence over an uncommitted automatic handover. */
export function beginUserPlaybackSeek() {
	watchStore(true);
	const baseline = getNativePlaybackIdentity();
	if (baseline === null) return null;
	const hold = { baseline, until: Date.now() + 35_000 };
	userSeek = hold;
	return {
		pendingHost: () => { if (userSeek === hold) hold.until = Date.now() + 1400; },
		cancel: () => { if (userSeek === hold) userSeek = null; },
	};
}

/** A user action can reach the host before Redux updates. Suspend automatic handover meanwhile. */
export function beginManualPlaybackAdvance(): () => void {
	watchStore(true);
	const now = Date.now();
	const playing = getNCMState()?.playing;
	const transaction = {
		baseline: nativeIdentity(playing), until: now + 650, handoverUntil: now + 1800,
		resource: queueItemId(playing?.curPlaying),
		audio: String(playing?.resourceTrackId ?? playing?.curPlaying?.track?.id ?? ""),
	};
	manualAdvance = transaction;
	return () => { if (manualAdvance === transaction) manualAdvance = null; };
}

// Use the originating native ID; observing the new one ends scheduling suppression,
// but the mixer can still see a previously started overlap for the old session.
export function wasRecentManualPlaybackAdvanceFrom(baseline: string): boolean {
	return !!manualAdvance && manualAdvance.baseline === baseline && Date.now() < manualAdvance.handoverUntil;
}

/** Visual hint only. Read after a real track-ID edge; never advances the transport. */
export function wasManualStepFrom(fromId: string): boolean {
	const step = manualAdvance;
	return !!fromId && !!step && Date.now() < step.handoverUntil &&
		(fromId === step.resource || fromId === step.audio);
}

export function getPlaybackDecision(reason: PlaybackReason) {
	watchStore(reason !== "automatic");
	const state = getNCMState();
	const playing = state?.playing;
	const queue = state?.playingList?.curPlayingList ?? EMPTY;
	const current = playing?.curPlaying;
	const currentId = queueItemId(current) || String(playing?.resourceTrackId ?? "");
	updateQueue(queue);
	const combined = confirmed.shuffle && confirmed.repeat === "one";
	if (!combined) combinedOrder = undefined;
	// On entering repeat-one from native shuffle, keep the verified order when present.
	// Otherwise this is explicitly the plugin's manual shuffle queue, not a guess about native next.
	if (combined && !combinedOrder) {
		combinedOrder = (!lastCombined && previousObserved === "playRandom" ? verifiedHostOrder : null)
			?? shuffledIndices(queue.length);
	}
	lastCombined = combined;
	const currentIndex = currentQueueIndex(queue, current, currentId);
	const nativePlaybackId = nativeIdentity(playing);
	const now = Date.now();
	if (manualAdvance && now >= manualAdvance.handoverUntil) manualAdvance = null;
	if (manualAdvance && manualAdvance.baseline !== nativePlaybackId) manualAdvance.until = 0;
	const manualPending = manualAdvance && now < manualAdvance.until;
	const userSeeking = isUserPlaybackSeeking();
	const { action, target } = (!available || reason === "automatic" && (pending || manualPending || userSeeking))
		? { action: "unknown" as const, target: null }
		: resolvePlayback({
			reason, intent: confirmed, backendMode: observed, queue,
			currentIndex, combinedOrder, verifiedHostOrder,
		});
	return {
		action, target, targetId: target ? queueAudioId(target) : null,
		queueRevision, nativePlaybackId, modePending: !!pending, userSeeking,
		playbackSession: JSON.stringify([nativePlaybackId, currentIndex]),
		backendMode: available ? observed : "", shuffle: available && confirmed.shuffle, repeat: available ? confirmed.repeat : "off" as RepeatState,
	};
}

export function installPlayModeBridge(
	write: (mode: PlayingMode) => boolean,
	step?: (direction: "next" | "prev") => boolean | undefined,
): void {
	if (typeof window === "undefined") return;
	const host = window as Window & { __AMS_PLAY_MODE_V1__?: unknown };
	if (host.__AMS_PLAY_MODE_V1__) return;
	bridgeStopped = false;
	const token = {};
	const alive = () => publication?.token === token && host.__AMS_PLAY_MODE_V1__ === publication.endpoint;
	const endpoint = Object.freeze({
		getSnapshot: (): PlayModeSnapshot => alive() ? getPlayModeSnapshot() : {
			...fromBackend(""), backendMode: "", pending: false, available: false,
		},
		change: (command: Parameters<typeof changePlayIntent>[0]) => alive() && changePlayIntent(command, write),
		wasManualStepFrom: (fromId: string) => alive() && wasManualStepFrom(fromId),
		manualStep: (direction: "next" | "prev") => alive() ? step?.(direction) : undefined,
	});
	publication = { token, endpoint };
	host.__AMS_PLAY_MODE_V1__ = endpoint;
	watchStore();
	publish();
}

export function stopPlayModeBridge() {
	++watchEpoch;
	const old = publication;
	// Standalone synchronous consumers can use the module without publishing
	// a UI endpoint. Only teardown of an owned UI endpoint suspends observation.
	if (old) bridgeStopped = true;
	publication = null;
	if (old && typeof window !== "undefined") {
		const host = window as Window & { __AMS_PLAY_MODE_V1__?: unknown };
		if (host.__AMS_PLAY_MODE_V1__ === old.endpoint) delete host.__AMS_PLAY_MODE_V1__;
	}
	try { unsubscribe?.(); } catch { /* host may already be torn down */ }
	unsubscribe = undefined;
	observedStore = undefined;
	clearPending();
	available = false;
	hasSeenStore = false;
	allowStoredIntent = false;
	observed = previousObserved = "";
	confirmed = fromBackend("");
	manualAdvance = userSeek = null;
	combinedOrder = undefined;
	lastCombined = false;
	queueStamp = [];
	verifiedHostOrder = null;
	++queueRevision;
	if (old) publish();
}
