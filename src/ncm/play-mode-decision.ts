import type { NCMQueueItem, PlayingMode } from "./types";

export type RepeatState = "off" | "all" | "one";
export interface PlayIntent { shuffle: boolean; repeat: RepeatState }
export type PlaybackReason = "manual-next" | "manual-prev" | "automatic";
export type PlaybackAction = "play" | "repeat" | "stop" | "native" | "unknown";

export function fromBackend(mode: string): PlayIntent {
	return {
		shuffle: mode === "playRandom",
		repeat: mode === "playOneCycle" ? "one" : mode === "playCycle" ? "all" : "off",
	};
}

export function toBackend(intent: PlayIntent): PlayingMode {
	// Keep natural repeat-one on the host. The bridge handles manual shuffled steps.
	return intent.repeat === "one" ? "playOneCycle" : intent.shuffle ? "playRandom"
		: intent.repeat === "all" ? "playCycle" : "playOrder";
}

export function nextRepeat(repeat: RepeatState): RepeatState {
	return repeat === "off" ? "all" : repeat === "all" ? "one" : "off";
}

export function queueItemId(row: Partial<NCMQueueItem> | null | undefined): string {
	return String(row?.resourceId ?? row?.trackId ?? row?.track?.id ?? row?.id ?? "");
}

export function queueAudioId(row: NCMQueueItem | null | undefined): string {
	return String(row?.track?.id ?? row?.resourceId ?? row?.trackId ?? row?.id ?? "");
}

export function currentQueueIndex(queue: NCMQueueItem[], item: unknown, id: string): number {
	const identity = item && typeof item === "object" ? queue.indexOf(item as NCMQueueItem) : -1;
	if (identity !== -1) return identity === queue.lastIndexOf(item as NCMQueueItem) ? identity : -1;
	if (!id) return -1;
	const matches = queue.flatMap((row, index) => queueItemId(row) === id ? [index] : []);
	if (matches.length === 1) return matches[0];
	const ordinal = (item as Partial<NCMQueueItem> | null)?.displayOrder;
	if (!Number.isFinite(ordinal)) return -1;
	const recordedPosition = matches.filter(index => queue[index].displayOrder === ordinal);
	return recordedPosition.length === 1 ? recordedPosition[0] : -1;
}

export function hostShuffleOrder(queue: NCMQueueItem[]): number[] | null {
	// Zero is a legitimate rank. A missing or tied rank does not identify a unique next track.
	const ranked = Array.from(queue, (row, index) => ({ rank: row?.randomOrder, index }));
	if (ranked.some(({rank}) => !Number.isFinite(rank) || (rank as number) < 0) ||
		new Set(ranked.map(({rank}) => rank)).size !== ranked.length) return null;
	return ranked.sort((a, b) => (a.rank as number) - (b.rank as number)).map(({index}) => index);
}

export function shuffledIndices(length: number, random = Math.random): number[] {
	const order = Array.from({ length }, (_, index) => index);
	for (let i = order.length - 1; i > 0; --i) {
		const j = Math.min(i, Math.max(0, Math.floor(random() * (i + 1))));
		[order[i], order[j]] = [order[j], order[i]];
	}
	return order;
}

export function resolvePlayback(args: {
	reason: PlaybackReason; intent: PlayIntent; backendMode: string; queue: NCMQueueItem[];
	currentIndex: number; combinedOrder?: number[]; verifiedHostOrder?: number[] | null;
}): { action: PlaybackAction; target: NCMQueueItem | null } {
	const { reason, intent, backendMode, queue, currentIndex, combinedOrder, verifiedHostOrder } = args;
	const outcome = (action: PlaybackAction, target: NCMQueueItem | null = null) => ({ action, target });
	if (backendMode === "playAi") return outcome("native");
	if (!["playOrder", "playCycle", "playOneCycle", "playRandom"].includes(backendMode)) return outcome("unknown");
	if (currentIndex < 0 || currentIndex >= queue.length) return outcome("unknown");
	if (reason === "automatic" && intent.repeat === "one") {
		// Expose the exact current queue row for the mixer's dedicated replay
		// transport. A same-ID guess cannot identify duplicate queue entries.
		const current = queue[currentIndex];
		return current && queueAudioId(current) ? outcome("repeat", current) : outcome("unknown");
	}
	const combined = intent.shuffle && intent.repeat === "one";
	const order = intent.shuffle ? (combined ? combinedOrder
		: verifiedHostOrder === undefined ? hostShuffleOrder(queue) : verifiedHostOrder)
		: queue.map((_, index) => index);
	if (!order) return outcome("unknown");
	const cursor = order.indexOf(currentIndex);
	if (cursor < 0) return outcome("unknown");
	const offset = reason === "manual-prev" ? -1 : 1;
	if (combined) {
		// Duplicate track IDs can exist at different queue positions; prefer a genuinely different song.
		const currentAudioId = queueAudioId(queue[currentIndex]);
		for (let step = 1; step < order.length; ++step) {
			const position = (cursor + order.length + offset * step) % order.length;
			const candidate = queue[order[position]];
			const candidateId = candidate && queueAudioId(candidate);
			if (candidateId && candidateId !== currentAudioId) return outcome("play", candidate);
		}
		return outcome("stop");
	}
	let targetIndex = order[cursor + offset];
	if (targetIndex === undefined) {
		if (intent.shuffle && (intent.repeat === "all" || reason !== "automatic")) {
			// Host might generate a new order at the boundary; do not predict its first item.
			return outcome("unknown");
		}
		if (!intent.shuffle && intent.repeat === "all" && order.length > 1) {
			targetIndex = order[(cursor + offset + order.length) % order.length];
		} else {
			return outcome("stop");
		}
	}
	const target = queue[targetIndex];
	if (!target || targetIndex === currentIndex || !queueAudioId(target)) return outcome("stop");
	return outcome("play", target);
}
