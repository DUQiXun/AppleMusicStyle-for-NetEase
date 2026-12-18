import type { NCMState, NCMQueueItem, NCMPlaying } from "./types";

type Store = {getState(): NCMState; subscribe(listener: () => void): () => void};
type Direction = "next" | "prev";
type Snapshot = {
	store: Store; state: NCMState; playing: NCMPlaying; playId: string; resource: string; audio: string;
};

export function createBackgroundStepReceipt(
	readHost: () => {store: Store; state: NCMState} | null,
	decide: (direction: Direction, before: Snapshot) => NCMQueueItem | null,
	identify: (item: Partial<NCMQueueItem> | null | undefined) => {resource: string; audio: string},
	eligible: (before: Snapshot, target?: Snapshot) => boolean | "slow-visual-ack",
	clock?: () => number,
): {
	run<T>(direction: Direction, action: () => T): T;
	hasConfirmation(trackId: string): boolean;
	reset(): void;
};
