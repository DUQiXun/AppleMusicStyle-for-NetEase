// 播放控制层 v2（2026-10-27 主线程实测整改）：
// store.dispatch 通道已被实测证伪（jump2Track 派发后歌名不变），全部控制改走已实证通道：
// 1) 播放/暂停 = 原生 footer #btn_pc_minibar_play click（main thread 实测可用）
// 2) 上一首/下一首 = #btn_pc_minibar_play 左/右相邻按钮 click
//    （main thread 实测 CANCUN→Laugh It Off 真实切歌；按钮 DOM 结构 CDP 取证见
//    controls-forensics 注释）
// 3) seek = legacyNativeCmder._envAdapter.callAdapter("audioplayer.seek", cb,
//    [playId, trackId+"|seek|rand6", 秒])（main thread 实测 00:01→00:31；
//    签名取证 amui/.ncm-unpacked app.chunk：Nt.call("audioplayer.seek", e.playId, e.seekId, e.value)）
// 4) 播放模式/红心：无已实证原生通道，保留 dispatch（唯一可用通道，实机待复核）
// 纪律：任何控制失败只 console.warn，不 throw（ARCHITECTURE §6）。

import { getNCMState, getNCMStore, rememberUserVolume } from "./store";
import type { NCMQueueItem, PlayingMode } from "./types";
import { beginManualPlaybackAdvance, beginUserPlaybackSeek, getNativePlaybackIdentity, getPlaybackDecision, getPlayModeSnapshot, installPlayModeBridge, isUserPlaybackSeeking, setPlayIntent, stopPlayModeBridge } from "./play-mode-bridge";
import { currentQueueIndex, queueAudioId, queueItemId, shuffledIndices } from "./play-mode-decision";
import { createBackgroundStepReceipt } from "./background-step-receipt.js";

// ——— 原生 footer 按钮定位（覆盖式隐藏后 DOM 一直存活） ———

export interface NativeFooter {
	play: HTMLButtonElement | null;
	prev: HTMLButtonElement | null;
	next: HTMLButtonElement | null;
}

/** 是否可见（有实际尺寸）。原生 play 按钮在 DOM 里有两份：
 * 一份是黑胶/其它布局用的 0×0 隐藏副本（cmd-button-size-m），
 * 一份是真实播放条上的（cmd-button-size-c）。getElementById 只返回第一份
 * ——拿到隐藏那份时 click 无效，这就是"上一首/下一首/播放无反应"的一半原因。 */
function isVisible(el: HTMLElement | null): boolean {
	if (!el) return false;
	const r = el.getBoundingClientRect();
	if (r.width < 1 || r.height < 1) return false;
	const cs = getComputedStyle(el);
	return cs.display !== "none" && cs.visibility !== "hidden";
}

/** 按 data-testid 取可见按钮（CDP 实测 3.1.42 的真实 testid，见 REFERENCE §12）。
 * 旧实现用"#btn_pc_minibar_play 的相邻 button"推断 prev/next，
 * 但 closest('[data-testid=tid_playbar_controls]') 命中的是按钮自身的
 * data-testid（tid_playbar_play_btn），导致 scope 内 button 数为 0、
 * idx=-1、prev/next 恒为 null —— 切歌按钮点了当然没反应。 */
function byTestId(id: string, visibleOnly = false): HTMLButtonElement | null {
	const list = Array.from(
		document.querySelectorAll<HTMLButtonElement>(`[data-testid="${id}"]`),
	);
	return list.find(isVisible) ?? (!visibleOnly ? list[0] : null) ?? null;
}

/** 定位原生 footer 的播放/上一首/下一首按钮（全部走 data-testid，实测可用） */
export function nativeFooter(): NativeFooter {
	return {
		play: byTestId("tid_playbar_play_btn"),
		prev: byTestId("tid_playbar_prev_btn"),
		next: byTestId("tid_playbar_next_btn"),
	};
}

function clickEl(el: HTMLButtonElement | null, label: string): boolean {
	try {
		if (!el) {
			console.warn("[AMS controls] 原生按钮不可用:", label);
			return false;
		}
		// HTML silently drops click() on disabled controls, including a disabled fieldset.
		if (el.disabled || el.matches?.(":disabled")) return false;
		el.click();
		return true;
	} catch (err) {
		console.warn("[AMS controls] 原生按钮 click 失败:", label, err);
		return false;
	}
}

// Manual transport owns the decision immediately. The transport layer aborts
// its automatic instructions synchronously before the native action runs.
function releaseAutoMix(volume = false, reason = "manual-action") {
	clearNativeRepeatExpectation();
	const w = window as Window & {
		__AMS_MIX_CANCEL__?: (reason?: string, manual?: boolean) => void;
		__AMS_STRICT_YIELD__?: (volume: boolean) => void;
	};
	try {
		if (typeof w.__AMS_MIX_CANCEL__ === "function") w.__AMS_MIX_CANCEL__(reason, true);
		else w.__AMS_STRICT_YIELD__?.(volume);
	} catch { /* no live owner */ }
}

function runManualPlaybackAdvance(action: () => boolean, reason = "manual-advance"): boolean {
	++songRequest; // user transport supersedes older playlist confirmations/fallbacks
	releaseAutoMix(false, reason);
	pendingAutoAdvance = null;
	const cancel = beginManualPlaybackAdvance();
	const accepted = action();
	if (!accepted) cancel();
	return accepted;
}

function dispatch(action: unknown, stopOnExplicitRefusal = false): boolean {
	try {
		const store = getNCMStore(true);
		if (!store) {
			console.warn("[AMS controls] store 不可用:", action);
			return false;
		}
		const result = store.dispatch(action);
		return !stopOnExplicitRefusal || result !== false;
	} catch (err) {
		console.warn("[AMS controls] dispatch 失败", action, err);
		return false;
	}
}

/** 随机 6 位（seekId 后缀，格式取证：trackId+"|seek|rand6"） */
function rand6(): string {
	return Math.random().toString(36).slice(2, 8);
}

/** playingState 实测取值（CDP，3.1.42）：
 * 1 = 已加载但未播放（暂停/就绪）；2 = 正在播放。
 * 注意：旧代码把 2 当成"暂停"，条件写反 → 点歌后永远不恢复播放，
 * 叠加 playFade（淡入）就表现为"卡很久 / 大概率不放 / 换歌后音量变小"。 */
const PS_PLAYING = 2;
type TransportPending = { store: ReturnType<typeof getNCMStore>; nativePlaybackId: string; until: number };
let pendingManualStep: TransportPending | null = null;
let pendingAutoAdvance: (TransportPending & { kind: "next" | "repeat" }) | null = null;
let songRequest = 0;
type NativeRepeatExpectation = {
	store: unknown; fromPlayId: string; resourceId: string; trackId: string; priorAudioId: string;
	issuedAt: number; until: number;
};
type RepeatClockWindow = Window & {
	__AMS_NATIVE_REPEAT_EXPECTATION__?: NativeRepeatExpectation;
	__AMS_NATIVE_CLOCK__?: { playId: string; resourceId: string; trackId: string; audioId: string };
};
function clearNativeRepeatExpectation(expected?: NativeRepeatExpectation) {
	const host = window as RepeatClockWindow;
	if (!expected || host.__AMS_NATIVE_REPEAT_EXPECTATION__ === expected)
		delete host.__AMS_NATIVE_REPEAT_EXPECTATION__;
}
const commandTimers = new Set<ReturnType<typeof setTimeout>>();
function deferCommand(fn: () => void, delay: number) {
	const timer = setTimeout(() => { commandTimers.delete(timer); fn(); }, delay);
	commandTimers.add(timer);
}
type TrackInput = {
	id: string | number;
	name?: string;
	durationMs?: number;
	artists?: { id?: string | number; name?: string }[];
	albumId?: string | number;
	albumName?: string;
	cover?: string;
};
type ListOrigin = { scene?: string; href?: string; text?: string };
type SongContext = ListOrigin & { list?: TrackInput[]; shuffleOrder?: number[]; shuffleStart?: number };

export function isPlaying(): boolean {
	return getNCMState(true)?.playing?.playingState === PS_PLAYING;
}

function awaitingAutoAdvance() {
	if (!pendingAutoAdvance) return false;
	const store = getNCMStore(true);
	const live = getNativePlaybackIdentity();
	if (store !== pendingAutoAdvance.store || Date.now() >= pendingAutoAdvance.until ||
		(live !== null && live !== pendingAutoAdvance.nativePlaybackId)) {
		pendingAutoAdvance = null;
	}
	return !!pendingAutoAdvance;
}

/** A gesture is tied to the raw host session, not the debounced Vue view. */
export function getNativeSeekTarget(displayId?: string) {
	// A pending native next may already be committed even before its view updates.
	if (displayId !== undefined && awaitingAutoAdvance()) return null;
	const store = getNCMStore(true);
	const playing = getNCMState()?.playing;
	const track = playing?.curPlaying?.track;
	const resourceId = String(playing?.curPlaying?.resourceId ?? track?.id ?? playing?.resourceTrackId ?? "");
	const trackId = String(track?.id ?? playing?.resourceTrackId ?? "");
	const playId = String(playing?.playId ?? "");
	if (!store || !resourceId || !trackId || !playId || (displayId !== undefined && resourceId !== displayId)) return null;
	return { store, resourceId, trackId, playId, durationMs: Number(track?.duration ?? 0) };
}

// DVA effects may return a promise. Dispatch is not a Load; only notice
// failures and relinquish this request's own bookkeeping, never retry here.
function acceptsAutoDispatch(value: unknown, reject: () => void) {
 if (value === false) return false;
 if (value != null && typeof (value as PromiseLike<unknown>).then === "function") {
  void Promise.resolve(value).then(result => { if (result === false) reject(); }, reject);
 }
 return true;
}

// 3.1.45.205680: never turn a trial/voice/FM EOF into a generic song replay.
// The host gets final authority over rights, playback and all native transitions.
function eligibleMusicRow(playing: NonNullable<ReturnType<typeof getNCMState>>["playing"], row?: NCMQueueItem) {
 const p = playing as (typeof playing & { resourceType?: string; resourceIsTryType?: boolean;
  resourceIsFullTryType?: boolean; isTryVoice?: boolean; freeTrialInfo?: unknown });
 return !!p && !!row && (row.resourceType ?? p.resourceType) === "track" &&
  (!row.resourceType || !p.resourceType || row.resourceType === p.resourceType) &&
  !p.isTryVoice && !p.resourceIsTryType && !p.resourceIsFullTryType && !p.freeTrialInfo;
}

export const ncmControls = {
	pause(): boolean {
		releaseAutoMix(false, "pause");
		if (!isPlaying()) return true;
		return clickEl(nativeFooter().play, "play/pause");
	},
	resume(): boolean {
		if (isPlaying()) return true;
		return clickEl(nativeFooter().play, "play/pause");
	},
	toggle(_paused: boolean): boolean {
		releaseAutoMix(false, "toggle");
		// 原生 play 按钮本身是播放/暂停切换钮，直接 click 即可
		return clickEl(nativeFooter().play, "play/pause");
	},
	next(): boolean {
		if (awaitingAutoAdvance()) {
			// Our automatic Next was already accepted by the native button and the
			// host has not published the new identity yet. Adopt that single native
			// advance for the user instead of swallowing the click or clicking twice.
			const adoptNext = pendingAutoAdvance?.kind === "next";
			releaseAutoMix(false, "manual-next");
			pendingAutoAdvance = null;
			if (adoptNext) {
				beginManualPlaybackAdvance();
				return true;
			}
			// A pending replay does not fulfill the user's request for the next
			// song. Cancel its ownership and continue with the actual manual step.
		}
		return backgroundStepReceipt.run("next", () => this.tryManualShuffleStep("next") ?? runManualPlaybackAdvance(() => clickEl(nativeFooter().next, "next"), "manual-next"));
	},
	prev(): boolean {
		// A previous-track click must win over an unconfirmed automatic Next.
		// Cancel the old automatic state first, then send one native previous.
		if (awaitingAutoAdvance()) {
			releaseAutoMix(false, "manual-prev");
			pendingAutoAdvance = null;
		}
		return backgroundStepReceipt.run("prev", () => this.tryManualShuffleStep("prev") ?? runManualPlaybackAdvance(() => clickEl(nativeFooter().prev, "prev"), "manual-prev"));
	},
	nativeNext(afterNaturalEnd = false, markIssued?: () => void): boolean {
		// AutoMix can send next before the host has updated its play ID. A click in
		// that window must not issue another transport command against the old item.
		if (awaitingAutoAdvance() || isUserPlaybackSeeking()) return false;
		const store = getNCMStore(true);
		const nativePlaybackId = getNativePlaybackIdentity();
		const state = getNCMState(), p = state?.playing;
		if (!store || nativePlaybackId === null || !p || Number(p.playingState) !== PS_PLAYING) return false;
		// The original footer and file-mode jump2Track both locate the first
		// matching resourceId; the Shell can distinguish later queue ordinals, but
		// these automatic native transport calls can't. Keep that choice native.
		const queue = state?.playingList?.curPlayingList ?? [];
		const currentId = queueItemId(p.curPlaying);
		let matchingRows = 0;
		if (currentId && queue.some(item => queueItemId(item) === currentId && ++matchingRows > 1)) return false;
		clearNativeRepeatExpectation();
		const attempt = { store, nativePlaybackId, until: Date.now() + 1800, kind: "next" as const };
		pendingAutoAdvance = attempt;
		const btn = byTestId("tid_playbar_next_btn", true);
		let accepted = false;
		if (btn && (btn.disabled || btn.matches?.(":disabled"))) {
			// A present disabled control is an explicit host refusal, even at EOF.
		} else if ((afterNaturalEnd || !btn) && p?.playingMode === "playOrder") {
			// Host onPlayEnd (file queue): refuse the last row, then jump2Track(next, end, native).
			// Unlike a pixel-hidden footer or a manual Next, this preserves native EOF semantics.
			const d = getPlaybackDecision("automatic");
			const i = currentQueueIndex(queue, p.curPlaying, currentId);
			const row = queue[i], next = queue[i + 1];
			if (String(p.playId ?? "") && String(p.playId) !== "0" && Number(p.playingState) === PS_PLAYING &&
				d.nativePlaybackId === nativePlaybackId && !d.modePending && !d.userSeeking && d.action === "play" &&
				!d.shuffle && d.backendMode === "playOrder" && d.repeat === "off" && i >= 0 && i + 1 < queue.length &&
				next === d.target && eligibleMusicRow(p,row) && queueItemId(next) !== currentId &&
				queueAudioId(row) === String(p.resourceTrackId ?? "") && queueAudioId(next) === d.targetId &&
				queue.every((item, idx) => Number.isFinite(item.displayOrder) &&
					(idx === 0 || item.displayOrder! > queue[idx - 1].displayOrder!)) &&
				matchingRows === 1 && store === getNCMStore() && nativePlaybackId === getNativePlaybackIdentity()) {
				markIssued?.();
				try { accepted = acceptsAutoDispatch(store.dispatch({type:"playingList/jump2Track",
					payload:{flag:1,type:"end",triggerScene:"native"}}),
					() => { if (pendingAutoAdvance === attempt) pendingAutoAdvance = null; }); } catch { /* uncertain */ }
			}
		} else if (btn) {
			markIssued?.();
			accepted = clickEl(btn, "next");
		}
		if (!accepted && pendingAutoAdvance === attempt) pendingAutoAdvance = null;
		return accepted;
	},
	// Automatic repeat is a replay of the current queue row, not a manual Next
	// (which intentionally selects another song in repeat-one mode). Keep the
	// same single-flight transport lease, without cancelling the active mixer
	// or marking this command as a user selection. Dispatch is not completion:
	// the mixer must still observe a fresh native play generation and Load.
	nativeRepeat(markIssued?: () => void): boolean {
		if (awaitingAutoAdvance() || isUserPlaybackSeeking()) return false;
		const store = getNCMStore(true);
		const decision = getPlaybackDecision("automatic");
		const playing = getNCMState()?.playing;
		const nativePlaybackId = getNativePlaybackIdentity();
		const queue = getNCMState()?.playingList?.curPlayingList ?? [];
		const currentId = queueItemId(playing?.curPlaying) || String(playing?.resourceTrackId ?? "");
		const index = currentQueueIndex(queue, playing?.curPlaying, currentId);
		const row = index >= 0 ? queue[index] : undefined;
		if (!store || !playing || nativePlaybackId === null || !String(playing.playId ?? "") ||
			String(playing?.playId) === "0" || Number(playing?.playingState) !== PS_PLAYING ||
			nativePlaybackId !== decision.nativePlaybackId ||
			decision.modePending || decision.userSeeking || decision.action !== "repeat" ||
			decision.repeat !== "one" || decision.backendMode !== "playOneCycle" ||
			!row || !eligibleMusicRow(playing, row) || decision.target !== row || !decision.targetId || decision.targetId === "0" || currentId === "0" ||
			queueItemId(row) !== currentId || queueAudioId(row) !== decision.targetId ||
			String(playing?.resourceTrackId ?? playing?.curPlaying?.track?.id ?? "") !== decision.targetId ||
			getNCMStore() !== store || getNativePlaybackIdentity() !== nativePlaybackId) return false;
		const attempt = { store, nativePlaybackId, until: Date.now() + 1800, kind: "repeat" as const };
		pendingAutoAdvance = attempt;
		// Publish before dispatch: native Load can synchronously precede Redux's
		// new playId. The observer retains that real Load until the new generation
		// appears, while refusing callbacks that reuse the outgoing audio ID.
		const host = window as RepeatClockWindow, clock = host.__AMS_NATIVE_CLOCK__;
		const expectation: NativeRepeatExpectation = {
			store, fromPlayId: String(playing.playId), resourceId: currentId, trackId: decision.targetId,
			priorAudioId: clock && clock.playId === String(playing.playId) &&
				clock.resourceId === currentId && clock.trackId === decision.targetId ? clock.audioId : "",
			issuedAt: performance.now(), until: Date.now() + 8000,
		};
		host.__AMS_NATIVE_REPEAT_EXPECTATION__ = expectation;
		try {
			// The host short-circuits a same-row selection with flag=0 (Fe.cur).
			// Use the restart operation of the native repeat-one end branch instead;
			// do not synthesize an End notification, rewrite Redux state or force play.
			markIssued?.();
			const accepted = acceptsAutoDispatch(store.dispatch({
				type: "playing/setPlaying",
				payload: { trackIn: row, playingState: PS_PLAYING, fromType: "end", triggerScene: "native" },
			}), () => {
				if (pendingAutoAdvance === attempt) pendingAutoAdvance = null;
				clearNativeRepeatExpectation(expectation);
			});
			if (!accepted) {
				if (pendingAutoAdvance === attempt) pendingAutoAdvance = null;
				clearNativeRepeatExpectation(expectation);
			}
			return accepted;
		} catch {
			if (pendingAutoAdvance === attempt) pendingAutoAdvance = null;
			clearNativeRepeatExpectation(expectation);
			return false;
		}
	},
	// Undefined means the host still owns this control; false means do not fall back
	// to an unverified target in combined shuffle+repeat-one.
	tryManualShuffleStep(direction: "next" | "prev"): boolean | undefined {
		if (awaitingAutoAdvance()) {
			if (direction === "next" && pendingAutoAdvance?.kind === "next") {
				releaseAutoMix(false, "manual-next");
				pendingAutoAdvance = null;
				beginManualPlaybackAdvance();
				return true;
			}
			releaseAutoMix(false, direction === "next" ? "manual-next" : "manual-prev");
			pendingAutoAdvance = null;
		}
		const decision = getPlaybackDecision(direction === "next" ? "manual-next" : "manual-prev");
		if (!decision.shuffle || decision.repeat !== "one" || decision.backendMode !== "playOneCycle") return undefined;
		if (decision.modePending || decision.action !== "play" || !decision.target) return false;
		// A dispatch response is not a native track change. Avoid sending the same target twice.
		const now = Date.now();
		const store = getNCMStore();
		if (pendingManualStep && pendingManualStep.store === store && pendingManualStep.nativePlaybackId === decision.nativePlaybackId && now < pendingManualStep.until) return false;
		const ok = this.playOneTrack(decision.target);
		pendingManualStep = ok ? { store, nativePlaybackId: decision.nativePlaybackId, until: now + 900 } : null;
		return ok;
	},
	/** seek（秒）：legacyNativeCmder callAdapter（main thread 实测通道） */
	seek(seconds: number, expected?: NonNullable<ReturnType<typeof getNativeSeekTarget>>, onRefused?: () => void): boolean {
		let hold: ReturnType<typeof beginUserPlaybackSeek> = null;
		try {
			if (!Number.isFinite(seconds) || seconds < 0) return false;
			if (expected) {
				if (awaitingAutoAdvance() || isUserPlaybackSeeking()) return false;
			} else {
				// A user scrub cancels the old automatic transition synchronously and
				// holds automatic scheduling until the host acknowledges this seek.
				releaseAutoMix(false, "manual-seek");
				hold = beginUserPlaybackSeek();
			}
			const cmder = (window as any).legacyNativeCmder;
			const adapter = cmder?._envAdapter?.callAdapter;
			if (typeof adapter !== "function") {
				console.warn("[AMS controls] legacyNativeCmder 不可用，seek 降级失败");
				hold?.cancel();
				return false;
			}
			const current = getNativeSeekTarget();
			if (!current || (expected && (current.store !== expected.store || current.playId !== expected.playId ||
				current.resourceId !== expected.resourceId || current.trackId !== expected.trackId ||
				current.durationMs !== expected.durationMs))) {
				hold?.cancel();
				return false;
			}
			const { playId, trackId } = current;
			const respond = (answer: unknown) => {
				// Only a negative acknowledgement is actionable. Positive, duplicate
				// or late replies are not receipts and must not extend userSeeking
				// into an already-started automatic transition.
				if (answer === false) {
					onRefused?.();
					hold?.cancel();
				}
			};
			const result = adapter.call(cmder._envAdapter, "audioplayer.seek", respond, [
				playId,
				`${trackId}|seek|${rand6()}`,
				seconds,
			]);
			if (result !== false) hold?.pendingHost();
			if ((onRefused || hold) && result && typeof result.then === "function")
				void Promise.resolve(result).then(respond, () => respond(false));
			if (result === false) hold?.cancel();
			return result !== false;
		} catch (err) {
			hold?.cancel();
			console.warn("[AMS controls] seek 失败", err);
			return false;
		}
	},
	/** No verified native speed command or receipt for this host build.
	 * Keep this compatibility method fail-closed; AutoMix adjusts only its own media element. */
	setPlaybackRate(_rate: number): boolean {
		return false;
	},
	/** 播放队列定点（队列面板/搜索结果等场景）：无原生按钮通道，保留 dispatch。
	 * 运行时实证（CDP，3.1.42）：item 必须是完整原生形状（17 字段）才能播放
	 * 队列外的歌（实测 Stairway to Heaven 成功入队并播放）；字段不全会被 saga
	 * 静默拒绝——这就是"点歌没反应"的根因。队列内的歌也可传 resourceId 字符串
	 * （saga 会自行在 curPlayingList 里查找，实测通过）。 */
	playOneTrack(item: NCMQueueItem, options?: { respectExplicitRefusal?: boolean }): boolean {
		return runManualPlaybackAdvance(() => dispatch({
			type: "playing/playOneTrackInPlayingList",
			payload: { item, switchType: "call", flag: 0, triggerScene: "playingList" },
		}, options?.respectExplicitRefusal === true), "manual-select");
	},
	/** 从歌曲数据构造完整原生形状队列条目并播放（所有"点歌播放"入口统一用这个）。
	 *
	 * 关键（本轮实测）：只 dispatch playOneTrackInPlayingList 时，歌能播，但
	 * 播放列表里**没有这首歌**（实测 idx=-1），于是原生"上一首/下一首"找不到
	 * 下家——表现就是切歌按钮点了毫无反应。原生点歌的正确姿势是两步：
	 *   1) playingList/replaceCurPlayingList 装载整张列表（建立游标）
	 *   2) playing/playOneTrackInPlayingList 传 resourceId 字符串定点播放
	 * （CDP 实测：replace 3 首后 idx=1，next→Seigfried，prev→回原曲，全通）
	 * 传入 context.list 时装载整张列表；不传就只装载当前这一首（游标恒为 0）。 */
	playSong(song: TrackInput, context?: SongContext): boolean {
		const sourceStore = getNCMStore(true);
		if (!sourceStore) return false;
		const request = ++songRequest;
		const currentRequest = () => request === songRequest && getNCMStore(true) === sourceStore;
		const build = (s: typeof song, order: number): NCMQueueItem => ({
			id: s.id,
			displayOrder: order,
			randomOrder: context?.shuffleOrder?.[order] ?? order,
			isPlayedOnce: false,
			ai: "",
			aiRcmd: false,
			scene: context?.scene ?? "playlist",
			href: context?.href ?? "",
			text: context?.text ?? "",
			localTrack: {},
			track: {
				id: s.id,
				name: s.name ?? "",
				duration: s.durationMs ?? 0,
				artists: (s.artists ?? []).map((a) => ({
					id: a.id ?? 0,
					name: a.name ?? "",
				})),
				album: {
					id: s.albumId ?? 0,
					name: s.albumName ?? "",
					picUrl: s.cover ?? "",
				},
			},
			resourceType: "track",
			fromInfo: {},
			resourceId: s.id,
			trackId: s.id,
			referInfo: {},
		});

		const list = context?.list?.length ? context.list : [song];
		const items = list.map((s, i) => build(s, i));
		const targetId = String(song.id);
		// 1) 装载列表（游标由此建立）
		releaseAutoMix(false, "manual-select");
		pendingAutoAdvance = null;
		const cancelManual = beginManualPlaybackAdvance();
		const replaced = dispatch({
			type: "playingList/replaceCurPlayingList",
			payload: { list: items },
		});
		if (!currentRequest() || (!replaced && context?.shuffleOrder)) { cancelManual(); return false; }
		// 2) 一般以 resourceId 定点；重复曲目时把预选的队列条目交给宿主。
		const selected = context?.shuffleStart === undefined ? undefined : items[context.shuffleStart];
		const target = selected && items.filter(item => String(item.id) === targetId).length > 1 ? selected : targetId;
		const ok = dispatch({
			type: "playing/playOneTrackInPlayingList",
			payload: {
				item: target,
				switchType: "call",
				flag: 0,
				triggerScene: "playingList",
			},
		});
		// 兜底：列表装载路径若没把这首歌播起来（构造条目字段不全时 saga 会静默
		// 拒绝），1.2s 后检查当前曲目，不是它就直接塞完整条目走老通道。
		deferCommand(() => {
			if (!currentRequest()) return;
			try {
				const cur = getNCMState()?.playing?.curPlaying;
				if (String(cur?.track?.id ?? cur?.resourceId ?? "") === targetId) return;
				const item = selected ?? items.find((it) => String(it.id) === targetId) ?? items[0];
				dispatch({
					type: "playing/playOneTrackInPlayingList",
					payload: {
						item,
						switchType: "call",
						flag: 0,
						triggerScene: "playingList",
					},
				});
			} catch {}
		}, 1200);
		// 切歌通道不自动恢复播放（实测切完 playingState 停在 1=暂停，叠加 playFade
		// 淡入会表现为"音量突然变小"）。
		// 恢复策略：700ms 后按 playingState 判定（2=正在播放，其余=没播），
		// 先派发 playing/resume（实测 1→2 生效），400ms 后仍未播则补点原生播放键。
		// 旧代码条件写反（===2 才 resume），且用按钮 class 判断暂停态——两者都会误判。
		deferCommand(() => {
			if (!currentRequest()) return;
			try {
				if (isPlaying()) return;
				dispatch({
					type: "playing/resume",
					payload: { triggerScene: "unknown" },
				});
				deferCommand(() => {
					if (!currentRequest()) return;
					try {
						if (!isPlaying()) clickEl(nativeFooter().play, "play-after-song");
					} catch {}
				}, 400);
			} catch {}
		}, 700);
		if (!replaced && !ok) cancelManual();
		return ok;
	},
	/** Playlist header shuffle is enable-only, preserves repeat and boots a randomized first item. */
	playShuffledSongs(list: TrackInput[], origin?: ListOrigin): boolean {
		if (!list.length) return false;
		const sourceStore = getNCMStore(true);
		if (!sourceStore) return false;
		const initial = getPlayModeSnapshot();
		if (!initial.available || initial.pending) return false;
		const before = getNCMState()?.playingList?.curPlayingList;
		const order = shuffledIndices(list.length);
		const ranks = Array(list.length).fill(0) as number[];
		order.forEach((index, rank) => { ranks[index] = rank; });
		const ids = list.map(track => String(track.id));
		if (!this.playSong(list[order[0]], { ...origin, list, shuffleOrder: ranks, shuffleStart: order[0] })) return false;
		const request = songRequest;
		const deadline = Date.now() + 850;
		const confirm = () => {
			if (request !== songRequest || getNCMStore() !== sourceStore) return;
			const queue = getNCMState()?.playingList?.curPlayingList;
			const sameItems = queue?.length === ids.length && queue.every((entry, i) => queueItemId(entry) === ids[i]);
			const queueAccepted = sameItems && (queue !== before ||
				queue.every((entry, i) => entry.randomOrder === ranks[i]));
			if (queueAccepted) {
				if (getNCMStore(true) !== sourceStore) return;
				const live = getPlayModeSnapshot();
				// If the user changed the mode while the queue was loading, do not overwrite it.
				if (live.pending || live.backendMode !== initial.backendMode ||
					live.shuffle !== initial.shuffle || live.repeat !== initial.repeat) return;
				setPlayIntent({ shuffle: true, repeat: initial.repeat }, (mode) => this.setPlayingMode(mode));
			} else if (Date.now() < deadline) {
				deferCommand(confirm, 40);
			}
		};
		confirm();
		return true;
	},
	/** 下一首播放：用原生 playingList/addItemToCurPlayingList 插入到当前曲之后，
	 *  不打断当前播放。offset 是当前曲在播放列表中的下标，原生 reducer 会在
	 *  offset+1 处插入，并自动同步到 native 队列。 */
	playNext(song: {
		id: string | number;
		name?: string;
		durationMs?: number;
		artists?: { id?: string | number; name?: string }[];
		albumId?: string | number;
		albumName?: string;
		cover?: string;
	}): boolean {
		const state = getNCMState(true);
		const queue = state?.playingList?.curPlayingList ?? [];
		const cur = state?.playing?.curPlaying;
		const curId = String(
			cur?.track?.id ?? cur?.resourceId ?? state?.playing?.resourceTrackId ?? "",
		);
		let index = queue.findIndex(
			(item) => String(item.resourceId ?? item.id) === curId,
		);
		if (index < 0) index = Math.max(0, queue.length - 1);
		const order = index + 1;
		const item: NCMQueueItem = {
			id: song.id,
			displayOrder: order,
			randomOrder: order,
			isPlayedOnce: false,
			ai: "",
			aiRcmd: false,
			scene: "playingList",
			href: "",
			text: "",
			localTrack: {},
			track: {
				id: song.id,
				name: song.name ?? "",
				duration: song.durationMs ?? 0,
				artists: (song.artists ?? []).map((a) => ({
					id: a.id ?? 0,
					name: a.name ?? "",
				})),
				album: {
					id: song.albumId ?? 0,
					name: song.albumName ?? "",
					picUrl: song.cover ?? "",
				},
			},
			resourceType: "track",
			fromInfo: {},
			resourceId: song.id,
			trackId: song.id,
			referInfo: {},
		};
		return dispatch({
			type: "playingList/addItemToCurPlayingList",
			payload: {
				trackList: [item],
				trackFrom: {
					resourceType: "track",
					scene: "playingList",
					fromInfo: {
						originalResourceType: "track",
						originalScene: "playingList",
						computeSourceResourceType: "track",
						sourceData: { id: "" },
					},
				},
				options: {
					clear: false,
					offset: index,
					play: false,
					aiPlay: false,
					playId: curId,
				},
				triggerScene: "playingList",
				triggerAction: "nextPlay",
			},
		});
	},
	/** 置换队列的 action 未实证，降级为仅开播点击项 */
	playFromList(_list: NCMQueueItem[], startItem: NCMQueueItem): boolean {
		return this.playOneTrack(startItem);
	},
	/** 音量 0~1。dispatch 通道实测生效（CDP：0.16 → 0.70，且被原生持久化）。
	 * 证据：app.chunk `n({type:"playing/setVolume",payload:{volume:e}})`，
	 * 其 saga 调 AudioPlayer.setVolume → 原生 `audioplayer.setVolume("","",v)`。
	 * payload 只带 volume（旧实现多塞了 triggerScene，无意义）。 */
	setVolume(volume: number): boolean {
		const v = Math.min(1, Math.max(0, Number(volume) || 0));
		rememberUserVolume(v);
		const request = (window as any).__AMS_USER_VOLUME__;
		releaseAutoMix(true, "user-volume");
		if (request !== (window as any).__AMS_USER_VOLUME__) return true;
		const ok = dispatch({ type: "playing/setVolume", payload: { volume: v } });
		if (request !== (window as any).__AMS_USER_VOLUME__) return ok;
		// dispatch 只更新 redux/UI；原生 AudioPlayer 还必须直连一次，否则会出现
		// “滑块在 0、实际仍是 100%”的错位（3.1.42 实测 audioplayer.setVolume 生效）。
		try {
			const cmder = (window as unknown as { legacyNativeCmder?: { _envAdapter?: { callAdapter?: Function } } }).legacyNativeCmder;
			const adapter = cmder?._envAdapter?.callAdapter;
			if (typeof adapter === "function") {
				adapter.call(cmder!._envAdapter, "audioplayer.setVolume", () => {}, ["", "", v]);
			}
		} catch {}
		return ok;
	},
	/** 播放模式：网易云单枚举 playingMode（无原生按钮通道，保留 dispatch，实机待复核） */
	setPlayingMode(mode: PlayingMode): boolean {
		return dispatch({
			type: "playing/switchPlayingMode",
			payload: { playingMode: mode, triggerScene: "hotKey" },
		});
	},
	likeCurrentTrack(): boolean {
		return dispatch({
			type: "async:hostResource/setLikeCurPlayingTrack",
			payload: {},
		});
	},
	/** 收藏/取消收藏任意歌曲（不限当前播放曲）。
	 * payload 形状实证：amui/.ncm-unpacked app.chunk 的 hostResource 组件：
	 * dispatch({type:"async:hostResource/setLikeTrack",payload:{isLike,resource,
	 * resourceType,from}})，likeTracksMap 随之响应式更新（列表星标即用它）。 */
	likeTrack(
		track: { id: string | number; name?: string },
		isLike: boolean,
	): boolean {
		return dispatch({
			type: "async:hostResource/setLikeTrack",
			payload: {
				isLike,
				resource: {
					resourceId: String(track.id),
					resourceName: track.name ?? "",
					resourceType: "song",
				},
				resourceType: "song",
				from: "miniBar",
			},
		});
	},
};

type HandoffVisualWindow = Window & {
	__AMLL_PROGRESS__?: { time?: number; updatedAt?: number; musicId?: string };
	__AMS_MIX_STATE__?: { advance?: { fromId: string; toId: string; until: number } };
	__AMS_BACKGROUND_STEP_V1__?: typeof backgroundStepReceipt;
};
const visualWindow = window as HandoffVisualWindow;
const backgroundStepReceipt = createBackgroundStepReceipt(
  () => { const store = getNCMStore(); return store ? {store,state:store.getState()} : null; },
  direction => {
    const decision = getPlaybackDecision(direction === "next" ? "manual-next" : "manual-prev");
    return !decision.modePending && !decision.userSeeking && decision.action === "play" ? decision.target : null;
  },
  row => ({resource:queueItemId(row), audio:queueAudioId(row as NCMQueueItem)}),
  (origin, target) => {
    const advance = visualWindow.__AMS_MIX_STATE__?.advance;
    if (advance?.fromId === origin.resource && advance.until > Date.now() &&
        (!target || advance.toId === target.resource)) return false;
    if (target) return getNCMStore(!0) === origin.store;
    if (isUserPlaybackSeeking() || getNCMStore(!0) !== origin.store) return false;
    if (Number(origin.playing.playingState) === 1) return true;
    const sample = visualWindow.__AMLL_PROGRESS__, length = Number(origin.playing.curPlaying?.track?.duration);
    const age = Date.now() - Number(sample?.updatedAt);
    const usableSource = Number(origin.playing.playingState) === 2 && Number.isFinite(length) && !!sample && typeof sample.time === "number" && Number.isFinite(sample.time) &&
      sample.time >= 0 && age >= 0 && age <= 900 && !!String(sample.musicId ?? "") &&
      [origin.resource,origin.audio,String(origin.playing.resourceTrackId ?? "")].includes(String(sample.musicId ?? ""));
    if (!usableSource) return false;
    const remaining = length - Number(sample?.time) - age;
    // Only the background animation may wait for slow acknowledgement of a
    // deliberate middle-of-song click. Do not extend the natural-tail guard.
    return remaining >= 8000 ? "slow-visual-ack" : remaining > 2500;
  }
);

export function startPlaybackControls() {
	if (!visualWindow.__AMS_BACKGROUND_STEP_V1__) visualWindow.__AMS_BACKGROUND_STEP_V1__ = backgroundStepReceipt;
	installPlayModeBridge((mode) => ncmControls.setPlayingMode(mode), (direction) => {
		const handled = ncmControls.tryManualShuffleStep(direction);
		if (handled === undefined) {
			++songRequest;
			releaseAutoMix(false, "manual-step");
			pendingAutoAdvance = null;
			beginManualPlaybackAdvance(); // AMLL is about to call its native adapter.
		}
		return handled;
	});
}

export function stopPlaybackControls() {
	clearNativeRepeatExpectation();
	backgroundStepReceipt.reset();
	if (visualWindow.__AMS_BACKGROUND_STEP_V1__ === backgroundStepReceipt) delete visualWindow.__AMS_BACKGROUND_STEP_V1__;
	++songRequest;
	for (const timer of commandTimers) clearTimeout(timer);
	commandTimers.clear();
	pendingManualStep = pendingAutoAdvance = null;
	stopPlayModeBridge();
}
