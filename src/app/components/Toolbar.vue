<script setup lang="ts">
// 顶栏 LCD（REFERENCE §1.2）：52px；左=播放控制，中=LCD（封面/歌名/歌手/星标/底缘进度），右=音量+歌词/评论/队列
import { computed, defineComponent, h, onMounted, onUnmounted, reactive, ref, watch, withModifiers } from "vue";
import { useRouter } from "vue-router";
import Icon from "./Icon.vue";
import Glass from "./Glass.vue";
import { ncmApi } from "../../ncm/api";
import { getNCMState, getNCMStore, useNCMStore, playback } from "../../ncm/store";
import { observeCapturedAudioQuality, readCapturedAudioBitrate } from "../../ncm/audio-source";
import { ncmControls } from "../../ncm/controls";
import { getPlayModeSnapshot, isUserPlaybackSeeking, wasManualStepFrom } from "../../ncm/play-mode-bridge";
import { shellUi, toggleAMLlyricPage, openAMLlyricPage, isAMLLyricOpen, winDrag, winControl, winGetPosition, toggleSidebar } from "../ui";

const ncm = useNCMStore();
const router = useRouter();
const lyricOpen = ref(false);

// 全局返回上一级（Apple Music 工具栏左侧的返回箭头）。
function goBack() {
	router.back();
}

// 窗口拖动（BUGS A6）：顶栏空白处按下 → 交给原生 winhelper.dragWindow。
// 按钮/输入/进度条/音量条/LCD 上不接管，否则点击会被拖动吃掉。
const DRAG_EXCLUDE = "button, input, .ams-lcd, .ams-lcd-progress, .ams-vol, .ams-winchrome";
function onToolbarDown(e: PointerEvent) {
	if (e.button !== 0) return;
	const t = e.target as HTMLElement | null;
	if (t?.closest(DRAG_EXCLUDE)) return;
	winDrag();
}

// 双击顶栏空白处 → 最大化 / 还原（Windows 惯例，Apple Music 也是双击标题栏缩放）
async function onToolbarDblClick(e: MouseEvent) {
	const t = e.target as HTMLElement | null;
	if (t?.closest(DRAG_EXCLUDE)) return;
	const p = await winGetPosition();
	const aw = window.screen?.availWidth ?? 0;
	const ah = window.screen?.availHeight ?? 0;
	const isMax = !!p && aw > 0 && ah > 0 && p.width >= aw - 4 && p.height >= ah - 4;
	winControl(isMax ? "restore" : "maximize");
}
let lyricObs: number | undefined;

// Use the exact current host artwork address, also used on the lyrics page.
// A different resize query would defeat the native browser image cache.
const lcdCover = computed(() => ncm.toolbarArtwork.url);
const lcdCoverTrack = () => ncm.toolbarArtwork.id;
const lcdCoverPending = () => ncm.toolbarArtwork.pending;
const LCD_COLD_COVER_WAIT_MS = 300;
// This is only the old, low-cost toolbar rendition. Never rewrite an unknown
// origin, signed link, or URL already carrying a query.
const lcdResizableCover = /^https?:\/\/p\d+\.music\.126\.net\/[^?#\s]+$/;

// Do not spend the dissolve waiting for a network image. Decode before
// committing; stale decoders cannot paint or restart an interrupted transition.
const lcdFrontCover = ref(lcdCover.value);
const prevLcdCover = ref("");
const lcdCoverMs = ref(0);
let lcdFadeTimer: number | undefined;

interface LcdMixState {
	isAutomix?: boolean;
	phase?: "idle" | "out" | "handover" | "in";
	trackId?: string;
	paused?: boolean;
	advance?: { fromId: string; toId: string; until: number; status?: "planned" | "dispatched" | "confirmed" | "cancelled" };
}

function readLcdMixState(): LcdMixState {
	return (window as Window & { __AMS_MIX_STATE__?: LcdMixState }).__AMS_MIX_STATE__ ?? {};
}

const lcdMeta = ref<HTMLDivElement | null>(null);
const lcdMix = ref(readLcdMixState());
const lcdMotion = new Map<Element, { animation: Animation; cue: string }>();
const lcdMotionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
let lcdMotionObserver: MutationObserver | undefined;
let lcdAdvanceUntil = 0;
const lcdTrack = () => String(ncm.track?.id ?? "");
type LcdChange = "manual" | "native" | "auto";
function lcdChange(previous: string, id: string): LcdChange {
	const state = readLcdMixState();
	const a = state.advance;
	if (wasManualStepFrom(previous)) return "manual";
	if (state.isAutomix && !state.paused && (state.trackId === previous || state.trackId === id) &&
		a?.fromId === previous && a.toId === id && a.until > Date.now() && Number.isFinite(a.until) &&
		a.until !== lcdAdvanceUntil) return "auto";
	return "native";
}

let pendingCover: { id: string; kind: LcdChange; until: number } | undefined;
watch([lcdCoverTrack, lcdCover, lcdCoverPending], ([id, url, waiting], [previousId], onCleanup) => {
	if (id !== previousId) {
		pendingCover = id && previousId && id !== "0" && previousId !== "0" && lcdMotionAllowed()
			? { id, kind: lcdChange(previousId, id), until: Date.now() + 5000 } : undefined;
	}
	if (waiting) return; // Retain the old image only during bounded metadata convergence.
	if (!url || !id) {
		window.clearTimeout(lcdFadeTimer);
		lcdFrontCover.value = prevLcdCover.value = "";
		lcdCoverMs.value = 0;
		return;
	}
	if (lcdFrontCover.value === url) return;
	let stale = false;
	let finished = false;
	let fullFailed = false;
	let smallFailed = false;
	let smallStarted = false;
	let fallbackTimer: number | undefined;
	const images: HTMLImageElement[] = [];
	const current = () => !stale && !finished && id === lcdCoverTrack() && url === lcdCover.value;
	const clearWaiters = (cancel: boolean) => {
		window.clearTimeout(fallbackTimer);
		for (const image of images) {
			image.onload = image.onerror = null;
			if (cancel && !image.complete) image.removeAttribute("src");
		}
	};
	onCleanup(() => { stale = true; clearWaiters(true); });
	const finish = (urlToPaint: string) => {
		if (!current()) return;
		finished = true;
		clearWaiters(false);
		const cue = pendingCover;
		const animate = !!urlToPaint && lcdMotionAllowed() && lcdFrontCover.value && cue?.id === id && Date.now() < cue.until;
		const ms = animate ? (cue.kind === "auto" ? 1180 : cue.kind === "native" ? 900 : 260) : 0;
		pendingCover = undefined;
		window.clearTimeout(lcdFadeTimer);
		prevLcdCover.value = ms ? lcdFrontCover.value : "";
		lcdCoverMs.value = ms;
		lcdFrontCover.value = urlToPaint;
		if (ms) lcdFadeTimer = window.setTimeout(() => {
			// A covered toolbar is display:none. Its CSS animation would otherwise
			// start again on the next reveal, long after this song was committed.
			prevLcdCover.value = "";
			lcdCoverMs.value = 0;
		}, ms + 40);
	};
	function request(candidate: string, fail: () => void) {
		const image = new Image();
		images.push(image);
		if (typeof image.decode === "function") {
			image.src = candidate;
			if (image.complete && image.naturalWidth > 0) finish(candidate);
			else void image.decode().then(
				() => image.naturalWidth > 0 ? finish(candidate) : fail(),
				() => image.complete && image.naturalWidth > 0 ? finish(candidate) : fail(),
			);
		} else {
			image.onload = () => image.naturalWidth > 0 ? finish(candidate) : fail();
			image.onerror = fail;
			image.src = candidate;
		}
	}
	function startSmallCover() {
		if (!current() || smallStarted) return;
		// No extra image request while only the lyrics page is visible.
		if (document.hidden || document.body.classList.contains("amll-lyric-page-open") || !lcdResizableCover.test(url)) {
			if (fullFailed) finish("");
			return;
		}
		smallStarted = true;
		request(ncmApi.cover(url, 64), () => { smallFailed = true; if (fullFailed) finish(""); });
	}
	fallbackTimer = window.setTimeout(startSmallCover, LCD_COLD_COVER_WAIT_MS);
	request(url, () => {
		fullFailed = true;
		startSmallCover();
		if (smallFailed) finish("");
	});
});

function lcdMotionAllowed() {
	return !document.hidden && !lcdMotionQuery.matches &&
		document.getElementById("amshell-root")?.dataset.motion !== "reduced";
}

function cancelLcdMotion(autoOnly = false) {
	cancelProgressDissolve();
	for (const [element, { animation, cue }] of lcdMotion) {
		if (autoOnly && !cue.startsWith("auto-")) continue;
		lcdMotion.delete(element);
		element.removeAttribute("data-track-motion");
		animation.cancel();
	}
}

// Similar to the mute crossfade's soft, quick hand feel. Animate only the
// transport glyph: no new circle, no extra transport event, no delayed state.
const TRANSPORT_HAZE_CONTROL = "button.ams-ctl:is(.play,.step-prev,.step-next,.mode)";
const transportHazeAnimations = new Map<Element, Animation>();
const transportHazeFrames = new Map<HTMLButtonElement, number>();

function cancelTransportHaze() {
	for (const frame of transportHazeFrames.values()) cancelAnimationFrame(frame);
	transportHazeFrames.clear();
	for (const animation of transportHazeAnimations.values()) animation.cancel();
	transportHazeAnimations.clear();
}

function softenTransportGlyph(event: MouseEvent) {
	if (event.button !== 0 || !lcdMotionAllowed() || !(event.target instanceof Element)) return;
	const el = event.target.closest<HTMLButtonElement>(TRANSPORT_HAZE_CONTROL);
	if (!el || el.disabled) return;
	const scheduled = transportHazeFrames.get(el);
	if (scheduled !== undefined) cancelAnimationFrame(scheduled);
	transportHazeFrames.set(el, requestAnimationFrame(() => {
		transportHazeFrames.delete(el);
		if (!el.isConnected || !lcdMotionAllowed()) return;
		// Wait for the clicked control to paint its confirmed/optimistic icon.
		// Repeat uses the enclosed slot; any softness remains inside its button.
		const glyphs = el.classList.contains("repeat")
			? el.querySelectorAll(".ams-repeat-slot")
			: el.querySelectorAll(".am-sf-icon");
		for (const glyph of glyphs) {
			if (typeof glyph.animate !== "function") continue;
			const filter = getComputedStyle(glyph).filter;
			const found = filter.match(/^blur\(([\d.]+)px\)$/);
			if (filter !== "none" && !found) continue;
			const from = Math.min(.9, Number(found?.[1] ?? 0));
			transportHazeAnimations.get(glyph)?.cancel();
			const animation = glyph.animate(
				[{ filter: "blur(" + from + "px)" }, { offset: .22, filter: "blur(.9px)" }, { filter: "blur(0px)" }],
				{ duration: 185, easing: "cubic-bezier(.25,.56,.31,1)" },
			);
			animation.id = "ams-transport-glyph-soft-focus";
			transportHazeAnimations.set(glyph, animation);
			animation.onfinish = () => {
				if (transportHazeAnimations.get(glyph) === animation) transportHazeAnimations.delete(glyph);
			};
		}
	}));
}

function syncLcdMotionPreference() {
	if (!lcdMotionAllowed()) {
		cancelTransportHaze();
		cancelLcdMotion();
		pendingCover = undefined;
		lcdCoverMs.value = 0;
		prevLcdCover.value = "";
	}
}

function onLcdMixState(event: Event) {
	lcdMix.value = (event as CustomEvent<LcdMixState>).detail ?? readLcdMixState();
}

function playLcdMotion(
	target: Element | null | undefined,
	cue: string,
	frames: Keyframe[],
	duration: number,
	easing = "cubic-bezier(0.35, 0, 0.22, 1)",
) {
	if (!target || typeof target.animate !== "function") return;
	lcdMotion.get(target)?.animation.cancel();
	const animation = target.animate(frames, { duration, easing });
	animation.id = `ams-lcd-track-${cue}`;
	target.setAttribute("data-track-motion", cue);
	lcdMotion.set(target, { animation, cue });
	animation.onfinish = () => {
		if (lcdMotion.get(target)?.animation !== animation) return;
		lcdMotion.delete(target);
		target.removeAttribute("data-track-motion");
	};
}

watch([lcdTrack, lcdMix], ([id, mix], [previousId]) => {
	const changed = id !== previousId;
	if (changed) {
		cancelLcdMotion();
	}
	if (!id || id === "0" || !previousId || previousId === "0" || !lcdMotionAllowed()) return;
	if (mix.paused) cancelLcdMotion(true);
	if (changed) {
		const kind = lcdChange(previousId, id);
		if (kind === "auto") {
			const a = readLcdMixState().advance!;
			lcdAdvanceUntil = a.until;
			if (a.status === "dispatched" || a.status === "confirmed") dissolveProgress(previousId, id);
		}
		if (kind === "manual") {
			playLcdMotion(lcdMeta.value, "manual", [
				{ opacity: 0.58, filter: "blur(4.5px)", transform: "translateX(5px)" },
				{ opacity: 1, filter: "blur(0px)", transform: "translateX(0)" },
			], 260, "cubic-bezier(0.18, 0.72, 0.26, 1)");
		} else {
			playLcdMotion(lcdMeta.value, kind + "-handover", [
				{ opacity: .65, filter: "blur(1.7px)" },
				{ offset: .44, opacity: .93, filter: "blur(.35px)" },
				{ opacity: 1, filter: "blur(0px)" },
			], kind === "auto" ? 760 : 620);
		}
		return;
	}
}, { flush: "post" });

// Mode feedback stays optimistic, but waits for the host's real store edge.
const pendingMode = ref("");
const confirmedMode = ref("");
let pendingModeTimer = 0;
const playMode = reactive({ available: true, pending: false });
function clearPendingMode(mode = "") {
	if (mode && pendingMode.value !== mode) return;
	pendingMode.value = "";
	playMode.pending = false;
	window.clearTimeout(pendingModeTimer);
	pendingModeTimer = 0;
}
function syncPlayMode() {
	const snap = getPlayModeSnapshot();
	playMode.available = snap.available;
	if (snap.backendMode) confirmedMode.value = snap.backendMode;
	if (pendingMode.value && snap.backendMode === pendingMode.value) {
		confirmedMode.value = pendingMode.value;
		clearPendingMode(pendingMode.value);
	}
}
function optimisticMode(m: string) {
	pendingMode.value = m;
	playMode.pending = true;
	window.clearTimeout(pendingModeTimer);
	pendingModeTimer = window.setTimeout(() => {
		if (pendingMode.value === m) clearPendingMode(m);
	}, 900);
}
function onPlayModeEvent() { syncPlayMode(); }
syncPlayMode();
watch(() => ncm.playingMode, (mode) => {
	if (!mode) return;
	if (!pendingMode.value) confirmedMode.value = mode;
	else if (mode === pendingMode.value) {
		confirmedMode.value = mode;
		clearPendingMode(mode);
	}
});
const playingMode = computed(() => pendingMode.value || confirmedMode.value || ncm.playingMode || "playOrder");
// Only the current native Load can label the playing source. Metadata/quality
// preferences or a preloaded URL are not evidence of the actual audio tier.
const quality = ref({ owner: "", label: "" });
let removeQualityListener: (() => void) | undefined;
let removeQualityIdentityListener: (() => void) | undefined;
function readQualityIdentity() {
	const p = getNCMState()?.playing;
	const trackId = String(p?.curPlaying?.resourceId ?? p?.curPlaying?.track?.id ?? p?.resourceTrackId ?? "");
	const playId = String((p as { playId?: unknown } | undefined)?.playId ?? "");
	return { trackId, playId };
}
function syncLcdQuality() {
	const { trackId, playId } = readQualityIdentity();
	const isCurrent = Boolean(trackId && playId && trackId === ncm.track?.id);
	const owner = isCurrent ? JSON.stringify([trackId, playId]) : "";
	const br = isCurrent ? readCapturedAudioBitrate(trackId, playId) : undefined;
	// Ignore unrelated/out-of-order loads. A changed session goes blank until
	// its own receipt; a captured but unknown bitrate clears that session.
	if (owner && owner === quality.value.owner && br === undefined) return;
	const n = typeof br === "number" && Number.isFinite(br) ? br : 0;
	const label = n >= 900 ? "无损" : n >= 320 ? "极高" : n >= 192 ? "较高" : n >= 128 ? "标准" : "";
	if (owner !== quality.value.owner || label !== quality.value.label) {
		quality.value = { owner, label };
	}
}
watch(() => ncm.track?.id, syncLcdQuality, { immediate: true });
onMounted(() => {
	removeQualityListener = observeCapturedAudioQuality(syncLcdQuality);
	let previous = readQualityIdentity();
	removeQualityIdentityListener = getNCMStore()?.subscribe(() => {
		const next = readQualityIdentity();
		if (next.trackId === previous.trackId && next.playId === previous.playId) return;
		previous = next;
		syncLcdQuality();
	});
	syncLcdQuality();
});

// 播放模式双控件（Apple Music Mac 行为，REFERENCE §12）：shuffle 两态与 repeat 三态
// 相互独立；后端是单枚举 playingMode，相互覆盖时以实际 store 状态为准（显示绝不说谎）。
// 映射：shuffleOn ⇔ playRandom；repeat：playCycle=列表循环 / playOneCycle=单曲 / 其余=关。
const shuffleOn = computed(() => playingMode.value === "playRandom");

type RepeatState = "off" | "all" | "one";
const repeatState = computed<RepeatState>(() => {
	if (playingMode.value === "playCycle") return "all";
	if (playingMode.value === "playOneCycle") return "one";
	return "off";
});
const repeatLabel = computed(() =>
	repeatState.value === "one" ? "单曲循环" : repeatState.value === "all" ? "列表循环" : "重复播放：关",
);
const liked = computed(() => {
	const id = ncm.track?.id;
	return id ? Boolean((ncm.liked as any)[id]) : false;
});

// 进度（0-1）；durationMs 来自 track，position 来自本地累计轮询
const seekPreview = ref<number | null>(null);
const seekDragging = ref(false);
let cancelSeekDrag: (() => void) | null = null;
let seekPreviewTimer: number | undefined;
const progress = computed(() => {
	if (seekPreview.value !== null) return seekPreview.value;
	const dur = ncm.track?.durationMs ?? 0;
	if (!dur) return 0;
	return Math.min(1, playback.position / dur);
});

function fmt(ms: number): string {
	const s = Math.floor(ms / 1000);
	const m = Math.floor(s / 60);
	return `${m}:${String(s % 60).padStart(2, "0")}`;
}

// 点击 seek 后的过渡：正常播放时进度是每 ~250ms 一跳，用 linear 才匀速；
// 但点一下进度条时"跳到目标位置"这个动作应该是非线性（先快后慢的减速），
// 匀速滑过去像机械动画。这里给 seek 单独一个短窗口，走 Apple 的减速曲线。
const seekFx = ref(false);
let seekFxTimer: number | undefined;

// 进度条：点按跳转 + 按住拖动 scrub（Apple Music 支持在进度条上拖动定位）。
// 拖动期间走 seekFx 短过渡，松手后 240ms 恢复常规 4Hz 步进（避免拖动时滑块追不上指针）。
// Keep the 4 Hz progress/time changes inside two DOM-preserving leaves.
// Otherwise every progress tick reevaluates the whole toolbar's Glass slot.
const realProgressFill = ref<HTMLDivElement|null>(null);
const oldProgressFill = ref<HTMLDivElement|null>(null);
let progressEdge: { from:string; to:string; ratio:number } | undefined;
let progressAnimations: [Animation,Animation] | undefined;
function cancelProgressDissolve() {
 const pair=progressAnimations;
 if (!pair) return;
 progressAnimations=undefined;
 window.removeEventListener("ams:mix-fact", guardProgressDissolve);
 for (const a of pair) a.cancel();
}
function guardProgressDissolve(event: Event) {
 const fact=(event as CustomEvent<{event?:string; native?:{paused?:boolean;seeking?:boolean}}>).detail;
 if (fact?.event==="cancel" || fact?.event==="dispose" || fact?.native?.paused || fact?.native?.seeking) cancelProgressDissolve();
}
function dissolveProgress(from:string,to:string) {
 const edge=progressEdge, real=realProgressFill.value, old=oldProgressFill.value;
 if (!edge || edge.from!==from || edge.to!==to || !real?.animate || !old?.animate ||
   !lcdMotionAllowed() || seekDragging.value || seekPreview.value!==null || isUserPlaybackSeeking()) return;
 const ratio=Math.min(1,Math.max(0,edge.ratio));
 if (!Number.isFinite(ratio) || ratio<=0) return;
 cancelProgressDissolve();
 old.style.transform="scaleX("+ratio+")";
 const timing={duration:560,easing:"cubic-bezier(.34,.61,.37,1)"};
 const fadeOut=old.animate([{opacity:1},{opacity:0}],timing);
 const fadeIn=real.animate([{opacity:0},{opacity:1}],timing);
 const pair:[Animation,Animation]=[fadeOut,fadeIn];
 progressAnimations=pair;
 window.addEventListener("ams:mix-fact",guardProgressDissolve);
 fadeIn.onfinish=()=> { if(progressAnimations===pair) cancelProgressDissolve(); };
}
const ProgressFill = defineComponent(() => {
 // The high-frequency signal stays inside this child; only a track edge latches an old value.
 watch([lcdTrack,progress], ([to], [from,ratio]) => {
  if (from!==to) progressEdge = { from,to,ratio };
 },{flush:"sync"});
 return () => h("div", {
  ref:realProgressFill,
  class: ["ams-lcd-progress-fill", { seeking: seekFx.value && !seekDragging.value }],
  style: { transform: `scaleX(${progress.value})` },
 });
});

function onSeekDown(e: MouseEvent) {
	if (e.button !== 0) return;
	cancelProgressDissolve();
	cancelSeekDrag?.();
	const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
	const duration = ncm.track?.durationMs ?? 0;
	if (rect.width <= 0 || duration <= 0) return;
	window.clearTimeout(seekPreviewTimer);
	let ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
	let raf = 0;
	seekPreview.value = ratio;
	seekFx.value = true;
	const move = (event: MouseEvent) => {
		seekDragging.value = true;
		ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
		if (!raf) raf = requestAnimationFrame(() => { raf = 0; seekPreview.value = ratio; });
	};
	const detach = () => {
		if (raf) cancelAnimationFrame(raf);
		window.removeEventListener("mousemove", move);
		window.removeEventListener("mouseup", up);
		window.removeEventListener("blur", cancel);
		seekDragging.value = false;
		cancelSeekDrag = null;
	};
	const cancel = () => { detach(); seekPreview.value = null; seekFx.value = false; };
	const up = () => {
		detach();
		seekPreview.value = ratio;
		ncmControls.seek(ratio * duration / 1000); // One native seek per gesture; movement is preview only.
		window.clearTimeout(seekFxTimer);
		seekFxTimer = window.setTimeout(() => (seekFx.value = false), 240);
		seekPreviewTimer = window.setTimeout(() => (seekPreview.value = null), 1400);
	};
	cancelSeekDrag = cancel;
	window.addEventListener("mousemove", move);
	window.addEventListener("mouseup", up);
	window.addEventListener("blur", cancel);
	e.preventDefault();
}
watch(() => playback.position, (position) => {
	if (!seekDragging.value && seekPreview.value !== null && Math.abs(position - seekPreview.value * (ncm.track?.durationMs ?? 0)) < 500) {
		seekPreview.value = null;
		window.clearTimeout(seekPreviewTimer);
	}
});
watch(() => ncm.track?.id, () => {
	cancelSeekDrag?.();
	seekPreview.value = null;
	window.clearTimeout(seekPreviewTimer);
});

function toggleShuffle() {
	const next = shuffleOn.value ? "playOrder" : "playRandom";
	optimisticMode(next);
	ncmControls.setPlayingMode(next);
}

function cycleRepeat() {
	if (playMode.pending) return;
	// off → 列表循环 → 单曲循环 → off（playOrder）
	const nextMode =
		repeatState.value === "off"
			? "playCycle"
			: repeatState.value === "all"
				? "playOneCycle"
				: "playOrder";
	optimisticMode(nextMode);
	if (!ncmControls.setPlayingMode(nextMode as any)) clearPendingMode(nextMode);
}

// 音量：dispatch playing/setVolume 实测生效（CDP 0.16→0.70 并持久化）。
// UI 先本地反映（拖动零延迟），store 轮询随后会覆盖成真实值。
// 音量：自绘条（不用 input[type=range]，因为要 transform 过渡做非线性动画）
const volDragging = ref(false);

function applyVolume(v: number) {
	const nv = Math.max(0, Math.min(1, v));
	playback.volume = nv;
	// 顶栏拖动同样要登记用户覆盖，阻止 250ms store 轮询把 playingVolume 的旧值写回来。
	(window as unknown as { __AMS_USER_VOLUME__?: { v: number; until: number } }).__AMS_USER_VOLUME__ = {
		v: nv,
		until: Date.now() + 60_000,
	};
	ncmControls.setVolume(nv);
}

function onVolDown(e: MouseEvent) {
	const el = e.currentTarget as HTMLElement;
	const rect = el.getBoundingClientRect();
	const apply = (clientX: number) => {
		const r = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
		applyVolume(r);
	};
	// 【非线性动画】之前一按下就置 volDragging=true，.dragging 会把过渡关成 none，
	// 所以点一下就硬跳（而进度条点击是 620ms 滑过去的，两者手感不一致）。
	// 现在：按下时先不进 dragging，填充走 620ms 减速曲线滑过去；
	// 真正开始移动后才关掉过渡，跟手拖动。
	apply(e.clientX);
	const move = (ev: MouseEvent) => {
		volDragging.value = true;
		apply(ev.clientX);
	};
	const up = () => {
		volDragging.value = false;
		window.removeEventListener("mousemove", move);
		window.removeEventListener("mouseup", up);
	};
	window.addEventListener("mousemove", move);
	window.addEventListener("mouseup", up);
	e.preventDefault();
}

// 滚轮调节：一格 ±4%
function onVolWheel(e: WheelEvent) {
	const step = e.deltaY > 0 ? -0.04 : 0.04;
	const current = effectiveVolume();
	if (e.deltaY !== 0) applyVolume((Number.isFinite(current) && current >= 0 ? current : 0) + step);
	e.preventDefault();
}

/** 过渡期间显示引擎锁存的用户音量，避免跟随内部淡出值上下跳 */
function effectiveVolume(): number {
	// The mirror now stores user intent separately from temporary native mix gain.
	return playback.volume;
}

/** 音量滑块显示值：未知时按 70% 占位，避免 NaN 把滑块打到 0 */
const volumePct = computed(() => {
	const v = effectiveVolume();
	if (!Number.isFinite(v) || v < 0) return 70;
	return Math.round(Math.min(1, v) * 100);
});

// 静音切换（Apple Music：点喇叭图标静音/恢复，图标随状态变 speaker.slash，记忆上次音量）
const muted = computed(() => volumePct.value === 0);
const lastVolume = ref(0.7);
function toggleMute() {
	const cur = effectiveVolume();
	if (cur > 0.001) {
		lastVolume.value = cur;
		applyVolume(0);
	} else {
		applyVolume(lastVolume.value > 0.001 ? lastVolume.value : 0.7);
	}
}

// 时间显示：点时间在「已播放 / 剩余」间切换（Apple Music 迷你播放器支持点时间切换）
const showRemain = ref(false);
function toggleTime() {
	showRemain.value = !showRemain.value;
}
function fmtSigned(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000));
	return `-${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

const stopTimeClick = withModifiers(toggleTime, ["stop"]);
const TimeReadout = defineComponent(() => () => h("button", {
	class: "ams-time",
	title: showRemain.value ? "显示已播放时间" : "显示剩余时间",
	onClick: stopTimeClick,
}, showRemain.value ? fmtSigned((ncm.track?.durationMs ?? 0) - playback.position) : fmt(playback.position)));

function toggleLyric() {
	toggleAMLlyricPage();
	lyricOpen.value = isAMLLyricOpen();
}

/** 点击顶部 LCD（歌曲卡片）→ 打开歌词页（Apple Music 迷你播放条点一下就进 Now Playing）。
 *  只开不关：再次点击卡片不应该把歌词页收掉。 */
function openLyricPage() {
	openAMLlyricPage();
	// 幕布过渡是异步的（盖→换→揭），类名晚 ~170ms 才加上，
	// 这里先乐观置位，让工具栏的「歌词」按钮立刻亮起，不然要等 1s 轮询才同步。
	lyricOpen.value = true;
}

onMounted(() => {
	window.addEventListener("ams:play-mode", onPlayModeEvent);
	syncPlayMode();
	window.addEventListener("ams:mix-state", onLcdMixState);
	lcdMix.value = readLcdMixState();
	document.addEventListener("visibilitychange", syncLcdMotionPreference);
	lcdMotionQuery.addEventListener("change", syncLcdMotionPreference);
	const shellRoot = document.getElementById("amshell-root");
	if (shellRoot) {
		lcdMotionObserver = new MutationObserver(syncLcdMotionPreference);
		lcdMotionObserver.observe(shellRoot, { attributes: true, attributeFilter: ["data-motion"] });
	}
	lyricOpen.value = isAMLLyricOpen();
	lyricObs = window.setInterval(() => {
		lyricOpen.value = isAMLLyricOpen();
	}, 1000);
});
onUnmounted(() => {
	cancelTransportHaze();
	window.removeEventListener("ams:play-mode", onPlayModeEvent);
	window.clearTimeout(pendingModeTimer);
	window.removeEventListener("ams:mix-state", onLcdMixState);
	document.removeEventListener("visibilitychange", syncLcdMotionPreference);
	lcdMotionQuery.removeEventListener("change", syncLcdMotionPreference);
	lcdMotionObserver?.disconnect();
	cancelLcdMotion();
	window.clearTimeout(lcdFadeTimer);
	cancelSeekDrag?.();
	window.clearTimeout(seekPreviewTimer);
	window.clearTimeout(seekFxTimer);
	clearInterval(lyricObs);
	removeQualityListener?.();
	removeQualityIdentityListener?.();
});
</script>

<template>
	<!-- 预烘焙毛玻璃（Glass bar）：blur 源=当前封面 -->
	<Glass variant="bar" class="ams-toolbar" @pointerdown="onToolbarDown" @dblclick="onToolbarDblClick">
		<div class="ams-tb-left" @click.capture="softenTransportGlyph">
			<button class="ams-ctl small" title="返回上一级" @click="goBack">
				<Icon name="back" :size="16" />
			</button>
			<!-- 侧栏显隐（macOS：工具栏左侧的 Show/Hide Sidebar 按钮） -->
			<button
				class="ams-ctl small toggle ams-sidebar-toggle"
				type="button"
				aria-label="显示或隐藏侧栏"
				:class="{ active: shellUi.sidebarOpen }"
				:title="shellUi.sidebarOpen ? '隐藏侧栏 (Ctrl+B)' : '显示侧栏 (Ctrl+B)'"
				:aria-pressed="shellUi.sidebarOpen"
				@click="toggleSidebar"
			>
				<svg class="ams-sidebar-switch-glyph" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
					<rect x="1.9" y="3" width="12.2" height="10" rx="2.25" stroke="currentColor" stroke-width="1.3" />
					<rect class="ams-sidebar-switch-panel" x="3.25" y="4.3" width="2.6" height="7.4" rx="0.65" fill="currentColor" />
					<path class="ams-sidebar-switch-divider" d="M6.55 4.1v7.8" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" />
				</svg>
			</button>
			<!-- Apple 的工具栏会把「侧栏显隐」与播放控件分组，中间用细分割线隔开。
				否则这个按钮看起来和随机/循环一模一样，侧栏收起后很难找到恢复入口。 -->
			<span class="ams-tb-sep" aria-hidden="true"></span>
			<button class="ams-ctl small mode" :class="{ active: shuffleOn }" :aria-pressed="shuffleOn" title="随机播放" @click="toggleShuffle">
				<Icon name="shuffle" :size="15" />
			</button>
			<button class="ams-ctl step-prev" title="上一首" aria-label="上一首" :disabled="!ncm.track" @click="ncmControls.prev()"><Icon name="prev" :size="17" /></button>
			<button
				class="ams-ctl play"
				:class="{ 'is-playing': !playback.paused }"
				:title="playback.paused ? '播放' : '暂停'"
				:aria-label="playback.paused ? '播放' : '暂停'"
				:disabled="!ncm.track"
				@click="ncmControls.toggle(playback.paused)"
			>
				<Icon class="ams-play-icon play-icon" name="play" :size="18" aria-hidden="true" />
				<Icon class="ams-play-icon pause-icon" name="pause" :size="18" aria-hidden="true" />
			</button>
			<button class="ams-ctl step-next" title="下一首" aria-label="下一首" :disabled="!ncm.track" @click="ncmControls.next()"><Icon name="next" :size="17" /></button>
			<button class="ams-ctl small mode repeat" :class="{ active: repeatState !== 'off', 'is-repeat-one': repeatState === 'one' }" :aria-pressed="repeatState !== 'off'" :aria-busy="playMode.pending" :disabled="!playMode.available || playMode.pending" :aria-label="repeatLabel" :title="repeatLabel" @click="cycleRepeat">
				<span class="ams-repeat-slot" aria-hidden="true">
					<Icon class="ams-repeat-layer repeat-all-icon" name="repeat" :size="15" aria-hidden="true" />
					<Icon class="ams-repeat-layer repeat-one-icon" name="repeatOne" :size="15" aria-hidden="true" />
				</span>
			</button>
		</div>

		<div
			v-if="ncm.track"
			class="ams-lcd"
			role="button"
			tabindex="0"
			title="打开歌词页"
			@click="openLyricPage"
			@keydown.enter.prevent="openLyricPage"
		>
			<div class="ams-lcd-art">
				<img v-if="prevLcdCover" class="art-layer" :src="prevLcdCover" alt="" />
				<img v-if="lcdFrontCover" :key="lcdFrontCover" class="art-layer front" :src="lcdFrontCover" :style="lcdCoverMs ? { animationDuration: lcdCoverMs + 'ms', animationTimingFunction: lcdCoverMs >= 900 ? 'cubic-bezier(.32,.1,.34,1)' : undefined } : { animationName: 'none' }" alt="" />
			</div>
			<div ref="lcdMeta" class="ams-lcd-meta">
				<div class="ams-lcd-heading">
					<div class="ams-lcd-title">{{ ncm.track.name }}</div>
				</div>
				<div class="ams-lcd-sub">
					<span class="ams-lcd-sub-label">{{ ncm.track.artists }}<template v-if="ncm.track.albumName"> — {{ ncm.track.albumName }}</template></span>
					<span class="ams-lcd-quality-slot">
						<span v-if="quality.label" :key="quality.owner + quality.label" class="ams-lcd-quality">{{ quality.label }}</span>
					</span>
				</div>
			</div>
			<!-- 星标和进度条是 LCD 里的独立控件，必须吃掉点击，否则会顺带打开歌词页 -->
			<button
				class="ams-lcd-like"
				:class="{ on: liked }"
				:title="liked ? '取消收藏' : '收藏'"
				@click.stop="ncmControls.likeCurrentTrack()"
				@keydown.enter.stop
				@keydown.space.stop
			>
				<!-- 注：icons-sf 里的 star.svg 与 star.fill.svg 是**同一份 path**（都是实心），
				     所以状态只能靠颜色区分：未收藏 = label-3（灰），已收藏 = accent（Apple 红）。 -->
				<Icon name="star" :size="14" />
			</button>
			<div class="ams-lcd-progress" @mousedown.stop="onSeekDown" @click.stop>
				<ProgressFill />
				<div ref="oldProgressFill" class="ams-lcd-progress-fill ams-lcd-progress-ghost" aria-hidden="true" />
							</div>
		</div>
		<div v-else class="ams-lcd empty"><span>未在播放</span></div>

		<div class="ams-tb-right">
			<TimeReadout />
			<div class="ams-vol" :class="{ dragging: volDragging }" @wheel.prevent="onVolWheel">
				<button class="ams-vol-icon" :class="{ muted }" :title="muted ? '取消静音' : '静音'" :aria-label="muted ? '取消静音' : '静音'" @click.stop="toggleMute">
					<Icon class="ams-vol-layer volume-on-icon" name="volume" :size="13" aria-hidden="true" />
					<Icon class="ams-vol-layer volume-mute-icon" name="volumeMute" :size="13" aria-hidden="true" />
				</button>
				<!-- 气泡必须相对"条"定位：之前它挂在 .ams-vol 上（含喇叭图标），
				     left: N% 算的是整组宽度，滑块在 0% 时气泡反而偏左 10px。 -->
				<div class="ams-vol-track" @mousedown="onVolDown">
					<div class="ams-vol-bar">
						<div class="ams-vol-fill" :style="{ transform: `scaleX(${volumePct / 100})` }"></div>
					</div>

				</div>
			</div>
			<button class="ams-ctl small toggle" :class="{ active: lyricOpen }" :aria-pressed="lyricOpen" title="歌词" aria-label="歌词" @click="toggleLyric">
				<Icon name="lyrics" :size="16" />
			</button>
			<button class="ams-ctl small toggle" :class="{ active: shellUi.commentOpen }" :aria-pressed="shellUi.commentOpen" title="评论" aria-label="评论" @click="shellUi.commentOpen = !shellUi.commentOpen">
				<Icon name="comment" :size="16" />
			</button>
			<button class="ams-ctl small toggle" :class="{ active: shellUi.queueOpen }" :aria-pressed="shellUi.queueOpen" title="播放队列" aria-label="播放队列" @click="shellUi.queueOpen = !shellUi.queueOpen">
				<Icon name="queue" :size="16" />
			</button>
		</div>
	</Glass>
</template>

<style lang="scss" scoped>
.ams-toolbar {
	z-index: 10;
	height: var(--am-toolbar-h);
	flex: 0 0 auto;
	display: flex;
	align-items: center;
	padding: 0 16px;
	border-bottom: 1px solid var(--am-sep);
}
// 注意：不能直接给 .ams-toolbar 设 grid —— Glass 组件的结构是
// .am-glass > (.am-glass-tint + .am-glass-content > slot)，
// 而 .am-glass-content 只 `display: inherit`，拿不到 grid-template-columns，
// 结果三个组被塞进单列网格、竖着堆成三行（已踩过，整条工具栏翻倍高）。
// 网格必须下到 .am-glass-content 上。
.ams-toolbar :deep(.am-glass-content) {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 12px;
	width: 100%;
}
.ams-tb-left,
.ams-tb-right {
	display: flex;
	align-items: center;
	gap: 6px;
	min-width: 0;
}
// 侧栏显隐按钮与播放控件之间的分组分割线（Apple 工具栏惯例）
.ams-tb-sep {
	flex: 0 0 auto;
	width: 1px;
	height: 18px;
	margin: 0 2px;
	background: var(--am-sep);
}
// 左组靠左、右组靠右，中间 LCD 由 grid 自动居中
.ams-tb-left {
	justify-self: start;
}
.ams-tb-right {
	justify-self: end;
	justify-content: flex-end;
	// 给常驻的窗口控制层（3×44px = 132px）让位，别让按钮被压在它底下
	padding-right: 132px;
}
.ams-ctl {
	position: relative;
	display: flex;
	align-items: center;
	justify-content: center;
	width: 30px;
	height: 30px;
	border-radius: 6px;
	background-color: transparent;
	color: var(--am-label);
	transform: translateZ(0);
	transition:
		background-color 140ms var(--am-ease-hover),
		color 140ms var(--am-ease-hover),
		transform 100ms cubic-bezier(0.22, 1, 0.36, 1),
		opacity 120ms var(--am-ease-hover);
	:deep(.am-sf-icon) {
		color: var(--am-label);
		transform: translateZ(0);
		transition:
			color 140ms var(--am-ease-hover),
			transform 180ms cubic-bezier(0.22, 1, 0.36, 1);
		will-change: transform;
	}
	:deep(svg) { color: currentColor; }
	&:hover { background-color: var(--am-hover); }
	&:active {
		background-color: var(--am-selected-pill);
		transform: scale(0.92);
	}
	&:focus-visible {
		outline: 2px solid var(--am-accent);
		outline-offset: 1px;
	}
	// 上一首/下一首只移动图标：按钮命中区与布局保持不动。
	&.step-prev {
		&:hover :deep(.am-sf-icon),
		&:focus-visible :deep(.am-sf-icon) { transform: translateX(-1.5px); }
		&:active :deep(.am-sf-icon) { transform: translateX(-2.5px) scale(0.94); }
	}
	&.step-next {
		&:hover :deep(.am-sf-icon),
		&:focus-visible :deep(.am-sf-icon) { transform: translateX(1.5px); }
		&:active :deep(.am-sf-icon) { transform: translateX(2.5px) scale(0.94); }
	}
	&.play {
		:deep(.ams-play-icon) {
			position: absolute;
			top: 50%;
			left: 50%;
			width: 20px;
			height: 20px;
			opacity: 0;
			transform: translate(-50%, -50%) scale(0.86);
			transition:
				opacity 180ms cubic-bezier(0.22, 1, 0.36, 1),
				transform 180ms cubic-bezier(0.22, 1, 0.36, 1);
			pointer-events: none;
		}
		:deep(.play-icon) {
			opacity: 1;
			transform: translate(-50%, -50%) scale(1);
		}
		&.is-playing :deep(.play-icon) { opacity: 0; transform: translate(-50%, -50%) scale(0.86); }
		&.is-playing :deep(.pause-icon) { opacity: 1; transform: translate(-50%, -50%) scale(1); }
	}
	&.mode :deep(.am-sf-icon) { transform-origin: center; }
	// 开启态由实际播放模式驱动，背景和图标一起过渡；快速切换会从当前帧直接反向。
	&.mode.active {
		background-color: var(--am-label, #fff);
		box-shadow: none;
		:deep(.am-sf-icon) { color: #000; filter: none; }
		&:not(.repeat) :deep(.am-sf-icon) { transform: scale(0.92); }
	}
	// Keep the repeat button box fixed; only its 15px slot scales.
	&.repeat {
		--ams-repeat-scale: 1;
		&:active { transform: none; --ams-repeat-scale: 0.88; }
		.ams-repeat-slot {
			display: grid;
			grid-template: 15px / 15px;
			place-items: center;
			flex: 0 0 15px;
			width: 15px;
			height: 15px;
			overflow: hidden;
			pointer-events: none;
			transform: scale(var(--ams-repeat-scale));
			transition: transform var(--ams-touch-out) var(--ams-touch-ease);
		}
		&:active .ams-repeat-slot { transition-duration: var(--ams-touch-in); }
		:deep(.ams-repeat-layer) {
			grid-area: 1 / 1;
			will-change: auto;
			pointer-events: none;
			opacity: 0;
			transform: scale(0.87);
			transition: opacity 145ms var(--ams-touch-ease), transform 215ms var(--ams-touch-ease);
		}
		&:not(.is-repeat-one) :deep(.repeat-all-icon),
		&.is-repeat-one :deep(.repeat-one-icon) {
			opacity: 1;
			transform: scale(1);
		}
	}
	// 侧栏、歌词、评论、队列使用同一套轻量开关反馈。
	&.toggle.active { background-color: var(--am-selected-pill); }
	&:disabled {
		opacity: 0.35;
		pointer-events: none;
	}
}
:global(#amshell-root .ams-toolbar .ams-ctl.repeat:active:not(:disabled)) {
	transform: none;
}
.ams-time {
	font-size: 11px;
	color: var(--am-label-3);
	min-width: 34px;
	text-align: right;
	font-variant-numeric: tabular-nums;
	padding: 2px 4px;
	border-radius: 4px;
	cursor: pointer;
	transition:
		background-color 140ms var(--am-ease-hover),
		color 140ms var(--am-ease-hover),
		transform 100ms var(--am-ease-hover);
	&:hover { background: var(--am-hover); color: var(--am-label); }
	&:active { background: var(--am-selected-pill); transform: scale(0.96); }
	&:focus-visible { outline: 2px solid var(--am-accent); outline-offset: 1px; }
}
.ams-lcd {
	position: relative;
	// 宽度：吃掉左右两组之间的所有剩余空间，上限 380（用户要求"长一点点"），
	// 下限 200（再窄歌名就没法看了）。左右两组宽度不等，所以它是"接近居中"，
	// 在 1059 宽窗口下与窗口中心差 ~19px —— 比原来偏左 116px 好得多，
	// 而且窗口越宽越接近正中（到 380 上限后由 space-between 平分两侧留白）。
	width: 340px;
	flex: 1 1 auto;
	max-width: 380px;
	// 【缩放重合】原来 min-width 200，窄窗下标题被挤到只剩几个字，
	// 而且底部与进度条只有 ~1.5px 间隙 —— hover 时进度条 scaleY(1.7) 往上长，
	// 直接压在歌手名上（用户截图里的“重合”）。
	min-width: 240px;
	height: 44px;
	margin: 0 4px;
	display: flex;
	align-items: center;
	gap: 10px;
	// 底部留出 6px：进度条（3px，hover 时 5px）永远不碰文字。
	padding: 0 10px 6px;
	border-radius: 6px;
	background: var(--am-lcd-bg);
	overflow: hidden;
	// 整块卡片可点 → 打开歌词页（Apple Music 迷你播放条点一下就进 Now Playing）。
	// 反馈只做背景 + 轻微 scale，不位移：符合 HIG "反馈短而准、不要为动而动"。
	cursor: pointer;
	transition:
		background-color 150ms var(--am-ease-hover),
		transform 180ms cubic-bezier(0.34, 1.4, 0.64, 1);
	&:hover {
		background: var(--am-hover);
	}
	&:active {
		transform: scale(0.985);
	}
	&:focus-visible {
		outline: 2px solid var(--am-accent);
		outline-offset: -2px;
	}
	&.empty {
		justify-content: center;
		color: var(--am-label-3);
		// 没在播放时不可点
		cursor: default;
		&:active {
			transform: none;
		}
	}
}
.ams-lcd-art {
	position: relative;
	width: 30px;
	height: 30px;
	border-radius: 4px;
	overflow: hidden;
	flex: 0 0 auto;
	background: var(--am-selected-pill);
	.art-layer {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		object-fit: cover;
		display: block;
	}
	// Only a decoded replacement on an actual track edge receives non-zero duration.
	.front {
		animation: ams-lcd-dissolve 460ms cubic-bezier(0.32, 0.72, 0, 1) both;
	}
}
@keyframes ams-lcd-dissolve {
	from {
		opacity: 0;
	}
	to {
		opacity: 1;
	}
}
.ams-lcd-heading {
	display: flex;
	align-items: center;
	min-width: 0;
	.ams-lcd-title { flex: 1; min-width: 0; }
}
.ams-lcd-meta {
	flex: 1;
	min-width: 0;
}
// 【缩放降级】窗口变窄时，Apple 的做法是先隐藏次要控件，而不是把主信息挤扁。
// 这里：<1000px 隐藏音质徒标，<880px 再隐藏收藏星星。
@media (max-width: 880px) {
	.ams-lcd-like {
		display: none;
	}
}
.ams-lcd-title {
	font-size: 13px;
	font-weight: 600;
	white-space: nowrap;
	overflow: hidden;
	text-overflow: ellipsis;
}
.ams-lcd-sub {
	display: flex;
	align-items: center;
	min-width: 0;
	min-height: 13px;
	font-size: 11px;
	color: var(--am-label-2);
	white-space: nowrap;
}
.ams-lcd-sub-label {
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
}
// Reserve the old badge width without tying it to receipt time. The text
// truncates independently, so an arriving quality never nudges its neighbor.
.ams-lcd-quality-slot {
	display: inline-flex;
	justify-content: center;
	flex: 0 0 28px;
	min-width: 0;
	height: 13px;
	margin-inline-start: 6px;
}
@media (max-width: 1000px) {
	.ams-lcd-quality-slot {
		display: none;
	}
}
.ams-lcd-quality {
	display: inline-block;
	box-sizing: border-box;
	padding: 0 4px;
	border-radius: 3px;
	font-size: 9px;
	line-height: 13px;
	font-weight: 600;
	letter-spacing: .02em;
	color: var(--am-label-2);
	background: var(--am-selected-pill);
	animation: ams-lcd-quality-settle 230ms cubic-bezier(.2,.79,.27,1) backwards;
}
@keyframes ams-lcd-quality-settle {
	from { opacity: 0; filter: blur(1.65px); transform: perspective(150px) translateZ(12px); }
	to { opacity: 1; filter: blur(0); transform: none; }
}
:global(#amshell-root[data-motion="reduced"] .ams-lcd-quality) { animation: none !important; }
@media (prefers-reduced-motion: reduce) {
	.ams-lcd-quality { animation: none !important; }
}
.ams-lcd-like {
	// 24×24 命中区保持不变；弹性反馈只作用于图标，不改变 LCD 排版。
	width: 24px;
	height: 24px;
	flex: 0 0 auto;
	display: flex;
	align-items: center;
	justify-content: center;
	border-radius: 5px;
	color: var(--am-label-3);
	transition:
		background-color 140ms var(--am-ease-hover),
		color 140ms var(--am-ease-hover),
		transform 120ms cubic-bezier(0.34, 1.56, 0.64, 1);
	:deep(.am-sf-icon) {
		width: 14px;
		height: 14px;
		transform: translateZ(0) scale(1);
		transition:
			color 140ms var(--am-ease-hover),
			transform 220ms cubic-bezier(0.34, 1.56, 0.64, 1);
		will-change: transform;
	}
	&:hover {
		background-color: var(--am-hover);
	}
	&.on {
		color: var(--am-accent);
	}
	&.on :deep(.am-sf-icon) { transform: translateZ(0) scale(1.08); }
	&:active {
		background-color: var(--am-selected-pill);
		transform: scale(0.86);
		:deep(.am-sf-icon) { transform: translateZ(0) scale(0.82) rotate(-6deg); }
	}
	&:focus-visible {
		outline: 2px solid var(--am-accent);
		outline-offset: -2px;
	}
}
.ams-lcd-progress {
	position: absolute;
	left: 0;
	right: 0;
	bottom: 0;
	height: 3px;
	background: var(--am-sep);
	cursor: pointer;
	// 悬停变粗（BUGS B2）：原来用 height 过渡，会触发 LCD（带 backdrop-filter）
	// 每帧重排 + 重新烘焙毛玻璃，鼠标一移上去就卡。
	// 改成 transform: scaleY —— 纯合成层，不参与布局，60fps 稳定。
	transform-origin: center bottom;
	will-change: transform;
	transition:
		transform 160ms var(--am-ease-hover),
		background-color 160ms var(--am-ease-hover);
	// 命中区域太小（3px 高）根本悬停不到，所以整块 LCD 悬停就展开
	.ams-lcd:hover & {
		transform: scaleY(1.7);
		background: color-mix(in srgb, var(--am-sep) 60%, var(--am-label) 40%);
	}
}
.ams-lcd-progress-fill {
	height: 100%;
	width: 100%;
	background: var(--am-accent);
	border-radius: 0 2px 2px 0;
	transform-origin: left center;
	// 【性能关键】这里**不能**用 CSS 过渡。
	// 原因：.ams-lcd 在一个 backdrop-filter 祖先（Glass bar）里，
	// 带滤镜的容器会让子元素的 transform 动画退回到主线程逐帧重算。
	// 实测：保留 transition 时主线程 49%、RecalcStyles 2020/6s；
	// 去掉后 30.5% / 23。进度靠提高轮询频率（250ms）保证视觉平滑，
	// 3px 细条上 4Hz 的步进肉眼不可见。
	transition: none;
	// 点击 seek：一次性短动画，允许走主线程（只持续 0.6s）
	&.seeking {
		transition: transform 620ms cubic-bezier(0.32, 0.72, 0, 1);
	}
}
.ams-lcd-progress-ghost {
	position: absolute;
	inset: 0;
	opacity: 0;
	pointer-events: none;
}
.ams-vol {
	// 显示/隐藏由设置页控制（根节点写 --am-vol-display）
	display: var(--am-vol-display, flex);
	align-items: center;
	gap: 6px;
	color: var(--am-label-2);
	position: relative;
}
// 喇叭图标可点：静音 / 取消静音（Apple Music 行为）
.ams-vol-icon {
	position: relative;
	display: flex;
	align-items: center;
	justify-content: center;
	width: 20px;
	height: 20px;
	border-radius: 4px;
	color: var(--am-label-2);
	cursor: pointer;
	transition:
		background-color 140ms var(--am-ease-hover),
		color 140ms var(--am-ease-hover),
		transform 100ms cubic-bezier(0.22, 1, 0.36, 1);
	:deep(.ams-vol-layer) {
		position: absolute;
		top: 50%;
		left: 50%;
		color: inherit;
		transition:
			opacity 180ms cubic-bezier(0.22, 1, 0.36, 1),
			transform 180ms cubic-bezier(0.22, 1, 0.36, 1);
		pointer-events: none;
	}
	:deep(.volume-on-icon) { opacity: 1; transform: translate(-50%, -50%) scale(1) rotate(0); }
	:deep(.volume-mute-icon) { opacity: 0; transform: translate(-50%, -50%) scale(0.72) rotate(-8deg); }
	&.muted :deep(.volume-on-icon) { opacity: 0; transform: translate(-50%, -50%) scale(0.72) rotate(8deg); }
	&.muted :deep(.volume-mute-icon) { opacity: 1; transform: translate(-50%, -50%) scale(1) rotate(0); }
	&:hover { background-color: var(--am-hover); color: var(--am-label); }
	&:active { background-color: var(--am-selected-pill); transform: scale(0.9); }
	&:focus-visible {
		outline: 2px solid var(--am-accent);
		outline-offset: 1px;
	}
	svg { color: currentColor; }
}
.ams-vol-track {
	// 24px 高的透明命中面承载拖动，视觉条仍保持 5px。
	// 百分比气泡的定位基准 = 条本身
	position: relative;
	display: flex;
	align-items: center;
	width: 64px;
	height: 24px;
	cursor: pointer;
}
// 自绘音量条：填充用 transform: scaleX 而不是改宽度，
// 这样能套跟进度条一样的非线性曲线（620ms 减速），且不触发重排。
.ams-vol-bar {
	position: relative;
	width: 64px;
	height: 5px;
	border-radius: 3px;
	background: var(--am-sep);
	overflow: hidden;
	// 同 B2：不用 height（触发重排），用 scaleY（合成层）。
	// filter: brightness 也去掉 —— filter 会强制重绘整块玻璃区域。
	transform-origin: center center;
	will-change: transform;
	transition:
		transform 160ms var(--am-ease-hover),
		background-color 160ms var(--am-ease-hover);
	// 悬停/拖动反馈挂在未裁切的 24px 轨道上，视觉条本身仍可 overflow: hidden。
	.ams-vol-track:hover &,
	.ams-vol.dragging & {
		transform: scaleY(1.4);
		background: color-mix(in srgb, var(--am-sep) 70%, var(--am-label) 30%);
	}
}
.ams-vol-fill {
	position: absolute;
	inset: 0;
	background: var(--am-label-2);
	transform-origin: left center;
	// 与进度条 seek 同一条曲线：非线性、先快后慢
	transition: transform 620ms cubic-bezier(0.32, 0.72, 0, 1);
	will-change: transform;
	// 拖动时跟手，不能有动画延迟
	.ams-vol.dragging & {
		transition: none;
	}
}
// 调节时显示百分比：跟随滑块位置（不是钉在右端）
.ams-vol-pct {
	position: absolute;
	bottom: 24px;
	transform: translateX(-50%);
	// 小三角指向滑块，和 macOS 音量气泡一致
	&::after {
		content: "";
		position: absolute;
		left: 50%;
		top: 100%;
		transform: translateX(-50%);
		border: 4px solid transparent;
		border-top-color: var(--am-bg-elevated);
	}
	font-size: 11px;
	font-variant-numeric: tabular-nums;
	color: var(--am-label);
	background: var(--am-bg-elevated);
	border-radius: 5px;
	padding: 2px 6px;
	box-shadow: 0 2px 8px rgba(0, 0, 0, 0.28);
	white-space: nowrap;
	pointer-events: none;
}
.ams-fade-enter-active,
.ams-fade-leave-active {
	transition: opacity 140ms var(--am-ease-hover);
}
.ams-fade-enter-from,
.ams-fade-leave-to {
	opacity: 0;
}
// Anchor the button to the toolbar. Only its local 16 px glyph responds.
:global(#amshell-root .ams-toolbar .ams-ctl.ams-sidebar-toggle:active:not(:disabled)) {
	transform: none;
}
.ams-ctl.ams-sidebar-toggle {
	&:active { transform: none; }
	.ams-sidebar-switch-glyph {
		display: block;
		flex: 0 0 16px;
		overflow: hidden;
		pointer-events: none;
		transform-origin: center;
		transition: transform var(--ams-touch-out) var(--ams-touch-ease);
	}
	&:active .ams-sidebar-switch-glyph {
		transform: scale(.88);
		transition-duration: var(--ams-touch-in);
	}
	.ams-sidebar-switch-panel {
		opacity: 0;
		transform-box: fill-box;
		transform-origin: left center;
		transform: scaleX(.25);
		transition: opacity 180ms var(--ams-touch-ease), transform 220ms var(--ams-touch-ease);
	}
	.ams-sidebar-switch-divider {
		opacity: .45;
		transform: translateX(-2px);
		transition: opacity 180ms var(--ams-touch-ease), transform 220ms var(--ams-touch-ease);
	}
	&[aria-pressed="true"] {
		.ams-sidebar-switch-panel { opacity: .42; transform: scaleX(1); }
		.ams-sidebar-switch-divider { opacity: 1; transform: translateX(0); }
	}
}
:global(#amshell-root[data-motion="reduced"] .ams-sidebar-switch-glyph),
:global(#amshell-root[data-motion="reduced"] .ams-sidebar-switch-panel),
:global(#amshell-root[data-motion="reduced"] .ams-sidebar-switch-divider) {
	transition: none !important;
}
:global(#amshell-root[data-motion="reduced"] .ams-sidebar-switch-glyph) {
	transform: none !important;
}
@media (prefers-reduced-motion: reduce) {
	.ams-sidebar-switch-glyph, .ams-sidebar-switch-panel, .ams-sidebar-switch-divider {
		transition: none !important;
	}
	.ams-sidebar-switch-glyph { transform: none !important; }
}
:global(#amshell-root[data-motion="reduced"] .ams-toolbar .ams-ctl.play .ams-play-icon) {
	transition: none;
	transform: translate(-50%, -50%) !important;
}

// Keep the same centered slot for app and OS motion preferences.
:global(#amshell-root[data-motion="reduced"] .ams-toolbar .ams-ctl.repeat .ams-repeat-slot),
:global(#amshell-root[data-motion="reduced"] .ams-toolbar .ams-ctl.repeat .ams-repeat-layer) {
	transition: none !important;
	transform: none !important;
}

// 减少动态：直接切换图标状态。
@media (prefers-reduced-motion: reduce) {
	.ams-ctl,
	.ams-ctl :deep(.am-sf-icon),
	.ams-ctl :deep(.ams-play-icon),
	.ams-time,
	.ams-lcd,
	.ams-lcd-like,
	.ams-lcd-like :deep(.am-sf-icon),
	.ams-vol-icon,
	.ams-vol-icon :deep(.ams-vol-layer),
	.ams-vol-bar {
		transition-duration: 0.01ms !important;
		transition-delay: 0s !important;
	}
	.ams-ctl:active,
	.ams-lcd:active,
	.ams-lcd-like:active,
	.ams-lcd-like :deep(.am-sf-icon),
	.ams-vol-icon:active { transform: none; }
	.ams-ctl:is(.step-prev, .step-next) :deep(.am-sf-icon),
	.ams-ctl.mode.active :deep(.am-sf-icon) { transform: none; }
	.ams-ctl :deep(.ams-play-icon),
	.ams-vol-icon :deep(.ams-vol-layer) { transform: translate(-50%, -50%) !important; }
	.ams-ctl.repeat .ams-repeat-slot,
	.ams-ctl.repeat :deep(.ams-repeat-layer) { transition: none !important; transform: none !important; }
}
</style>

