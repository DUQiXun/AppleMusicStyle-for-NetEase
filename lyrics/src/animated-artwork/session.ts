import { resolveAnimatedArtwork, type ArtworkSource, type ArtworkTrack } from "./provider";
import { startArtworkScene } from "./scene";
import { Hls, FetchLoader } from "hls.js/light";
// Enforce the media origin at every playlist, segment and key request. Ordinary page CSP,
// CORS and redirect policy remain in effect. No worker, eval, external script or native proxy.
const secureLoader = {
  loader: FetchLoader, enableWorker: false, enableSoftwareAES: false,
  fetchSetup: async (context: {url:string}, init: RequestInit) => {
    const u=new URL(context.url);
    if(u.protocol!=="https:" || u.origin!=="https://mvod.itunes.apple.com" || u.username || u.password) throw Error("Unexpected media origin");
    return new Request(u.href,{...init,credentials:"omit",redirect:"error",referrerPolicy:"no-referrer"});
  },
};

const MAX_PROVIDER_BYTES = 6 * 1024 * 1024;
const MAX_SECONDS = 35;
const MAX_SIDE = 1920;
const MAX_PIXELS = 2_100_000;
const START_TIMEOUT_MS = 20000;
const STALL_TIMEOUT_MS = 3500;
const QUALITY_DEBOUNCE_MS = 120;
const SHRINK_HOLD_MS = 2500;
const SHRINK_HYSTERESIS = 1.25;
const SCENE_RECHECK_MS = 500;
const ALLOWED_TYPES = ["video/mp4", "video/webm"] as const;
const HLS_MIME = "application/vnd.apple.mpegurl";
type VideoType = typeof ALLOWED_TYPES[number];

export type HlsQualityLevel = {
	width?: number;
	height?: number;
	bitrate?: number;
	averageBitrate?: number;
};
export type HlsQualityChoice = {
	preferred: number;
	cap: number;
	tierWidth: number;
	tierHeight: number;
	requiredWidth: number;
	requiredHeight: number;
	dpr: number;
};
export type QualityTransition = "keep" | "raise" | "lower";
type QualityHls = {
	levels?: readonly HlsQualityLevel[];
	autoLevelCapping: number;
	startLevel: number;
	nextLevel?: number;
	loadLevel?: number;
	nextLoadLevel?: number;
	destroy(): void;
};
type EventHls = QualityHls & {
	on(event: string, callback: (...args: any[]) => void): void;
	loadSource(url: string): void;
	attachMedia(media: HTMLMediaElement): void;
};

function finitePositive(value: unknown): number {
	const number = Number(value);
	return Number.isFinite(number) && number > 0 ? number : 0;
}

function safeLevel(level: HlsQualityLevel | undefined): { width: number; height: number } | null {
	const width = finitePositive(level?.width);
	const height = finitePositive(level?.height);
	if (!width || !height || Math.max(width, height) > MAX_SIDE || width * height > MAX_PIXELS) return null;
	return { width, height };
}

/**
 * Preselect a stable HLS tier from the actual rendered video box in device pixels.
 * hls.js keeps levels sorted by height/bitrate. We cap at the end of the chosen
 * resolution tier so ABR may still drop bitrate/resolution on a weak network.
 */
export function selectHlsQuality(
	levels: readonly HlsQualityLevel[] | null | undefined,
	cssWidth: number,
	cssHeight: number,
	dpr: number,
): HlsQualityChoice | null {
	if (!Array.isArray(levels) || !levels.length) return null;
	const width = Number(cssWidth);
	const height = Number(cssHeight);
	const ratio = Number(dpr);
	if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0 ||
		!Number.isFinite(ratio) || ratio <= 0) return null;
	const requiredWidth = width * ratio;
	const requiredHeight = height * ratio;
	const safe: Array<{ index: number; width: number; height: number }> = [];
	for (let index = 0; index < levels.length; index++) {
		const dimensions = safeLevel(levels[index]);
		if (dimensions) safe.push({ index, ...dimensions });
	}
	if (!safe.length) return null;
	let tier = safe.find((level) => level.width >= requiredWidth && level.height >= requiredHeight);
	if (!tier) {
		const max = safe[safe.length - 1];
		tier = safe.find((level) => level.width === max.width && level.height === max.height) ?? max;
	}
	let cap = tier.index;
	for (const level of safe) {
		if (level.index > cap && level.width === tier.width && level.height === tier.height) cap = level.index;
	}
	return {
		preferred: tier.index,
		cap,
		tierWidth: tier.width,
		tierHeight: tier.height,
		requiredWidth,
		requiredHeight,
		dpr: ratio,
	};
}

/** Growth raises immediately. Shrinking needs substantial headroom before a hold timer may lower the cap. */
export function planQualityTransition(
	current: HlsQualityChoice,
	next: HlsQualityChoice,
	requiredWidth: number,
	requiredHeight: number,
): QualityTransition {
	if (next.cap > current.cap) return "raise";
	if (next.cap >= current.cap) return "keep";
	const width = finitePositive(requiredWidth);
	const height = finitePositive(requiredHeight);
	if (!width || !height) return "keep";
	const headroom = Math.min(current.tierWidth / width, current.tierHeight / height);
	return headroom >= SHRINK_HYSTERESIS ? "lower" : "keep";
}

function maxSafeHlsLevel(levels: readonly HlsQualityLevel[] | null | undefined): number {
	if (!Array.isArray(levels)) return -1;
	let max = -1;
	for (let index = 0; index < levels.length; index++) {
		if (safeLevel(levels[index])) max = index;
	}
	return max;
}

function currentDprValue(): number {
	const value = Number(window.devicePixelRatio);
	return Number.isFinite(value) && value > 0 ? value : 1;
}

function blendScale(): { width: number; height: number } {
	let mobile = false;
	try {
		mobile = typeof window.matchMedia === "function" &&
			window.matchMedia("(orientation: landscape) and (max-width: 760px)").matches;
	} catch { /* no media query support */ }
	return mobile ? { width: 1.53, height: 1.39 } : { width: 1.64, height: 1.58 };
}

function visibleRect(el: Element | null | undefined): { width: number; height: number } | null {
	if (!el || el.closest?.("[data-ams-artwork-prewarm]")) return null;
	const html = el as HTMLElement;
	if (!html.isConnected) return null;
	if (typeof el.getClientRects === "function" && el.getClientRects().length === 0) return null;
	const rect = el.getBoundingClientRect();
	if (!Number.isFinite(rect.width) || !Number.isFinite(rect.height) || rect.width <= 0 || rect.height <= 0) return null;
	if (typeof window.getComputedStyle === "function") {
		const style = window.getComputedStyle(el);
		if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return null;
	}
	return { width: rect.width, height: rect.height };
}

function blendExpected(cover: HTMLElement): boolean {
	return cover.hasAttribute?.("data-artwork-blend") ||
		!!cover.closest?.("[data-artwork-scene], .lyric-player-horizonal");
}

function layoutFromVideo(video: HTMLVideoElement | null | undefined): { width: number; height: number } | null {
	const videoRect = visibleRect(video);
	if (!videoRect) return null;
	const cover = video!.closest?.(".amll-cover-image") as HTMLElement | null | undefined;
	if (cover) {
		const coverRect = visibleRect(cover);
		const alreadyExpanded = !!coverRect &&
			(videoRect.width > coverRect.width * 1.05 || videoRect.height > coverRect.height * 1.05);
		if (coverRect && blendExpected(cover) && !alreadyExpanded) {
			const factor = blendScale();
			return { width: coverRect.width * factor.width, height: coverRect.height * factor.height };
		}
	}
	return videoRect;
}

function findVisibleVideo(): HTMLVideoElement | null {
	if (typeof document.querySelectorAll !== "function") return null;
	let best: HTMLVideoElement | null = null;
	let bestScore = -1;
	for (const el of Array.from(document.querySelectorAll<HTMLVideoElement>("#amll-view .amll-cover-image .amll-animated-artwork, .amll-cover-image .amll-animated-artwork"))) {
		const rect = visibleRect(el);
		if (!rect) continue;
		const score = (el.closest("#amll-view") ? 1e9 : 0) + rect.width * rect.height;
		if (score > bestScore) { best = el; bestScore = score; }
	}
	return best;
}

function findVisibleCover(): HTMLElement | null {
	if (typeof document.querySelectorAll !== "function") return null;
	let best: HTMLElement | null = null;
	let bestScore = -1;
	for (const el of Array.from(document.querySelectorAll<HTMLElement>("#amll-view .amll-cover-image, .amll-cover-image"))) {
		const rect = visibleRect(el);
		if (!rect) continue;
		const score = (el.closest("#amll-view") ? 1e9 : 0) + rect.width * rect.height;
		if (score > bestScore) { best = el; bestScore = score; }
	}
	return best;
}

/** Shared initial target for prewarm and fresh sessions. No layout falls back to a 768px target. */
function initialQualityChoice(
	levels: readonly HlsQualityLevel[] | null | undefined,
	explicitVideo?: HTMLVideoElement,
): HlsQualityChoice | null {
	if (!Array.isArray(levels) || !levels.length) return null;
	const dpr = currentDprValue();
	const explicit = layoutFromVideo(explicitVideo);
	if (explicit) return selectHlsQuality(levels, explicit.width, explicit.height, dpr);
	const existing = findVisibleVideo();
	if (existing) {
		const layout = layoutFromVideo(existing);
		if (layout) return selectHlsQuality(levels, layout.width, layout.height, dpr);
	}
	const cover = findVisibleCover();
	if (cover) {
		const rect = visibleRect(cover);
		if (rect) {
			const factor = blendExpected(cover) ? blendScale() : { width: 1, height: 1 };
			return selectHlsQuality(levels, rect.width * factor.width, rect.height * factor.height, dpr);
		}
	}
	return selectHlsQuality(levels, 768, 768, 1);
}

function forcePreferredLevel(instance: QualityHls, preferred: number): void {
	try {
		if (typeof instance.loadLevel === "number" && instance.loadLevel < preferred) {
			// Flush future low-tier fragments once, then re-enable ABR for weak-network fallback.
			instance.nextLevel = preferred;
			instance.loadLevel = -1;
			instance.nextLoadLevel = preferred;
		}
	} catch { /* Keep the raised cap if a host wrapper rejects the one-shot switch. */ }
}

function getVideoType(value: string | null | undefined): VideoType | undefined {
	const type = value?.split(";", 1)[0].trim().toLowerCase();
	return ALLOWED_TYPES.find((mime) => mime === type);
}

function isHlsUrl(url: string, source: ArtworkSource | null): boolean {
	return source?.mimeType === HLS_MIME || /\.m3u8(?:[?#]|$)/i.test(url);
}

async function fetchVideo(url: string, expected: VideoType | undefined, maxBytes: number, signal: AbortSignal): Promise<Blob | null> {
	const response = await fetch(url, {
		signal, credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
	});
	const mime = getVideoType(response.headers.get("content-type"));
	const length = Number(response.headers.get("content-length")) || 0;
	const reader = response.body?.getReader();
	if (!reader) return null;
	try {
		if (!response.ok || !mime || (expected && expected !== mime) || length > maxBytes) return null;
		const parts: BlobPart[] = [];
		let size = 0;
		while (!signal.aborted) {
			const {value, done} = await reader.read();
			if (done) return size ? new Blob(parts, {type: mime}) : null;
			size += value.byteLength;
			if (size > maxBytes) return null;
			parts.push(value);
		}
	} finally {
		// Cancellation also releases partially read responses on size/MIME rejection.
		void reader.cancel().catch(() => {});
		reader.releaseLock();
	}
	return null;
}


type PreparedArtwork = { state: PrewarmState; video: HTMLVideoElement; hls: EventHls };
type PrewarmState = {
	key: string;
	trackId: string;
	albumId: string | null;
	controller: AbortController;
	externalSignal: AbortSignal;
	onExternalAbort: () => void;
	transferred: boolean;
	destroyed: boolean;
	host?: HTMLDivElement;
	video?: HTMLVideoElement;
	hls?: EventHls;
	onVideoError?: () => void;
	promise: Promise<PreparedArtwork | null>;
};
let standby: PrewarmState | undefined;

// Borrow the existing decoder. null = static, undefined = waiting for a frame.
export function mixMotionFrame(id: string, cover: HTMLElement): HTMLVideoElement | null | undefined {
	const slot = standby;
	if (!slot || slot.destroyed || slot.transferred || slot.trackId !== id) return null;
	const v = slot.video;
	if (!v) return undefined;
	const fail = () => { if (standby === slot) destroyStandby(slot); };
	if (v.error || !v.muted) { fail(); return null; }
	if (v.dataset.mixAttempt !== id) {
		v.dataset.mixAttempt = id;
		void v.play().then(() => {
			if (standby !== slot) return;
			const ready = () => { if (standby === slot) v.dataset.mixFrame = id; };
			if (typeof v.requestVideoFrameCallback === "function") v.requestVideoFrameCallback(ready);
			else ready();
		}, fail);
	}
	if (v.dataset.mixFrame !== id || v.paused || v.readyState < 2 || !v.videoWidth) return undefined;
	if (Math.max(v.videoWidth, v.videoHeight) > MAX_SIDE || v.videoWidth * v.videoHeight > MAX_PIXELS ||
		!Number.isFinite(v.duration) || v.duration <= 0 || v.duration > MAX_SECONDS) {
		fail();
		return null;
	}
	if (v.parentElement !== cover) {
		v.className = "amll-mix-motion";
		v.dataset.mixAspect = v.videoHeight / v.videoWidth > 1.2 ? "tall" : "wide";
		v.style.cssText = "opacity:0";
		cover.appendChild(v);
		if (v.paused) void v.play().catch(fail);
	}
	return v;
}

export function retireMixMotion(cover: HTMLElement, keep: string) {
	const slot = standby;
	const v = slot?.video;
	if (!slot || !v || slot.trackId === keep || !v.dataset.mixAttempt) return;
	if (v.parentElement === cover || v.parentElement === slot.host) destroyStandby(slot);
}

function identityToken(value: unknown): string {
	return String(value ?? "").normalize("NFKC").toLowerCase().replace(/[\p{P}\p{Z}\p{S}]/gu, "");
}

function trustedCatalogId(value: unknown): string | null {
	const id = String(value ?? "").trim();
	return /^[1-9]\d{0,29}$/.test(id) ? id : null;
}

function prewarmKey(track: Readonly<ArtworkTrack>): string {
	return [track.trackId, identityToken(track.title), identityToken(track.artist), identityToken(track.albumTitle)].join("|");
}

function samePrewarmTarget(state: PrewarmState, track: Readonly<ArtworkTrack>): boolean {
	if (state.trackId !== String(track.trackId ?? "").trim()) return false;
	const albumId = trustedCatalogId(track.albumId);
	if (state.albumId && albumId) return state.albumId === albumId;
	return state.key === prewarmKey(track);
}

function destroyStandby(state: PrewarmState): void {
	if (state.destroyed || state.transferred) return;
	state.destroyed = true;
	if (standby === state) standby = undefined;
	state.externalSignal.removeEventListener("abort", state.onExternalAbort);
	try { state.controller.abort(); } catch { /* already aborted */ }
	if (state.video && state.onVideoError) state.video.removeEventListener("error", state.onVideoError);
	try { state.hls?.destroy(); } catch { /* detached decoder */ }
	if (state.video) {
		try { state.video.pause(); } catch { /* detached video */ }
		try { state.video.removeAttribute("src"); } catch { /* detached video */ }
		try { state.video.load(); } catch { /* detached video */ }
		try { state.video.remove(); } catch { /* detached video */ }
	}
	try { state.host?.remove(); } catch { /* detached host */ }
	state.host = undefined;
	state.video = undefined;
	state.hls = undefined;
}

async function createPrewarm(state: PrewarmState, track: Readonly<ArtworkTrack>): Promise<PreparedArtwork | null> {
	const source = await resolveAnimatedArtwork(track, state.controller.signal);
	if (state.destroyed || state.transferred || state.controller.signal.aborted) return null;
	if (!source || !isHlsUrl(source.url, source) || !Hls.isSupported() || !document.body) {
		destroyStandby(state);
		return null;
	}
	const host = document.createElement("div");
	host.setAttribute("data-ams-artwork-prewarm", "");
	host.style.cssText = "position:fixed;left:-10000px;top:-10000px;width:340px;height:340px;overflow:hidden;pointer-events:none;opacity:0;z-index:-1;contain:layout paint;";
	const video = document.createElement("video");
	video.className = "amll-animated-artwork";
	video.setAttribute("aria-hidden", "true");
	video.tabIndex = -1;
	video.defaultMuted = true;
	video.muted = true;
	video.loop = true;
	video.playsInline = true;
	video.disablePictureInPicture = true;
	video.preload = "auto";
	video.style.cssText = "position:absolute;inset:0;width:100%;height:100%;pointer-events:none;";
	host.appendChild(video);
	document.body.appendChild(host);
	state.host = host;
	state.video = video;
	const onVideoError = () => { if (!state.transferred) destroyStandby(state); };
	state.onVideoError = onVideoError;
	video.addEventListener("error", onVideoError);
	const instance = new Hls({
        ...secureLoader,
		enableWorker: false,
		lowLatencyMode: false,
		capLevelToPlayerSize: false,
	}) as EventHls;
	state.hls = instance;
	instance.on(Hls.Events.MANIFEST_PARSED, () => {
		if (state.destroyed || state.transferred) return;
		const choice = initialQualityChoice(instance.levels);
		if (choice) {
			instance.autoLevelCapping = choice.cap;
			instance.startLevel = choice.preferred;
		}
	});
	instance.on(Hls.Events.ERROR, (_event: unknown, data: { fatal?: boolean }) => {
		if (!state.transferred && data?.fatal) destroyStandby(state);
	});
	instance.loadSource(source.url);
	instance.attachMedia(video);
	return { state, video, hls: instance };
}

/** Prewarm at most one muted, offscreen, paused HLS video for the predicted next track. */
export function prepareNextArtwork(track: Readonly<ArtworkTrack>, signal: AbortSignal): void {
	if (!track || typeof track.trackId !== "string" || !track.trackId.trim()) {
		if (standby) destroyStandby(standby);
		return;
	}
	const key = prewarmKey(track);
	if (signal.aborted) {
		if (standby) destroyStandby(standby);
		return;
	}
	if (standby && !standby.destroyed && samePrewarmTarget(standby, track)) return;
	if (standby) destroyStandby(standby);
	const controller = new AbortController();
	const state: PrewarmState = {
		key,
		trackId: String(track.trackId).trim(),
		albumId: trustedCatalogId(track.albumId),
		controller,
		externalSignal: signal,
		onExternalAbort: () => {},
		transferred: false,
		destroyed: false,
		promise: Promise.resolve(null),
	};
	state.onExternalAbort = () => { if (!state.transferred) destroyStandby(state); };
	signal.addEventListener("abort", state.onExternalAbort, { once: true });
	standby = state;
	state.promise = createPrewarm(state, track).catch(() => { destroyStandby(state); return null; });
}

function waitForPrewarm(state: PrewarmState, signal: AbortSignal): Promise<PreparedArtwork | null> {
	if (signal.aborted) {
		destroyStandby(state);
		return Promise.resolve(null);
	}
	return new Promise((resolve) => {
		let done = false;
		const finish = (value: PreparedArtwork | null) => {
			if (done) return;
			done = true;
			signal.removeEventListener("abort", onAbort);
			resolve(value);
		};
		const onAbort = () => {
			destroyStandby(state);
			finish(null);
		};
		signal.addEventListener("abort", onAbort, { once: true });
		state.promise.then(finish, () => finish(null));
	});
}

async function takeOverPrewarm(
	track: Readonly<ArtworkTrack>,
	signal: AbortSignal,
): Promise<PreparedArtwork | null> {
	const state = standby;
	if (!state || state.destroyed) return null;
	if (!samePrewarmTarget(state, track)) {
		destroyStandby(state);
		return null;
	}
	const prepared = await waitForPrewarm(state, signal);
	if (!prepared || state.destroyed || state.transferred || signal.aborted) {
		if (!state.transferred) destroyStandby(state);
		return null;
	}
	state.transferred = true;
	if (standby === state) standby = undefined;
	state.externalSignal.removeEventListener("abort", state.onExternalAbort);
	if (state.video && state.onVideoError) state.video.removeEventListener("error", state.onVideoError);
	return prepared;
}

/** One generation owns at most one request and one silent decoder. No RAF/audio. */
export type ArtworkStopReason = "track-change";

// One cancellation handle spans the original load and all retry attempts.
// It stays owned by the same React effect, without changing pause/resume or prewarm.
const RETRY_DELAYS_MS = [900, 2500] as const;

export function startArtworkSession(
	cover: HTMLElement,
	track: Readonly<ArtworkTrack>,
	eligible: () => boolean,
): (reason?: ArtworkStopReason) => void {
	let closed = false;
	let retries = 0;
	let wake: number | undefined;
	let cancel: ((reason?: ArtworkStopReason) => void) | undefined;
	const current = () => !closed && cover.isConnected && eligible();
	function begin() {
		wake = undefined;
		if (current()) cancel = startArtworkAttempt(cover, track, current, scheduleRetry);
	}
	function scheduleRetry() {
		if (wake !== undefined || retries >= RETRY_DELAYS_MS.length || !current()) return;
		wake = window.setTimeout(begin, RETRY_DELAYS_MS[retries++]);
	}
	begin();
	return (reason) => {
		closed = true;
		window.clearTimeout(wake);
		cancel?.(reason);
	};
}

function startArtworkAttempt(
	cover: HTMLElement,
	track: Readonly<ArtworkTrack>,
	eligible: () => boolean,
	scheduleRetry: () => void,
): (reason?: ArtworkStopReason) => void {
	const abort = new AbortController();
	const signal = abort.signal;
	let video: HTMLVideoElement | undefined;
	let hls: QualityHls | undefined;
	let ownedUrl = "";
	let startup: number | undefined;
	let stall: number | undefined;
	let qualityTimer: number | undefined;
	let shrinkTimer: number | undefined;
	let qualityChoice: HlsQualityChoice | undefined;
	let resizeObserver: ResizeObserver | undefined;
	let disposeScene: ((fadeToStill?: boolean) => void) | undefined;
	let played = false;
	let sceneStarted = false;
	let prewarmHost: HTMLDivElement | undefined;

	function clearShrinkTimer() {
		if (shrinkTimer !== undefined) {
			window.clearTimeout(shrinkTimer);
			shrinkTimer = undefined;
		}
	}
	function clearQualityTimers() {
		if (qualityTimer !== undefined) {
			window.clearTimeout(qualityTimer);
			qualityTimer = undefined;
		}
		clearShrinkTimer();
	}
	function currentDpr(): number {
		return currentDprValue();
	}
	function measureChoice(instance: QualityHls): HlsQualityChoice | null {
		if (!video || !active() || document.hidden) return null;
		const rect = video.getBoundingClientRect();
		return selectHlsQuality(instance.levels, rect.width, rect.height, currentDpr());
	}
	function applyQuality(instance: QualityHls, initial: boolean) {
		if (!active() || document.hidden) return;
		const next = initial ? initialQualityChoice(instance.levels, video) : measureChoice(instance);
		if (!next) {
			if ((initial || qualityChoice === undefined)) {
				const safe = maxSafeHlsLevel(instance.levels);
				if (safe >= 0 && instance.autoLevelCapping !== safe) instance.autoLevelCapping = safe;
			}
			return;
		}
		if (initial || !qualityChoice) {
			clearShrinkTimer();
			instance.autoLevelCapping = next.cap;
			if (initial) instance.startLevel = next.preferred;
			qualityChoice = next;
			return;
		}
		const action = planQualityTransition(qualityChoice, next, next.requiredWidth, next.requiredHeight);
		if (action === "raise") {
			clearShrinkTimer();
			if (instance.autoLevelCapping !== next.cap) instance.autoLevelCapping = next.cap;
			forcePreferredLevel(instance, next.preferred);
			qualityChoice = next;
			return;
		}
		if (action === "keep") {
			clearShrinkTimer();
			return;
		}
		if (shrinkTimer !== undefined) return;
		shrinkTimer = window.setTimeout(() => {
			shrinkTimer = undefined;
			if (hls !== instance || !video || !active() || document.hidden || !qualityChoice) return;
			const fresh = measureChoice(instance);
			if (!fresh) return;
			if (planQualityTransition(qualityChoice, fresh, fresh.requiredWidth, fresh.requiredHeight) === "lower") {
				instance.autoLevelCapping = fresh.cap;
				qualityChoice = fresh;
			}
		}, SHRINK_HOLD_MS);
	}
	function scheduleQualityUpdate(instance: QualityHls, delay = QUALITY_DEBOUNCE_MS) {
		if (!active() || document.hidden || hls !== instance) return;
		if (qualityTimer !== undefined) window.clearTimeout(qualityTimer);
		qualityTimer = window.setTimeout(() => {
			qualityTimer = undefined;
			if (hls === instance) applyQuality(instance, false);
		}, delay);
	}
	function onWindowResize() {
		if (hls) scheduleQualityUpdate(hls);
	}
	function onVisibilityChange() {
		if (document.hidden) {
			clearQualityTimers();
			return;
		}
		if (hls) scheduleQualityUpdate(hls, 0);
	}

	const stop = (reason?: ArtworkStopReason) => {
		if (signal.aborted) return;
		abort.abort();
		window.clearTimeout(startup);
		window.clearTimeout(stall);
		clearQualityTimers();
		resizeObserver?.disconnect();
		resizeObserver = undefined;
		window.removeEventListener("resize", onWindowResize);
		document.removeEventListener("visibilitychange", onVisibilityChange);
		prewarmHost?.remove();
		prewarmHost = undefined;
		disposeScene?.(reason === "track-change");
		disposeScene = undefined;
		try { hls?.destroy(); } catch { /* detached decoder */ }
		hls = undefined;
		if (video) {
			video.removeEventListener("loadedmetadata", checkDimensions);
			video.removeEventListener("playing", onPlaying);
			video.removeEventListener("canplay", revealFrame);
			video.removeEventListener("waiting", onWaiting);
			video.removeEventListener("error", onError);
			video.pause();
			video.removeAttribute("src");
			video.load();
			video.remove();
			video = undefined;
		}
		if (ownedUrl) {
			URL.revokeObjectURL(ownedUrl);
			ownedUrl = "";
		}
	};
	const active = () => !signal.aborted && cover.isConnected && eligible();
	function transientFailure() {
		const retry = active();
		stop();
		if (retry) scheduleRetry();
	}
	function checkDimensions(): boolean {
		if (!video || !active()) return false;
		const { videoWidth: w, videoHeight: h, duration } = video;
		const valid = w > 0 && h > 0 && Math.max(w, h) <= MAX_SIDE && w * h <= MAX_PIXELS &&
			Number.isFinite(duration) && duration > 0 && duration <= MAX_SECONDS;
		if (!valid) stop();
		return valid;
	}
	function revealFrame() {
		if (!video || !active()) return stop();
		if (!played || video.paused || video.seeking ||
			video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
		if (!checkDimensions()) return;
		window.clearTimeout(startup);
		window.clearTimeout(stall);
		stall = undefined;
		try { disposeScene ??= startArtworkScene(cover, video); } catch { /* Keep the ordinary clipped cover. */ }
		if (disposeScene && !sceneStarted) {
			sceneStarted = true;
			// CSS scene expansion may use transform only, which does not fire ResizeObserver.
			if (hls) scheduleQualityUpdate(hls, SCENE_RECHECK_MS);
		}
		video.dataset.ready = "true";
	}
	function onPlaying() {
		played = true;
		// Chromium may queue a playing event before the next loop seek has data.
		// Keep the last valid painting, and let canplay or the watchdog settle it.
		revealFrame();
	}
	function onWaiting() {
		if (video?.dataset.ready !== "true" || stall !== undefined) return;
		stall = window.setTimeout(() => {
			stall = undefined;
			if (!video || !active()) return stop();
			if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
				if (hls) transientFailure();
				else stop();
			}
		}, STALL_TIMEOUT_MS);
	}
	function onError() {
		if (hls && video?.error?.code === 2) transientFailure(); // MEDIA_ERR_NETWORK
		else stop();
	}
	function configureSessionVideo(target: HTMLVideoElement, hlsMode: boolean) {
		target.className = "amll-animated-artwork";
		target.dataset.trackId = String(track.trackId);
		target.setAttribute("aria-hidden", "true");
		target.tabIndex = -1;
		target.defaultMuted = true;
		target.muted = true;
		target.loop = true;
		target.playsInline = true;
		target.disablePictureInPicture = true;
		target.preload = hlsMode ? "auto" : "none";
		target.addEventListener("loadedmetadata", checkDimensions);
		target.addEventListener("playing", onPlaying);
		target.addEventListener("canplay", revealFrame);
		target.addEventListener("waiting", onWaiting);
		target.addEventListener("error", onError);
	}
	function wireHls(instance: EventHls, alreadyStarted: boolean) {
		hls = instance;
		let started = false;
		const begin = (fromPrewarm: boolean) => {
			if (started || !active() || !video || hls !== instance) return;
			started = true;
			if (fromPrewarm) {
				const next = initialQualityChoice(instance.levels, video);
				if (next) {
					instance.autoLevelCapping = next.cap;
					qualityChoice = next;
					forcePreferredLevel(instance, next.preferred);
				} else {
					const safe = maxSafeHlsLevel(instance.levels);
					if (safe >= 0) instance.autoLevelCapping = safe;
				}
			} else {
				applyQuality(instance, true);
			}
			scheduleQualityUpdate(instance, 250);
			void video!.play().catch(onError);
		};
		instance.on(Hls.Events.MANIFEST_PARSED, () => begin(false));
		instance.on(Hls.Events.LEVELS_UPDATED, () => {
			if (!active() || hls !== instance) return;
			qualityChoice = undefined;
			clearShrinkTimer();
			applyQuality(instance, false);
		});
		instance.on(Hls.Events.ERROR, (_event: unknown, data: {
			fatal?: boolean; type?: string; response?: { code?: number };
		}) => {
			if (!data?.fatal) return;
			const status = data.response?.code ?? 0;
			if (data.type === "networkError" && (status === 0 || status === 408 ||
				(status >= 500 && status < 600))) transientFailure();
			else stop();
		});
		window.addEventListener("resize", onWindowResize);
		document.addEventListener("visibilitychange", onVisibilityChange);
		if (typeof ResizeObserver === "function" && video) {
			resizeObserver = new ResizeObserver(() => scheduleQualityUpdate(instance));
			resizeObserver.observe(video);
		}
		if (alreadyStarted) begin(true);
	}
	if (!active()) return stop;
	startup = window.setTimeout(() => hls ? transientFailure() : stop(), START_TIMEOUT_MS);
	void (async () => {
		let source: ArtworkSource | null = null;
		
		const prepared = await takeOverPrewarm(track, signal);
		if (prepared) {
			video = prepared.video;
			hls = prepared.hls;
			prewarmHost = prepared.state.host;
			if (!active()) return stop();
			const wasVisible = video.parentElement === cover && !!video.dataset.mixFrame;
			video.removeAttribute("style");
			configureSessionVideo(video, true);
			if (video.parentElement !== cover) cover.appendChild(video);
			if (wasVisible && !video.paused) onPlaying();
			prewarmHost?.remove();
			prewarmHost = undefined;
			wireHls(prepared.hls, Array.isArray(prepared.hls.levels) && prepared.hls.levels.length > 0);
			return;
		}
		if (!active()) return stop();
		let transientMiss = false;
		source = await resolveAnimatedArtwork(track, signal, () => { transientMiss = true; });
		if (!active()) return stop();
		const url = source?.url;
		if (!url) return transientMiss ? transientFailure() : stop();
		const hlsMode = isHlsUrl(url, source);
		// All public sources have an explicit, validated MIME type.
		const expected = !hlsMode && source ? getVideoType(source.mimeType) : undefined;
		if (!hlsMode && source && !expected) return stop();
		video = document.createElement("video");
		if (!hlsMode && expected && !video.canPlayType(expected)) return stop();
		if (hlsMode && !Hls.isSupported()) return stop();
		configureSessionVideo(video, hlsMode);
		cover.appendChild(video);
		if (hlsMode) {
			const instance = new Hls({
        ...secureLoader,
				enableWorker: false,
				lowLatencyMode: false,
				capLevelToPlayerSize: false,
			}) as EventHls;
			wireHls(instance, false);
			instance.loadSource(url);
			instance.attachMedia(video);
			return;
		}
		const blob = await fetchVideo(url, expected, MAX_PROVIDER_BYTES, signal);
		if (!blob || !active() || !video || !video.canPlayType(blob.type)) return stop();
		ownedUrl = URL.createObjectURL(blob);
		video.src = ownedUrl;
		// All sources are silent here even if owner-selected media includes audio.
		await video.play();
		if (!active()) stop();
	})().catch(onError);
	return stop;
}

