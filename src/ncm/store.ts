import { idleVolume, trackManualVolume } from "./idle-volume";
// 网易云 redux store 通路（三源一致实证）：
// - amui/src/comment-popup.ts:23
// - amui/src/topbar.ts:9
// - amll-bncm/packages/bncm/src/utils/ncm-play-queue.ts:61
// useNCMStore：把客户端 store 的切片镜像进 Vue 响应式状态。
// 订阅用 redux 原生 store.subscribe + 1s 兜底轮询（进度/音量等非 dispatch 变化）。

import { reactive, readonly } from "vue";
import type { NCMQueueItem, NCMState, NCMTrack } from "./types";

let cached: any | undefined;
let notFoundWarned = false;

export function getNCMStore(refresh = false): any | undefined {
	if (cached && !refresh) return cached;
	try {
		const store = (document.getElementById("root") as any)?._reactRootContainer
			?._internalRoot?.current?.child?.child?.memoizedProps?.store;
		if (!store && !notFoundWarned) {
			notFoundWarned = true;
			console.warn("[AMS] 未能获取网易云 redux store");
		}
		if (store?.subscribe && store?.getState && store?.dispatch) cached = store;
		else if (refresh) cached = undefined;
		return cached;
	} catch (err) {
		if (refresh) cached = undefined;
		if (!notFoundWarned) {
			notFoundWarned = true;
			console.warn("[AMS] 获取 redux store 出错", err);
		}
		return undefined;
	}
}

export function getNCMState(refresh = false): NCMState | undefined {
	try {
		return getNCMStore(refresh)?.getState?.();
	} catch {
		return undefined;
	}
}

/** 等待 store 可用（注入初期 #root 尚未挂载完成） */
export function waitForStore(timeoutMs = 30000): Promise<any> {
	return new Promise((resolve, reject) => {
		const started = Date.now();
		const tick = () => {
			const s = getNCMStore();
			if (s) return resolve(s);
			if (Date.now() - started > timeoutMs)
				return reject(new Error("store 获取超时（30s）"));
			setTimeout(tick, 200);
		};
		tick();
	});
}

export interface TrackView {
	metadataTrackId?: string;
	id: string;
	name: string;
	artists: string;
	artistList: { id?: string | number; name: string }[];
	cover: string;
	durationMs: number;
	albumId?: string | number;
	albumName?: string;
}

function trackFromState(state: NCMState | undefined): TrackView | null {
	if (!state) return null;
	try {
		const p = state.playing;
		if (!p) return null;
		const cur = p.curPlaying;
		const t: any = cur?.track ?? {};
		const name = String(t.name ?? p.resourceName ?? "");
		if (!name) return null;
		const artistList: TrackView["artistList"] = (t.artists ?? p.resourceArtists ?? []).map((a: any) => ({
			id: a?.id,
			name: String(a?.name ?? ""),
		}));
		return {
			id: String(cur?.resourceId ?? t.id ?? p.resourceTrackId ?? ""),
			metadataTrackId: String(t.id ?? p.resourceTrackId ?? ""),
			name,
			artists: artistList.map((a) => a.name).filter(Boolean).join(" / "),
			artistList,
			cover: String(t.album?.picUrl ?? p.resourceCoverUrl ?? ""),
			durationMs: Number(t.duration ?? 0),
			albumId: t.album?.id,
			albumName: t.album?.name,
		};
	} catch {
		return null;
	}
}

// Keep artwork ownership independent of queue metadata used by transport.
interface ToolbarArtwork {
	id: string;
	url: string;
	pending: boolean;
}
// Compare only the host's known unsigned image resize variants. Keep original
// URLs for the decoder; signed or unrecognized URLs are never rewritten here.
const COVER_CDN_SIZE = /^(https?:\/\/p\d+\.music\.126\.net\/[^?#\s]+)(?:\?(?:param=\d{1,5}y\d{1,5}|imageView&enlarge=1&thumbnail=\d{1,5}y\d{1,5}))?$/;
const coverIdentity = (url: string) => COVER_CDN_SIZE.exec(url)?.[1] ?? url;
const coverText = (url: unknown) => typeof url === "string" ? url.trim() : "";
const coverTrackId = (id: unknown) => typeof id === "string" || typeof id === "number" ? String(id).trim() : "";
const ownsArtwork = (track: string, trackId: unknown, rowId?: unknown) => {
	const a = coverTrackId(trackId), b = coverTrackId(rowId);
	return !!(a || b) && (!a || a === track) && (!b || b === track);
};

const COVER_PENDING_MS = 1800;
let lastArtworkTrack = "";
let lastResourceCover = "";
let outgoingResourceCover = "";
let artworkWaitSince = 0;

// Host progress dispatches occur at audio-frame frequency, even when none of
// the artwork fields change. Check raw scalar values (including in-place edits)
// before trimming, comparing CDN identities, or entering Vue's reactive mirror.
let lastArtworkInput: {
	resourceId: unknown; currentId: unknown; queueTrackId: unknown; queueRowId: unknown;
	resourceUrl: unknown; currentUrl: unknown; queueUrl: unknown;
	track: string; url: string; pending: boolean;
} | undefined;

/** A newly confirmed resource can arrive independently of curPlaying's queue row. */
function syncToolbarArtwork(state: NCMState | undefined): void {
	const p = state?.playing;
	const current = (p as (typeof p & { curTrack?: NCMTrack }) | undefined)?.curTrack;
	const queued = p?.curPlaying;
	const resourceId = p?.resourceTrackId, currentId = current?.id;
	const queueTrackId = queued?.track?.id, queueRowId = queued?.resourceId;
	const resourceUrl = p?.resourceCoverUrl, currentUrl = current?.album?.picUrl;
	const queueUrl = queued?.track?.album?.picUrl;
	const oldInput = lastArtworkInput;
	if (oldInput && oldInput.resourceId === resourceId && oldInput.currentId === currentId &&
		oldInput.queueTrackId === queueTrackId && oldInput.queueRowId === queueRowId &&
		oldInput.resourceUrl === resourceUrl && oldInput.currentUrl === currentUrl && oldInput.queueUrl === queueUrl &&
		oldInput.pending === (!!oldInput.track && !oldInput.url && Date.now() - artworkWaitSince < COVER_PENDING_MS)) return;

	const id = coverTrackId(resourceId ?? currentId ?? queueTrackId ?? queueRowId);
	const track = id === "0" ? "" : id;
	const native = coverText(resourceUrl);
	const currentOwns = ownsArtwork(track, currentId);
	const queueOwns = ownsArtwork(track, queueTrackId, queueRowId);
	const anyRowId = !!(coverTrackId(currentId) || coverTrackId(queueTrackId) || coverTrackId(queueRowId));
	const bound = (currentOwns ? coverText(currentUrl) : "") ||
		(queueOwns ? coverText(queueUrl) : "");
	if (track !== lastArtworkTrack) {
		outgoingResourceCover = lastResourceCover;
		lastArtworkTrack = track;
		artworkWaitSince = Date.now();
	}
	const staleResource = !!native && coverIdentity(native) === coverIdentity(outgoingResourceCover);
	const trustedNative = !staleResource && (currentOwns || queueOwns || !anyRowId);
	// A late unbound resource photo must never replace a photo owned by this
	// track. Only choose native ahead of bound when it is that same full image.
	const url = !track ? "" : bound ? native && coverIdentity(bound) === native ? native : bound
		: trustedNative ? native : "";
	if (url) lastResourceCover = url;
	const pending = !!track && !url && Date.now() - artworkWaitSince < COVER_PENDING_MS;
	lastArtworkInput = { resourceId, currentId, queueTrackId, queueRowId, resourceUrl, currentUrl, queueUrl, track, url, pending };
	const old = mirror.toolbarArtwork;
	if (old.id !== track || old.url !== url || old.pending !== pending) {
		mirror.toolbarArtwork = { id: track, url, pending };
	}
}

const EMPTY_QUEUE: NCMQueueItem[] = [];
const EMPTY_LIKED: Record<string, unknown> = {};

function queueFromState(state: NCMState | undefined): NCMQueueItem[] {
	try { return state?.playingList?.curPlayingList ?? EMPTY_QUEUE; }
	catch { return EMPTY_QUEUE; }
}

function likedFromState(state: NCMState | undefined): Record<string, unknown> {
	try { return state?.["async:hostResource"]?.likeTracksMap ?? EMPTY_LIKED; }
	catch { return EMPTY_LIKED; }
}

export interface PlaylistBrief {
	id: string;
	name: string;
	cover: string;
	trackCount: number;
	creatorUid?: string | number;
}

export interface HostProfile {
	uid: string;
	nickname: string;
	avatarUrl: string;
	isAnonymous: boolean;
}

export interface NCMMirror {
	track: TrackView | null;
	toolbarArtwork: ToolbarArtwork;
	queue: NCMQueueItem[];
	liked: Record<string, unknown>;
	playingMode: string;
	/** 登录态与用户资料（实机取证：store.host.uid/nickName/avatarUrl/isAnonymous） */
	profile: HostProfile | null;
	/** 用户歌单（实机取证：store["async:hostResource"].createPlaylist / favPlaylist，
	 * 条目含 id/coverImgUrl/creator/trackCount 等） */
	createPlaylists: PlaylistBrief[];
	favPlaylists: PlaylistBrief[];
	/** 主页个性化推荐歌单（实机取证：store["page:homePage"].recommendPlaylist） */
	recommendPlaylists: PlaylistBrief[];
	raw: NCMState | undefined;
}

// Compare the five visible scalar fields even when the host mutates a row in place.
// Copy on first difference only: progress-only dispatches need no new briefs or arrays.
function reconcileBriefs(previous: PlaylistBrief[], rows: unknown, limit = Infinity): PlaylistBrief[] {
	const before = previous;
	let next: PlaylistBrief[] | undefined;
	let count = 0;
	if (Array.isArray(rows)) {
		for (const row of rows) {
			try {
				if (!row?.id) continue;
				const id = String(row.id), name = String(row.name ?? "");
				const cover = String(row.coverImgUrl ?? row.picUrl ?? "");
				const trackCount = Number(row.trackCount ?? row.count ?? 0);
				const creatorUid = row.creator?.userId ?? row.userId;
				const old = before[count];
				if (old && old.id === id && old.name === name && old.cover === cover &&
					Object.is(old.trackCount, trackCount) && Object.is(old.creatorUid, creatorUid)) {
					next?.push(old);
				} else {
					if (!next) next = before.slice(0, count);
					next.push({ id, name, cover, trackCount, creatorUid });
				}
			} catch {
				// A malformed metadata row must not prevent the Shell from mounting
				// or suppress otherwise valid rows in the other playlist lanes.
				continue;
			}
			if (++count >= limit) break;
		}
	}
	return next ?? (before.length === count ? previous : before.slice(0, count));
}

const mirror = reactive<NCMMirror>({
	track: null,
	toolbarArtwork: { id: "", url: "", pending: false },
	queue: [],
	liked: {},
	playingMode: "",
	profile: null,
	createPlaylists: [],
	favPlaylists: [],
	recommendPlaylists: [],
	raw: undefined,
});

let stopMirrorWork: (() => void) | undefined;

export function stopMirror() { stopMirrorWork?.(); }

function profileFromState(state: NCMState | undefined): HostProfile | null {
	try {
		const h: any = state?.host;
		if (!h?.uid) return null;
		return {
			uid: String(h.uid),
			nickname: String(h.nickName ?? h.userName ?? ""),
			avatarUrl: String(h.avatarUrl ?? ""),
			isAnonymous: Boolean(h.isAnonymous),
		};
	} catch {
		return null;
	}
}

// Keep immutable view snapshots outside Vue. Iterating through the deep reactive
// mirror here would allocate a proxy per row even when the UI never reads it.
const playlistViews = {
	createPlaylists: [] as PlaylistBrief[],
	favPlaylists: [] as PlaylistBrief[],
	recommendPlaylists: [] as PlaylistBrief[],
};
function refreshList(key: keyof typeof playlistViews, rows: unknown) {
	const before = playlistViews[key];
	const next = reconcileBriefs(before, rows);
	if (next !== before) mirror[key] = playlistViews[key] = next;
}
type HostPlaylistSource = { createPlaylist?: unknown; favPlaylist?: unknown };
const hostLists = (state: NCMState | undefined) =>
	state?.["async:hostResource"] as (NCMState["async:hostResource"] & HostPlaylistSource);

let lastPollHead: PlaylistBrief[] | undefined;

// Preserve view-model identity when a native progress dispatch changes no visible metadata.
function sameFields<T extends object>(a: T | null, b: T | null): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return Object.keys(b).every((key) => Object.is(a[key as keyof T], b[key as keyof T]));
}
function sameTrack(a: TrackView | null, b: TrackView | null): boolean {
	if (a === b) return true;
	if (!a || !b || a.artistList.length !== b.artistList.length) return false;
	return Object.keys(b).every((key) => key === "artistList" || Object.is(a[key as keyof TrackView], b[key as keyof TrackView])) &&
		a.artistList.every((artist, i) => sameFields(artist, b.artistList[i]));
}
export function syncMirror() {
	const state = getNCMState();
	syncToolbarArtwork(state);
	const track = trackFromState(state);
	if (!sameTrack(mirror.track, track)) mirror.track = track;
	mirror.queue = queueFromState(state);
	mirror.liked = likedFromState(state);
	mirror.playingMode = String(state?.playing?.playingMode ?? "");
	// 注意：这里**不再**把整个 redux state 挂到 mirror 上（mirror.raw = state）。
	// 那个字段全项目没有任何读取方，但每次赋值都会让 Vue 深度追踪整个 store，
	// 是主线程开销的一大来源。
	const profile = profileFromState(state);
	if (!sameFields(mirror.profile, profile)) mirror.profile = profile;
	const hr = hostLists(state);
	const home = state?.["page:homePage"];
	refreshList("createPlaylists", hr?.createPlaylist);
	refreshList("favPlaylists", hr?.favPlaylist);
	refreshList("recommendPlaylists", home?.recommendPlaylist);
}

export function startMirror() {
	if (stopMirrorWork) return;
	let active = true;
	let delayedSync: number | undefined;
	let unsubscribe: (() => void) | undefined;
	let fallbackPoll: number | undefined;
	stopMirrorWork = () => {
		if (!active) return;
		active = false;
		stopMirrorWork = undefined;
		window.clearTimeout(delayedSync);
		window.clearInterval(fallbackPoll);
		try { unsubscribe?.(); } catch { /* Host teardown must not leave timers running. */ }
	};
	// 订阅驱动：dispatch 后同步。
	//
	// 【性能关键】网易云在播放时会**逐帧** dispatch（audioplayer.onPlayProgress），
	// 原来每帧都跑一次 syncMirror → 重建 track/queue/liked/profile 四个对象
	// → 所有依赖的 computed 失效 → 整棵 Vue 树重渲染 + 样式重算。
	// 实测：RecalcStyles 2023/6s、主线程 49%。
	// 现在做 220ms 节流：最多 4.5 次/秒，UI 根本看不出差别。
	let syncQueued = false;
	let lastSyncAt = 0;
	const SYNC_MIN_MS = 220;
	const scheduleSync = () => {
		if (!active) return;
		// Do not wait for the full Vue mirror's throttle to publish art. This
		// touches two small metadata rows and only publishes on a real change.
		try { syncToolbarArtwork(getNCMState()); } catch { /* normal poll fallback */ }
		if (syncQueued) return;
		syncQueued = true;
		const wait = Math.max(0, SYNC_MIN_MS - (Date.now() - lastSyncAt));
		delayedSync = window.setTimeout(() => {
			delayedSync = undefined;
			if (!active) return;
			syncQueued = false;
			lastSyncAt = Date.now();
			try {
				syncMirror();
			} catch {
				/* 单次同步失败不影响播放 */
			}
		}, wait);
	};
	try {
		const unsubscribeHost = getNCMStore()?.subscribe?.(scheduleSync);
		if (typeof unsubscribeHost === "function") unsubscribe = unsubscribeHost;
	} catch {
		/* 订阅失败靠低频兜底 */
	}
	// 低频兜底（非 dispatch 路径的变更，如 host 登录态异步写入）；轻量去抖：签名比对
	fallbackPoll = window.setInterval(() => {
		if (!active) return;
		try {
			const head = reconcileBriefs(lastPollHead ?? [], hostLists(getNCMState())?.createPlaylist, 3);
			if (head !== lastPollHead) {
				lastPollHead = head;
				syncMirror();
			}
		} catch {
			/* 忽略 */
		}
	}, 5000);
	syncMirror();
}

/** Persist user intent separately from native temporary AutoMix gain. */
export function readUserVolume(): number | null {
	try {
		const raw = localStorage.getItem("ams-user-volume");
		if (raw === null || raw.trim() === "") return null;
		const value = Number(raw);
		return Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
	} catch { return null; }
}
export function rememberUserVolume(volume: number): void {
	const v = Math.max(0, Math.min(1, Number(volume) || 0));
	trackManualVolume(v, Number((getNCMState()?.playing as any)?.playingVolume));
	(window as unknown as Record<string, unknown>).__AMS_USER_VOLUME__ = { v, until: Date.now() + 60000 };
	try { localStorage.setItem("ams-user-volume", String(v)); } catch { /* storage may be unavailable */ }
}

/** 播放状态镜像（paused 需轮询，客户端无可靠 dispatch 通知） */
export const playback = reactive({ paused: false, position: 0, volume: -1 });

/** 播放历史（Apple Music 的队列面板下半部分是 History）。
 * 切歌时把上一首塞进来，最多 20 条。 */
export const history = reactive<{ items: any[] }>({ items: [] });

/** 进度来源（实测结论）：
 * 原生 `audioplayer.onPlayProgress` 只允许一个回调，且已被 AMLL 歌词插件占用
 * （它用 channel.registerCall 注册）。壳再注册会抛 "already registered"，
 * 旧实现的 `window.appendRegisterCall("PlayProgress", …)` 走的是 v2 通道，
 * 在 3.1.42 上是空操作 —— 这就是"进度条不动、右边数字不动"的根因。
 * 现在的做法：读 AMLL 暴露的只读桥 window.__AMLL_PROGRESS__（它每秒 60 次更新），
 * 拿不到时退回本地累计（会漂移，仅作兜底）。 */
function readBridgeProgress(trackId: string): { time: number; duration: number } | null {
	const b = (window as any).__AMLL_PROGRESS__;
	if (!b || !Number.isFinite(b.time)) return null;
	// A's last progress callback must never be consumed as the first sample of B.
	if (b.musicId != null && String(b.musicId) !== String(trackId)) return null;
	if (typeof b.updatedAt === "number" && Date.now() - b.updatedAt > 2000) return null;
	return { time: b.time, duration: Number(b.duration) || 0 };
}

let playbackTimer: number | undefined;
export function stopPlaybackPolling() {
	if (playbackTimer === undefined) return;
	window.clearInterval(playbackTimer);
	playbackTimer = undefined;
}

export function startPlaybackPolling() {
	if (playbackTimer != null) return;
	let lastTrackId = "";
	let lastTrack: any = null;
	let anchorTime = 0;
	let anchorPos = 0;
	playbackTimer = window.setInterval(() => {
		const state = getNCMState();
		syncToolbarArtwork(state);
		const track = trackFromState(state);
		if (!track) return;
		if (track.id !== lastTrackId) {
			if (lastTrack && lastTrack.id !== track.id) {
				history.items.unshift(lastTrack);
				if (history.items.length > 20) history.items.pop();
			}
			lastTrack = track;
			lastTrackId = track.id;
			anchorTime = Date.now();
			anchorPos = 0;
			playback.position = 0;
		}
		const ended = (window as any).__AMS_NATIVE_ENDED__;
		if (ended && ended.playId === String(state?.playing?.playId) && ended.resourceId === String(track.id)) {
			playback.position = track.durationMs;
			playback.paused = true;
			return;
		}
		const bridge = readBridgeProgress(String(track.id));
		if (bridge && bridge.time >= 0) {
			// 真实进度（含 seek / 切歌）
			playback.position = Math.round(bridge.time);
			anchorPos = playback.position;
			anchorTime = Date.now();
		} else if (!playback.paused) {
			// 兜底：本地累计
			playback.position = anchorPos + (Date.now() - anchorTime);
		}
		playback.paused = !isPlayingState(state);
		// 音量字段是 playingVolume（0~1）；旧代码读 state.playing.volume（不存在）
		// → 永远 -1 → 滑块恒显示 70%，与实际音量脱节
		const vol = Number((state?.playing as any)?.playingVolume ?? NaN);
		// 用户刚拖过音量时，redux 的 playingVolume 可能还是旧值（dispatch 未落地/被原生覆盖），
		// 轮询不能把它写回滑块，否则顶栏会“永远满音量”。60 秒内以用户覆盖为准。
		const volWin = window as unknown as {
			__AMS_USER_VOLUME__?: { v?: number; until?: number };
			__AMS_MIX_STATE__?: { phase?: string };
		};
		const ov = volWin.__AMS_USER_VOLUME__;
		const ovActive = !!ov && typeof ov.v === "number" && Number.isFinite(ov.v) &&
			typeof ov.until === "number" && Number.isFinite(ov.until) && Date.now() < ov.until;
		if (ovActive) {
			playback.volume = Math.max(0, Math.min(1, ov!.v!));
		} else {
			if (ov && typeof ov.until === "number" && Date.now() >= ov.until) {
				try { delete volWin.__AMS_USER_VOLUME__; } catch { /* ignore */ }
			}
			const mixActive = !!volWin.__AMS_MIX_STATE__ && volWin.__AMS_MIX_STATE__.phase !== "idle";
			if (!mixActive && Number.isFinite(vol) && vol >= 0 && vol <= 1) {
				const nativeVol = idleVolume(vol);
				playback.volume = nativeVol;
				// External/native changes become the new observed user volume instead
				// of being permanently masked by an old Shell preference.
				try {
					const saved = String(nativeVol);
					if (localStorage.getItem("ams-user-volume") !== saved) localStorage.setItem("ams-user-volume", saved);
				} catch { /* storage may be unavailable */ }
			} else if (!mixActive) {
				const preferred = readUserVolume();
				if (preferred !== null) playback.volume = preferred;
			}
		}
		// 进度轮询：250ms。
		// 进度条不再用 CSS 过渡（在 backdrop-filter 祖先里会退化成主线程逐帧重算），
		// 所以靠提高轮询频率保证视觉平滑：4Hz 在 3px 细条上肉眼不可见。
	}, 250);
}

/** playingState：2=正在播放，其余（1=暂停/就绪）=未播放（CDP 实测） */
function isPlayingState(state: NCMState | undefined): boolean {
	return Number((state as any)?.playing?.playingState) === 2;
}

export function useNCMStore() {
	return readonly(mirror);
}
