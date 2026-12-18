import { idleVolume } from "./idle-volume";
// 真·双轨交叉淡化（等功率曲线 + 变速匹配）
//
// 这是"逆向 + 移植"的产物：LibFrontendPlay 在 3.1.42 上装不进去（它劫持的是
// 2.x 的包名），但音频直链可以从 HTTP 端点直接取（getSongUrl，见 api.ts）。
// 双轨方案（**只播"下一首 B"**）：
//
//   1. 结束前 fade 秒：取"下一首 B"的直链，建隐藏 <audio>（音量 0）从 B 头/首拍起播
//   2. 等功率交叉：native A 音量 cos 淡出，<audio> B 音量 sin 淡入（两路同时出声）
//   3. fade 走完：主动 next() 让 native 切到 B；native 从头播 B 后 seek 到 el 已播位置，
//      立刻销毁 <audio>，把音量交还 native
//   4. 全程任何一步失败 → 回退到原生单流等功率淡出，绝不把用户晾在静音里
//
// The overlap plays only the next track; leave the current track to the host.
//
// 关于 Apple「自动过渡（Automix）」的"智能选过渡"，本实现是**近似**，注释如实说明：
//   · 做得到的：BPM 拍点对齐（等当前曲踩在拍点上时起播下一首）+ 等功率交叉 + 同专辑跳过；
//   · 做不到的：真正的"自动移除音轨开头/结尾的无声部分"、"按音乐内容挑选过渡类型"。
//     这里不做任何静音裁剪，也不假装做了；拍点/变速数据不可靠时宁可退化为纯等功率交叉。
import { getNativeSeekTarget, ncmControls } from "./controls";
import { getNCMState, getNCMStore, playback, readUserVolume, useNCMStore } from "./store";
import { getCachedTempo, warmTempo, tempoUnavailable } from "./tempo";
import { getSeamMatch, getMeasuredEdgeBeat, warmSeam, warmSeamPair, type SeamMatch } from "./seam";
import { getVocalCue, warmVocal } from "./vocal";
import { getOptionalMixPlan } from "./optional-mix-plan";
import { getSongUrl } from "./api";
import { getNativePlaybackIdentity, getPlaybackDecision, isUserPlaybackSeeking, wasRecentManualPlaybackAdvanceFrom } from "./play-mode-bridge";
import { queueItemId } from "./play-mode-decision";
import type { NCMPlaying } from "./types";
import { incomingRateAt, vocalTempo } from "./tempo-envelope";
export { incomingRateAt } from "./tempo-envelope";
import { alignNearGrids, readNearMixBeat } from "./mix-near-grid";

/** 从逆向引擎输出的 (times,values) 曲线上取当前时刻的值，线性插值。 */
function samplePlanCurve(times?: number[], values?: number[], atMs = 0): number | null {
	if (!times || !values || times.length < 2 || values.length < 2) return null;
	if (!Number.isFinite(atMs)) return null;
	if (atMs <= times[0]) return values[0];
	const last = Math.min(times.length, values.length) - 1;
	if (atMs >= times[last]) return values[last];
	let lo = 0;
	let hi = last;
	while (lo + 1 < hi) {
		const mid = (lo + hi) >> 1;
		if (times[mid] <= atMs) lo = mid;
		else hi = mid;
	}
	const span = times[hi] - times[lo] || 1;
	const k = Math.max(0, Math.min(1, (atMs - times[lo]) / span));
	return values[lo] + (values[hi] - values[lo]) * k;
}

/** One amplitude envelope for both paths. There is no shared native/element peak limiter. */
export function normalizeCrossfadeGains(
	progress: number,
	planA: number | null = null,
	planB: number | null = null,
	masterVolume = 1,
	fadeDurationMs = 3000,
): { a: number; b: number } {
	const clamp = (n: number) => Math.max(0, Math.min(1, n));
	const ease = (x: number) => x * x * (3 - 2 * x);
	const t = clamp(Number.isFinite(progress) ? progress : 0);
	if (t <= 0) return { a: 1, b: 0 };
	if (t >= 1) return { a: 0, b: 1 };
	const fallback = ease(t);
	const fallbackA = 1 - fallback * fallback;
	const fallbackB = 1 - (1 - fallback) * (1 - fallback);
	const duration = Number.isFinite(fadeDurationMs) && fadeDurationMs > 0 ? fadeDurationMs : 3000;
	const edgeMs = Math.max(120, Math.min(220, duration * 0.35));
	// An imported envelope need not match the endpoints, especially after late entry.
	// Blend into the known-continuous envelope rather than hard jumping at either edge.
	const edgeWeight = ease(clamp(Math.min(t, 1 - t) * duration / edgeMs));
	const blend = (base: number, planned: number | null) => {
		if (planned === null || !Number.isFinite(planned)) return base;
		const target = clamp(planned);
		return edgeWeight === 1 ? target : base + (target - base) * edgeWeight;
	};
	const rawA = blend(fallbackA, planA);
	const rawB = blend(fallbackB, planB);
	const master = clamp(Number.isFinite(masterVolume) ? masterVolume : 1);
	// Preserve equal-power at lower user levels, but cap the worst case of two
	// coherent full-scale PCM sources at high levels. Never lift a planned dip.
	const divisor = Math.max(1, Math.hypot(rawA, rawB), (rawA + rawB) * master);
	return { a: rawA / divisor, b: rawB / divisor };
}

/** Start a late native fade from unity, or leave very short tails untouched. */
export function getNativeFallbackGain(
	initialRemainingMs: number,
	remainingMs: number,
	configuredFadeMs: number,
): number | null {
	const span = Math.min(initialRemainingMs, configuredFadeMs);
	if (!Number.isFinite(span) || !Number.isFinite(remainingMs) || span < 500) return null;
	const k = Math.max(0, Math.min(1, remainingMs / span));
	return Math.sin(k * (Math.PI / 2));
}
const NORMAL_TICK_MS = 100;
const FAST_TICK_MS = 40;
const FAST_TICK_LEAD_MS = 1000;
const NATIVE_ADVANCE_TAIL_MS = 700;
const MIN_MIX_OVERLAP_MS = 600;
const INCOMING_SEEK_TIMEOUT_MS = 2400;
const HIDDEN_INCOMING_SEEK_TIMEOUT_MS = 3000;
const MIN_AUTOMIX_PLAN_TAIL_MS = 5000;
const INCOMING_SEEK_TOLERANCE_MS = 80;
const SCHEDULER_GAP_MS = 1250;
const AVAILABILITY_RETRY_MS = 5000;
const SEEK_COOLDOWN_MS = 700;
const POST_SEEK_MIN_RUNWAY_MS = 5000;
const MAX_HIDDEN_GAIN_RESTORE_ATTEMPTS = 3;
const HIDDEN_WATCHDOG_MS = 1000;
// Same-source handover starts only after native target position is proven.
// The nominal fade is paced further by applied native gain receipts.
const COVER_FADE_MS = 72;
// Native gain application is asynchronous. Limit the amplitude reserved for
// one unconfirmed write so a delayed receipt cannot remove the whole cover.
// 1/32 bounds that temporary deficit below 0.28 dB at every user volume.
const COVER_GAIN_STEP = 1 / 32;
const HIDDEN_PROGRESS_STALE_MS = 1500;
const NATIVE_MIX_TICK_EVENT = "ams-native-mix-tick";

type MixFactEvent = "snapshot" | "start" | "progress" | "handover" | "target" | "complete" | "cancel" | "dispose";
type MixFactAdvance = {
	token: number; fromId: string; toId: string; until: number;
	status: "planned" | "dispatched" | "confirmed" | "cancelled";
};
type MixFact = Readonly<{
	v: 1; seq: number; at: number; wallAt: number; event: MixFactEvent;
	phase: "idle" | "in" | "out" | "handover";
	mode: "none" | "automix" | "crossfade" | "album-seam";
	autoActive: boolean; indicating: boolean; manual: boolean; cancelReason: string | null;
	progress: number; heldProgress: number; heldGains: { master: number; a: number; b: number };
	from: { id: string; trackKey: string; positionMs: number; durationMs: number } | null;
	target: { id: string; trackKey: string; durationMs: number; coverUrl: string; name: string;
		artists: string[]; lyricId: string } | null;
	aux: { present: boolean; audible: boolean; playing: boolean; muted: boolean; positionMs: number | null;
		rate: number; targetId: string; targetTrackKey: string; sampledAt: number } | null;
	native: { trackId: string; trackKey: string; positionMs: number; durationMs: number;
		playing: boolean; paused: boolean; seeking: boolean; sampledAt: number };
	gains: { master: number; a: number; b: number };
	advance: MixFactAdvance | null;
}>;
type MixFactWindow = Window & {
	__AMS_MIX_FACT__?: MixFact;
	__AMS_MIX_CANCEL__?: (reason?: string, manual?: boolean) => void;
};

function mixTime(): number {
	return window.performance?.now() ?? Date.now();
}

function readHostPlayback() {
	// Vue's mirror intentionally does not hold the whole Redux state.
	return getNCMState()?.playing as (NCMPlaying & { playingState?: number | string }) | undefined;
}

// ───────────────────────────────────────────────────────────────────────────
// Web Audio「混音」：B 路扫频淡入
//   A（当前曲）在网易云 native 管线里，无法接入 Web Audio；真正的"混音感"来自
//   对进入的 B（隐藏 <audio>）接一个 source→lowpass→gain→destination 的图，
//   交叉时把 lowpass 从 250Hz 扫到 20kHz（闷→亮）+ 等功率 gain 淡入，
//   听感上 B 是"从低频糊进来、逐渐变亮清晰"，而不是单纯音量叠加。
//   ⚠ 跨域：createMediaElementSource 对没有 CORS 头的媒体会输出静音，所以先探测
//     CORS，拿不到就退回纯 el.volume 等功率交叉（绝不静音、绝不崩）。
// ───────────────────────────────────────────────────────────────────────────
let audioCtx: AudioContext | null = null;
function getAudioCtx(): AudioContext | null {
	if (audioCtx) return audioCtx;
	try {
		const AC =
			(window as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext })
				.AudioContext ||
			(window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
		if (!AC) return null;
		audioCtx = new AC();
		// 需用户手势后才能 running；拿不到就 resume 兜底，失败也不影响纯音量路径
		if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
		return audioCtx;
	} catch {
		return null;
	}
}

/** 元素请求未启用 CORS 时，HEAD 成功也不代表 Web Audio 能读到跨域音频。 */
function isSameOriginMedia(url: string): boolean {
	try {
		const mediaUrl = new URL(url, window.location.href);
		return (mediaUrl.protocol === "https:" || mediaUrl.protocol === "http:") &&
			mediaUrl.origin === window.location.origin;
	} catch {
		return false;
	}
}

function setMediaSource(media: HTMLAudioElement, url: string) {
	// Same-origin requests can explicitly require CORS across redirects. If an
	// unsuitable redirect is denied, this is a media error, never an undetectably silent graph.
	if (isSameOriginMedia(url)) media.crossOrigin = "anonymous";
	media.src = url;
}

interface BGraph {
	src: MediaElementAudioSourceNode;
	lp: BiquadFilterNode;
	g: GainNode;
	lastLevel: number;
}
function getBGraph(el: HTMLAudioElement): BGraph | null {
	return (el as unknown as { __amsGraph?: BGraph }).__amsGraph ?? null;
}

/** 给 B 建 Web Audio 图；成功返回 true（此后音量由 gain 控制，el.volume 固定 1）。 */
function buildBGraph(el: HTMLAudioElement, url: string): boolean {
	if (el.crossOrigin !== "anonymous" || !isSameOriginMedia(url)) return false;
	const ctx = getAudioCtx();
	if (!ctx || ctx.state !== "running") return false;
	let src: MediaElementAudioSourceNode | undefined;
	let lp: BiquadFilterNode | undefined;
	let g: GainNode | undefined;
	try {
		lp = ctx.createBiquadFilter();
		lp.type = "lowpass";
		// Initial cutoff is used only by the optional allowed Web Audio route.
		lp.frequency.value = 500;
		lp.Q.value = 0.7;
		g = ctx.createGain();
		g.gain.value = 0; // 起始静音，等功率淡入
		lp.connect(g);
		g.connect(ctx.destination);
		src = ctx.createMediaElementSource(el);
		src.connect(lp);
		(el as unknown as { __amsGraph?: BGraph }).__amsGraph = { src, lp, g, lastLevel: 0 };
		el.volume = 1; // 接图后由 gain 控制音量，避免与 el.volume 二次相乘
		return true;
	} catch {
		for (const node of [src, lp, g]) {
			try { node?.disconnect(); } catch { /* isolate teardown failures */ }
		}
		// A media element that already acquired a source node cannot safely go back
		// to direct output. Invalidate it rather than allow a possibly silent B.
		if (src) throw new Error("incoming audio graph could not connect");
		return false;
	}
}

/** 写 B 电平：有图走 gain，无图退回 el.volume。 */
function writeBLevel(el: HTMLAudioElement, level: number): void {
	const v = Math.max(0, Math.min(1, level));
	const gr = getBGraph(el);
	if (gr) {
		// 若 ctx 被自动播放策略挂起，再尝试一次 resume（有用户手势后应能 running）
		if (audioCtx && audioCtx.state === "suspended") {
			try {
				audioCtx.resume().catch(() => {});
			} catch {
				/* 忽略 */
			}
		}
		try {
			const when = audioCtx?.currentTime ?? 0;
			if (typeof gr.g.gain.cancelAndHoldAtTime === "function") gr.g.gain.cancelAndHoldAtTime(when);
			else gr.g.gain.cancelScheduledValues(when);
			// Apply attenuation before the other path can come up. Only rises glide.
			if (v <= gr.lastLevel) gr.g.gain.setValueAtTime(v, when);
			else gr.g.gain.setTargetAtTime(v, when, 0.03);
		} catch {
			gr.g.gain.value = v;
		}
		gr.lastLevel = v;
		return;
	}
	try {
		el.volume = v;
	} catch {
		/* 忽略 */
	}
}

// Presence + readback, never an assumed expando. Keep older CEF on its normal range.
function enablePitchCorrection(media: HTMLAudioElement): boolean {
 const standard=media as HTMLAudioElement & {webkitPreservesPitch?:boolean;mozPreservesPitch?:boolean};
 for (const key of ["preservesPitch","webkitPreservesPitch","mozPreservesPitch"] as const) {
  if (!(key in standard)) continue;
  try { standard[key]=true; if (standard[key]===true) return true; } catch { /* not supported */ }
 }
 return false;
}

/** 扫 lowpass 频率（无图则忽略）。 */
function setBLowpass(el: HTMLAudioElement, freq: number): void {
	const gr = getBGraph(el);
	if (!gr) return;
	const f = Math.max(20, Math.min(20000, freq));
	try {
		gr.lp.frequency.setTargetAtTime(f, audioCtx ? audioCtx.currentTime : 0, 0.03);
	} catch {
		gr.lp.frequency.value = f;
	}
}

/**
 * 半/倍时判定，选交叉变速倍数。
 * r = bpmA/bpmB；候选 {r, r*2, r/2}（每两拍锁、64↔128 可混）；
 * 选落在 [0.78,1.28] 且 |log2(c)| 最小者（即最接近原速、保音质）；都不在范围就 clamp(r)。
 */
export function pickMixRate(bpmA: number, bpmB: number): number {
	const r = bpmA / bpmB;
	if (!isFinite(r) || r <= 0) return 1;
	// Match common pulse groups as well as half/double time. A 3:2
	// transition, for example, shares a downbeat every two A beats.
	const cands = [r, r * 2, r / 2, r * 3 / 2, r * 2 / 3, r * 4 / 3, r * 3 / 4];
	let best = NaN;
	let bestAbs = Infinity;
	for (const c of cands) {
		if (c >= 0.78 && c <= 1.28) {
			const a = Math.abs(Math.log2(c));
			if (a < bestAbs) {
				bestAbs = a;
				best = c;
			}
		}
	}
	if (!isFinite(best)) return Math.min(1.28, Math.max(0.78, r));
	return best;
}

/**
 * AutoMix 双曲对速：两首都向中间 BPM 靠，而不是只拉 B。
 * 先把 B 折到与 A 同一倍频（64/128 这类半倍速不算两只不同的歌），
 * 再取 target=(bpmA+bpmB')/2；A 加速、B 减速，交还时两边都接近 target。
 * 例：A=90、B=100 → rateA=1.056、rateB=0.95。
 */
function mixRates(bpmA: number, bpmB: number): { rateA: number; rateB: number } {
	if (!isFinite(bpmA) || !isFinite(bpmB) || bpmA <= 0 || bpmB <= 0) {
		return { rateA: 1, rateB: 1 };
	}
	let b = bpmB;
	while (b > bpmA * 1.5) b /= 2;
	while (b < bpmA / 1.5) b *= 2;
	const target = (bpmA + b) / 2;
	const clamp = (v: number) => Math.min(1.18, Math.max(0.85, v));
	return { rateA: clamp(target / bpmA), rateB: clamp(target / b) };
}

export interface IncomingBeatAlignment {
	offsetMs: number;
	phaseErrorMs: number;
	accepted: boolean;
}

/**
 * 只对结构计划给出的 B 起点做拍相位微调。BPM/拍点不可信、参数非法或修正超过
 * windowMs 时保留原起点，调用方自然退化为普通交叉，不把局部修正误当成结构起播位置。
 * B 已变速，因此相位窗口取 A 周期与 B 有效（变速后）周期中较短者。
 */
export function alignIncomingBeat(args: {
	requestedOffsetMs: number;
	aPositionMs: number;
	aBeatOffsetMs: number;
	aBpm: number;
	bBeatOffsetMs: number;
	bBpm: number;
	rateB: number;
	rateA?: number;
	windowMs?: number;
}): IncomingBeatAlignment {
	const rejected = { offsetMs: args.requestedOffsetMs, phaseErrorMs: 0, accepted: false };
	const rateA = args.rateA ?? 1;
	const values = [
		args.requestedOffsetMs,
		args.aPositionMs,
		args.aBeatOffsetMs,
		args.aBpm,
		args.bBeatOffsetMs,
		args.bBpm,
		args.rateB,
		rateA,
	];
	if (values.some((v) => !Number.isFinite(v)) || args.aBpm <= 0 || args.bBpm <= 0 || args.rateB <= 0 || rateA <= 0) {
		return rejected;
	}
	const periodA = 60000 / (args.aBpm * rateA);
	const periodB = 60000 / (args.bBpm * args.rateB);
	const wrapPeriod = Math.min(periodA, periodB);
	const windowMs = args.windowMs ?? wrapPeriod / 2;
	if (!Number.isFinite(windowMs) || windowMs < 0) return rejected;
	const mod = (v: number, p: number) => ((v % p) + p) % p;
	const phaseA = mod(args.aPositionMs - args.aBeatOffsetMs, periodA);
	const phaseB = mod(args.requestedOffsetMs - args.bBeatOffsetMs, periodB);
	let phaseErrorMs = phaseA - phaseB;
	if (phaseErrorMs > wrapPeriod / 2) phaseErrorMs -= wrapPeriod;
	else if (phaseErrorMs < -wrapPeriod / 2) phaseErrorMs += wrapPeriod;
	const offsetMs = args.requestedOffsetMs + phaseErrorMs;
	const accepted = Math.abs(phaseErrorMs) <= windowMs + 0.001 && offsetMs >= 0;
	return accepted
		? { offsetMs, phaseErrorMs, accepted }
		: { offsetMs: args.requestedOffsetMs, phaseErrorMs, accepted: false };
}

/** seek 完成并已接近目标后才允许锁存交叉起点，避免从 B 曲首提前淡入。 */
export function isIncomingSeekReady(args: {
	currentTimeMs: number;
	targetTimeMs: number;
	seeking: boolean;
	seekObserved: boolean;
	toleranceMs?: number;
}): boolean {
	const toleranceMs = args.toleranceMs ?? 80;
	if (
		!Number.isFinite(args.currentTimeMs) ||
		!Number.isFinite(args.targetTimeMs) ||
		!Number.isFinite(toleranceMs) ||
		toleranceMs < 0 ||
		args.seeking
	) {
		return false;
	}
	if (args.targetTimeMs <= toleranceMs) return Math.abs(args.currentTimeMs - args.targetTimeMs) <= toleranceMs;
	return args.seekObserved && Math.abs(args.currentTimeMs - args.targetTimeMs) <= toleranceMs;
}
// The native player's volume knob and Chromium's media element use different
// tapers. Two independent replay measurements (16.419% / 21.875%) give
// 11.30 / 9.50 dB respectively. All envelope math stays in amplitude units.
export function nativeAmplitude(knob: number) {
	return Number.isFinite(knob) ? Math.pow(Math.max(0, Math.min(1, knob)), 1.72) : 0;
}

export function nativeFadeKnob(master: number, amplitude: number) {
	if (!Number.isFinite(amplitude) || !Number.isFinite(master) || master <= 0) return 0;
	return Math.min(1, master) * Math.pow(Math.max(0, Math.min(1, amplitude)), 1 / 1.72);
}

export function auxiliaryRemainder(master: number, from: number, confirmed: number) {
	if (!(master > 0) || !Number.isFinite(confirmed)) return 0;
	return Math.max(0, from - master * nativeAmplitude(confirmed / master));
}

interface DualOpts {
	/** App supplies the strict native-receipt policy. Legacy crossfade does not own this lane. */
	strictAutoMix?: typeof import("./strict-automix").createStrictAutoMix;
	enabled: () => boolean;
	fadeMs: () => number;
	speedMatch: () => boolean;
	wideTempo?: () => boolean;
	/** 是否做节拍对齐（automix 打开；crossfade 纯等功率交叉关闭） */
	beatMatch?: () => boolean;
	/** 是否在"同专辑内"跳过过渡（Apple：专辑和部分类型无过渡；automix 尤其需要） */
	skipSameAlbum?: () => boolean;
}

let started = false;

/** 供单流 crossfade 判断是否需要让位：本双轨模块处于 enabled 时，
 *  音量过渡由它全权负责（含它内部的单流回退），单流实现应停手。 */
let moduleEnabled = false;
export function isDualCrossfadeActive(): boolean {
	return moduleEnabled;
}

type AutomaticDecision = ReturnType<typeof getPlaybackDecision>;
type IncomingSelection = {
	key: string;
	targetId: string;
	targetTrackKey: string;
	durationMs: number;
	albumId: string;
	coverUrl: string;
	name: string;
	artists: string[];
	lyricId: string;
	repeat: boolean;
};

export function getIncomingKey(fromId: string, decision: AutomaticDecision, fromAudioId = fromId): string | null {
	const repeat = decision.action === "repeat" && decision.repeat === "one" &&
		decision.targetId === fromAudioId && queueItemId(decision.target) === fromId;
	if ((!repeat && decision.action !== "play") || !decision.targetId ||
		(!repeat && (decision.targetId === fromAudioId || queueItemId(decision.target) === fromId))) {
		return null;
	}
	return JSON.stringify([
		fromId, fromAudioId, decision.targetId, queueItemId(decision.target), decision.playbackSession, decision.queueRevision,
		decision.backendMode, decision.shuffle, decision.repeat,
	]);
}

export function createIncomingEpoch() {
	let key: string | null = null;
	let epoch = 0;
	return {
		update(next: string | null) {
			if (next === key) return false;
			key = next;
			epoch++;
			return true;
		},
		token: () => epoch,
		canUse: (token: number, live: string | null) =>
			token === epoch && key !== null && key === live,
	};
}

/** Only the playback bridge chooses the natural successor and the exact queue row. */
function incomingSelection(fromId: string, fromAudioId: string, decision: AutomaticDecision): IncomingSelection | null {
	const key = getIncomingKey(fromId, decision, fromAudioId);
	if (!key || !decision.targetId) return null;
	const row = decision.target;
	const ms = Number(row?.track?.duration ?? 0);
	const rowAny = row as unknown as {
		name?: string; lyricId?: string | number; coverUrl?: string;
		album?: { picUrl?: string };
		track?: { name?: string; lyricId?: string | number; cover?: string; album?: { picUrl?: string }; artists?: { name?: string }[] };
	};
	const artists = Array.isArray(rowAny?.track?.artists)
		? rowAny.track.artists.map((a) => String(a?.name ?? "")).filter(Boolean) : [];
	return {
		key,
		targetId: decision.targetId,
		targetTrackKey: queueItemId(row) || decision.targetId,
		durationMs: Number.isFinite(ms) && ms > 0 ? ms : 0,
		albumId: row?.track?.album?.id != null ? String(row.track.album.id) : "",
		coverUrl: String(rowAny?.track?.album?.picUrl ?? rowAny?.track?.cover ?? rowAny?.album?.picUrl ?? rowAny?.coverUrl ?? ""),
		name: String(rowAny?.track?.name ?? rowAny?.name ?? ""),
		artists,
		lyricId: String(rowAny?.track?.lyricId ?? rowAny?.lyricId ?? decision.targetId),
		repeat: decision.action === "repeat",
	};
}

/** 读当前曲直链（仅用于 BPM 分析，不用于播放；__AMS_AUDIO_SRC__ 由 audio-source.ts 暴露）。 */
function curSrcInfo(): { url: string; songId: string } | null {
	try {
		const a = (
			window as unknown as {
				__AMS_AUDIO_SRC__?: {
					latest?: () => { url?: string; songId?: string } | null;
				};
			}
		).__AMS_AUDIO_SRC__;
		const c = a?.latest?.() ?? null;
		return c && c.url ? { url: c.url, songId: String(c.songId ?? "") } : null;
	} catch {
		return null;
	}
}

export function startDualCrossfade(opt: DualOpts): () => void {
	const levelCommands = new WeakMap<HTMLAudioElement, number>();
	const commanded = (media: HTMLAudioElement) => levelCommands.get(media) ?? getBGraph(media)?.lastLevel ?? media.volume;
	function setBLevel(media: HTMLAudioElement, level: number) {
		const requested = Math.max(0, Math.min(1, level));
		const gain = useStrict() && frozenVol > 0 ? nativeAmplitude(frozenVol) / frozenVol : 1;
		writeBLevel(media, requested * gain);
		levelCommands.set(media, requested);
	}
	if (started) return () => {};
	started = true;
	// In a combined install, only Shell owns playback transitions, even when its mode is off.
	const ownerWindow = window as Window & {
		__AMS_SHELL_AUDIO_OWNER__?: boolean;
		__AMS_SHELL_GAIN_OWNER__?: symbol;
		__AMS_SHELL_ADVANCE_ATTEMPTS__?: WeakMap<object, string>;
		__AMS_MIX_CANCEL__?: (reason?: string, manual?: boolean) => void;
	};
	const gainOwner = Symbol("shell-crossfade-gain");
	ownerWindow.__AMS_SHELL_GAIN_OWNER__ = gainOwner;
	ownerWindow.__AMS_SHELL_AUDIO_OWNER__ = true;
	const ownsHostGain = () => ownerWindow.__AMS_SHELL_GAIN_OWNER__ === gainOwner;
	const strict = opt.strictAutoMix?.(gainOwner, () => {
		seekCooldownUntil = Math.max(seekCooldownUntil, mixTime() + SEEK_COOLDOWN_MS);
		abortTransient("strict-cancel");
	}, onStrictPrepared);
	const cancelMixForUser = (reason = "manual-action", manual = true) => {
		cancelEndRecovery();
		if (stopped) return;
		if (manual && reason === "manual-seek") markPostSeek(getNativePlaybackIdentity());
		clearHeardRecovery(reason);
		const active = phase !== "idle" || startingIncoming || handingOver || fallbackFading ||
			!!strict?.active || !!el || !!mixAdvance;
		if (active) abortTransient(reason, false, manual);
	};
	ownerWindow.__AMS_MIX_CANCEL__ = cancelMixForUser;
	const useStrict = () => !!strict && opt.enabled() && (opt.beatMatch?.() ?? true);
	// Share only the latest attempted play ID per store; keep no old store alive.
	const advanceAttempts = ownerWindow.__AMS_SHELL_ADVANCE_ATTEMPTS__ ??= new WeakMap();
	let stopped = false;
	// `suspended` is reserved for pagehide (the document is going away). A hidden
	// window keeps running: native progress/volume callbacks drive the scheduler.
	let suspended = false;
	let runningTick = false;
	let scheduledTick: number | undefined;
	let scheduledGainRestore: number | undefined;
	let hiddenGainRestoreAttempts = 0;
	let lastTickTime: number | null = null;
	let seekCooldownUntil = 0;
	let gainRetryAfter = 0;
	let previousGainIntent: object | undefined;
	let nativeGainNeedsRestore = false;
	let removeIncomingListeners = () => {};
	let removePrewarmListeners = () => {};

	let phase: "idle" | "in" | "out" | "handover" = "idle";
	let el: HTMLAudioElement | null = null;
	let targetVol = 1;
	/** 用户真实音量：只从“空闲且未淡出”的 tick 捕获，绝不被我们自己写入的渐小值污染 */
	let userVolume = -1;
	// 启动首帧：网易云原生 AudioPlayer 可能以 100% 音量开播，但 store/UI 还是上次的低音量。
	// 必须主动把原生输出同步成界面显示的持久化音量，否则会出现“显示 30%、实际震耳”的错位。
	let startupVolumeSynced = false;
	/** 切歌后音量回升期间的静默期：这段时间内 playback.volume 仍是我们写的低值 */
	let settlingUntil = 0;
	/** 交叉段使用的冻结音量（避免 tick 里被 native 渐小值带跑） */
	let frozenVol = 0;
	let lastTrackId = "";
	let lastNativePlaybackId = "";
	let startedAt = 0;
	// Use raw native state when explicit; movement only backs up older host builds.
	let lastSeenPos: number | null = null;
	let lastPosSampleAt = 0;
	let lastPosChangeAt = -Infinity;

	function observeNativeMotion(now: number, trackChanged: boolean, playingState: unknown, nativePosition?: number) {
		const pos = nativePosition ?? playback.position;
		let jumped = false;
		if (trackChanged || lastSeenPos === null || !Number.isFinite(pos)) {
			lastSeenPos = Number.isFinite(pos) ? pos : null;
			lastPosSampleAt = now;
			lastPosChangeAt = -Infinity;
		} else if (pos !== lastSeenPos) {
			const delta = pos - lastSeenPos;
			const elapsed = Math.max(0, now - lastPosSampleAt);
			// Account for 250ms mirror cadence, small native timestamp jitter and supported rate changes.
			jumped = delta < -350 || delta > Math.max(1000, elapsed * 1.35 + 600);
			if (delta > 0 && !jumped) lastPosChangeAt = now;
			lastSeenPos = pos;
			lastPosSampleAt = now;
		}
		const state = Number(playingState);
		const explicitPaused = state === 1;
		const playing = state === 2 || (!explicitPaused && now - lastPosChangeAt < 1300);
		return { playing, explicitPaused, jumped };
	}
	/** 最近一次"用户真实音量"：淡出把音量压到 0 后，靠它恢复 */
	let lastGoodVol = 0;
	/** 我们自己把音量写成 0 的时刻。0 = 没写过 */
	let zeroedAt = 0;
	/** 浏览器自动播放策略拒绝过一次就整个会话不再尝试 */
	let blocked = false;
	/** 双轨失败后的退路：用原生音量做单流等功率淡出 */
	let fallback = false;
	/** fallback 单流淡出进行中：切歌后必须恢复音量，否则第二首被压成 0（"第二首声音超小"根因） */
	let fallbackFading = false;
	/** 单流淡出开始时间：用于兜底“淡到 0 后卡住不回弹”的死锁。 */
	let fallbackStartedAt = 0;
	let fallbackStartRemain = 0;
	/** 本轮交叉正在淡入的 B（songId），用于切歌检测对齐 */
	let crossNextId = "";
	/** 本轮是否已主动 next() 切到 B（防重复切） */
	let nextIssued = false;
	let advanceDeadline = 0;
	const incomingEpoch = createIncomingEpoch();
	let scopedSourceAbort: AbortController | undefined;
	let strictSourceRetryUntil = -Infinity;
	let strictSourceRetryKey = "";
	function cancelScopedSource() {
		scopedSourceAbort?.abort();
		scopedSourceAbort = undefined;
	}
	let activeIncoming: IncomingSelection | null = null;
	let activeIncomingFrom = "";
	let incomingPlayReady = false;
	// A moving clock, not merely a playing element, is the authority for the auxiliary deck.
	// If its position stalls, the native fade must stop before it reaches zero.
	let auxMotionWaitSince = 0;
	let activeSeam: SeamMatch | null = null;
	let activeAlbumBoundary = false;
	let lastAudibleAux: { at: number; positionMs: number } | undefined;
	type HeardRecovery = {
		capture: NonNullable<ReturnType<NonNullable<typeof strict>["captureRecovery"]>>;
		queueRevision: unknown; expiresAt: number; backendMode: unknown; shuffle: unknown; repeat: unknown;
	};
	let heardRecovery: HeardRecovery | undefined;
	function recoveryStatus(status: string) {
		try { (window as unknown as Record<string, unknown>).__AMS_MIX_RECOVERY__ = { status, at: mixTime(), positionMs: heardRecovery?.capture.positionMs }; } catch { /* diagnostic */ }
	}
	function clearHeardRecovery(reason: string) {
		if (heardRecovery) recoveryStatus("cancelled:" + reason);
		heardRecovery = undefined;
	}
	function rememberAudibleAux(now: number) {
		if (!el || !Number.isFinite(el.currentTime) || el.paused || el.muted || commanded(el) <= 0) return;
		const positionMs = el.currentTime * 1000;
		if (!lastAudibleAux || positionMs > lastAudibleAux.positionMs) lastAudibleAux = { at: now, positionMs };
	}
	function recoverHeardPosition(now: number, decision: AutomaticDecision, paused: boolean) {
		const saved = heardRecovery;
		if (!saved) return;
		if (!moduleEnabled || now > saved.expiresAt || paused || decision.userSeeking || isUserPlaybackSeeking() ||
			decision.queueRevision !== saved.queueRevision || decision.backendMode !== saved.backendMode ||
			decision.shuffle !== saved.shuffle || decision.repeat !== saved.repeat) { clearHeardRecovery("transport-or-expired"); return; }
		const result = strict?.recover(saved.capture, now) ?? "cancel";
		if (result === "wait") return;
		recoveryStatus(result === "done" ? "scoped-seek-issued" : "target-unproven");
		heardRecovery = undefined;
	}
	let activePlan: ReturnType<typeof getOptionalMixPlan> = null;
	let activeEnginePlan = false;
	let beatEntry: { aMs:number; bMs:number; cycle:number; rate:number; nudged:boolean } | undefined;
	function abortMissedAlbumEntryStart(now: number): boolean {
		if (!activeAlbumBoundary || phase !== "idle" || !startingIncoming) return false;
		const source = getNativeSeekTarget();
		const position = source ? useStrict()
			? strict?.position(source.resourceId, source.trackId, now, getRestoreVolume())
			: playback.position : undefined;
		const remaining = position === undefined || !source ? NaN : source.durationMs - position - FAST_TICK_MS;
		if (Number.isFinite(remaining) && remaining >= 500) return false;
		// Do not let a decoder-ready wait outlive the album bridge and then start
		// attenuating A. The same guard remains in lockCrossingStart for the race
		// between this tick and the final readiness callback.
		abortTransient("album-entry-missed");
		return true;
	}

	function currentIncomingToken(token: number) {
		const live = useNCMStore();
		const liveTrackId = live.track?.id;
		const now = mixTime();
		const hostPlaying = readHostPlayback();
		if (abortMissedAlbumEntryStart(now)) return false;
		if ((strict?.active && (!useStrict() || (!strict.crossing && !strict.check(now)))) ||
			stopped || !ownsHostGain() || suspended || now < gainRetryAfter ||
			(lastTickTime !== null && now - lastTickTime > SCHEDULER_GAP_MS) || !opt.enabled() || !liveTrackId ||
			liveTrackId !== activeIncomingFrom || Number(hostPlaying?.playingState) === 1) return false;
		const audioId = String(hostPlaying?.curPlaying?.track?.id ?? liveTrackId);
		const decision = getPlaybackDecision("automatic");
		return !decision.userSeeking && incomingEpoch.canUse(token, getIncomingKey(liveTrackId, decision, audioId));
	}

	function updateIncomingSelection(fromId: string, selection: IncomingSelection | null) {
		activeIncoming = selection;
		activeIncomingFrom = fromId;
		if (!incomingEpoch.update(selection?.key ?? null)) return false;
		cancelScopedSource();
		destroyPrewarm();
		urlPending.clear();
		urlFailed.clear();
		urlCache.clear();
		prefetchedLyricId = "";
		return true;
	}
	/** B 直链缓存：tick 100ms 不能每拍重发请求（直链有实效，换歌时清空） */
	const urlCache = new Map<string, string>();
	const urlPending = new Map<string, Promise<string | null>>();
	/** 确认取不到直链的 songId（版权/试听/未登录）→ 直接退单流，不反复等 */
	const urlFailed = new Set<string>();
	/** 诊断用：最近一次计算的 rate */
	let dbgRate = 1;
	let dbgGainA = 1, dbgGainB = 0;
	// Cover handover auxiliary fade (after waitForTarget returned "observed").
	let coverFadeAt = 0;
	let coverFadeFrom = 0;
	/** 本轮交叉起始变速倍数（用于 t>0.65 回正插值到 1.0，使交还 native 时 tempo 连续） */
	let startRate = 1;
	let activeWideTempo = false;
	let activeRateDeadline = 1;
	/** 本轮 A 路（native）的目标倍速，用于 AutoMix 双曲对速 */
	let startRateA = 1;
	/** native 速率是否真的写入成功（原生无该方法时为 false，B 路仍独立变速） */
	let nativeRateApplied = false;
	/** 诊断用：变速回正是否已完成（t 到 1） */
	let rateRestored = false;
	/** 诊断用：当前决策模式（none / automix / crossfade / album-seam） */
	let dbgMode: "none" | "automix" | "crossfade" | "album-seam" = "none";
	/** 本轮交叉实际使用的时长（startIncoming 时锁存，避免 tick 间重算变化） */
	let activeFadeMs = 0;
	/** 下一 tick 是否需要 40ms 精度：仅临近计划窗口或过渡状态开启 */
	let fastTick = false;
	/** 本轮交叉是否已把歌词 UI 切到第二首 */
	let uiSwitchSent = false;
	/** 已经发过歌词预热请求的下一首 ID，避免每 tick 重复派发 */
	let prefetchedLyricId = "";
	/** 交还中：native 已切到 B 但可能还在缓冲，el(B) 继续盖住 gap */
	let handingOver = false;
	let handoverAt = 0;
	let handoverPos = -1;
	let handoverTarget = 0;
	let lastHandoverSeekAt = 0;
	let handoverSeekCount = 0;
	/** 交还淡出时 el 的起始音量，用于 phase=in 时把它线性降到 0 */
	let incomingHandoverVol = 0;
	/** 提前预热的 B 隐藏 <audio>：拿到直链即静音起播，绕开窗口期 play 的自动播放拦截 */
	let prewarmEl: HTMLAudioElement | null = null;
	/** prewarmEl 对应的下一首 songId（空 = 无） */
	let prewarmForId = "";
	/** 该 prewarm 的 play() 是否被拒（true=不可用，回退窗口期新建；绝不设置整会话 blocked） */
	let prewarmFailed = false;
	/** 正在等待 B seek/play 就绪：窗口 tick 不得重复创建或接管另一条 B。 */
	let startingIncoming = false;
	let postSeek: {nativeId: string; settledRemain?: number; blocked?: boolean} | undefined;
	function markPostSeek(nativeId: string | null) {
		if (nativeId) postSeek = {nativeId};
	}
	function suppressPostSeekMix(reason: string) {
		if (phase !== "idle" || startingIncoming || fallbackFading || strict?.active) abortTransient(reason);
		else {
			strict?.cancelPreparation();
			updateIncomingSelection("", null);
			destroyPrewarm();
		}
		cueingMix = false;
		strictPrewarmAllowed = false;
		dbgMode = "none";
	}
	let cancelIncomingStartWaitFn: (() => void) | null = null;
	let kickIncomingStartWait = () => {};
	let warmPlayPending: HTMLAudioElement | null = null;
	let nextWarmPlayAt = 0;

	function kickPrewarm(media: HTMLAudioElement | null, now = mixTime()) {
		if (!media || prewarmEl !== media || phase !== "idle" || startingIncoming ||
			!media.paused || warmPlayPending === media || now < nextWarmPlayAt) return;
		const live = useNCMStore();
		const nativeState = Number((live.raw?.playing as { playingState?: number } | undefined)?.playingState);
		if (nativeState !== 2 && now - lastPosChangeAt >= 1300) return;
		const raw = readHostPlayback()?.curPlaying?.track?.id;
		const position = useStrict()
			? strict!.position(String(live.track?.id ?? ""), String(raw ?? ""), now, getRestoreVolume())
			: playback.position;
		if (position === undefined) return;
		const remaining = (live.track?.durationMs ?? 0) - position;
		// URL/metadata are ready early, but avoid looping and decoding hidden audio for an entire song.
		if (remaining <= 0 || remaining > 26000) return;
		const token = incomingEpoch.token();
		if (!currentIncomingToken(token)) return;
		warmPlayPending = media;
		nextWarmPlayAt = now + 800;
		void media.play().then(() => {
			if (prewarmEl === media) prewarmFailed = false;
			// Adoption transfers this same element to the active deck. A late
			// warm-up promise must not pause its new owner or abort its play().
			else if (el !== media || !currentIncomingToken(token)) {
				media.muted = true; try { media.pause(); } catch { /* already released */ }
			}
		}).catch(() => {
			if (prewarmEl === media) prewarmFailed = true;
		}).finally(() => {
			if (warmPlayPending === media) warmPlayPending = null;
		});
	}

	/**
	 * Chromium autoplay policy：play() 只有在用户手势调用栈里才可靠。
	 * prewarm 常在点击播放前创建；把任意一次真实 pointerdown/keydown 当解锁点，
	 * 顺便拉起已存在的预热音轨（真实用户点击会走这里）。
	 */
	function unlockAudio() {
		if (stopped || suspended || !opt.enabled()) return;
		nextWarmPlayAt = 0;
		try {
			kickPrewarm(prewarmEl);
			const url = prewarmEl?.src ?? el?.src;
			const ctx = url && isSameOriginMedia(url) ? getAudioCtx() : audioCtx;
			if (ctx?.state === "suspended") void ctx.resume().catch(() => {});
		} catch { /* host handles actual playback permission */ }
	}
	window.addEventListener("pointerdown", unlockAudio, { capture: true });
	window.addEventListener("keydown", unlockAudio, { capture: true });
	/** safeSetVolume 最近一次写入的原生音量：中断/回退时作为平滑恢复起点，避免从小音量直接跳变 */
	let lastNativeVol = 0;
	/** phase=in 回升动画的起始音量（中断时=当时原生音量；正常交还=0） */
	let restoreStartVol = 0;
	/** ams:mix-state 只比较业务字段，at/durationMs 仅刷新快照 */
	let lastMixBusinessKey = "";
	// Visual attribution is published before native dispatch can change either UI's track ID.
	type AdvanceState = { fromId: string; toId: string; until: number; ticket: symbol; token: number; status: MixFactAdvance["status"] };
	let mixAdvance: AdvanceState | undefined;
	let revokedAdvance: AdvanceState | undefined;
	let revokedAdvanceTicket: symbol | undefined;
	let lastAdvanceTicket: symbol | undefined;
	let advanceSeq = 0;
	let factSeq = 0;
	let lastFactProgress = -1;
	let cueingMix = false;
	const indicatingMix = () => cueingMix || startingIncoming || phase === "out" || phase === "handover" || handingOver;
	let lastHeldProgress = 0;
	let lastHeldGains = { master: 0, a: 1, b: 0 };
	let mixFromId = "";
	let mixFromTrackKey = "";
	let manualVisualHold = false;
	let suppressFactSnapshot = false;
	let coverRestoreRequested = false;
	let lastObservedHostVol: number | null = null;
	let volumeIntentExpired = false;

	function currentMixProgress(now = mixTime()): number {
		if (phase === "out") return Math.max(0, Math.min(1, (now - startedAt) / Math.max(1, activeFadeMs || opt.fadeMs())));
		if (phase === "handover") return 1;
		return 0;
	}

	function emitMixFact(event: MixFactEvent, extra?: Partial<Pick<MixFact, "manual" | "cancelReason" | "progress" | "heldProgress">>) {
		if (!ownsHostGain()) return;
		try {
			const now = mixTime();
			const ncm = useNCMStore();
			const track = ncm.track;
			const trackId = track?.id != null ? String(track.id) : "";
			const durationMs = track && track.durationMs != null && Number.isFinite(Number(track.durationMs)) ? Math.max(0, Number(track.durationMs)) : 0;
			const progress = Math.max(0, Math.min(1, extra?.progress ?? currentMixProgress(now)));
			const active = phase !== "idle" || startingIncoming || handingOver || fallbackFading ||
				!!strict?.active || !!el || !!mixAdvance;
			if (active && progress >= 0) lastHeldProgress = progress;
			const master = getRestoreVolume();
			const gains = { master, a: dbgGainA, b: dbgGainB };
			if (active) lastHeldGains = gains;
			const auxLevel = el ? (getBGraph(el)?.lastLevel ?? el.volume) : 0;
			const aux = el && Number.isFinite(el.currentTime) ? {
				present: true, audible: !el.muted && !el.paused && auxLevel > 0,
				playing: !el.paused, muted: el.muted, positionMs: Math.max(0, el.currentTime * 1000),
				rate: Number.isFinite(el.playbackRate) ? el.playbackRate : 1,
				targetId: crossNextId || activeIncoming?.targetId || "",
				targetTrackKey: crossNextId || activeIncoming?.targetTrackKey || "",
				sampledAt: now,
			} : null;
			const clock = (window as unknown as { __AMS_NATIVE_CLOCK__?: { progress?: { at?: number; value?: number } } }).__AMS_NATIVE_CLOCK__;
			let nativePos = Math.max(0, Number.isFinite(playback.position) ? playback.position : 0);
			const p = clock?.progress;
			if (p && typeof p.value === "number" && Number.isFinite(p.value) && typeof p.at === "number" && Number.isFinite(p.at) && p.at <= now && now - p.at <= 600) {
				nativePos = Math.max(0, p.value + (now - p.at));
			}
			if (durationMs > 0) nativePos = Math.min(nativePos, durationMs);
			const target = activeIncoming ? {
				id: activeIncoming.targetId, trackKey: activeIncoming.targetTrackKey, durationMs: activeIncoming.durationMs,
				coverUrl: activeIncoming.coverUrl, name: activeIncoming.name, artists: activeIncoming.artists,
				lyricId: activeIncoming.lyricId,
			} : null;
			const from = mixFromId || lastTrackId ? {
				id: mixFromId || lastTrackId, trackKey: mixFromTrackKey || lastTrackId,
				positionMs: nativePos, durationMs,
			} : null;
			const adv = mixAdvance ?? revokedAdvance;
			const advance: MixFactAdvance | null = adv ? {
				token: adv.token, fromId: adv.fromId, toId: adv.toId, until: adv.until, status: adv.status,
			} : null;
			const fact: MixFact = {
				v: 1, seq: ++factSeq, at: now, wallAt: Date.now(), event,
				phase, mode: dbgMode, autoActive: active, indicating: indicatingMix(),
				manual: extra?.manual ?? false, cancelReason: extra?.cancelReason ?? null,
				progress, heldProgress: extra?.heldProgress ?? lastHeldProgress, heldGains: lastHeldGains,
				from, target, aux,
				native: {
					trackId, trackKey: trackId, positionMs: nativePos, durationMs,
					playing: !playback.paused && !suspended, paused: playback.paused || suspended,
					seeking: isUserPlaybackSeeking(), sampledAt: now,
				},
				gains, advance,
			};
			lastFactProgress = progress;
			(window as MixFactWindow).__AMS_MIX_FACT__ = fact;
			window.dispatchEvent(new CustomEvent("ams:mix-fact", { detail: fact }));
		} catch {
			/* read-only fact publication must never affect audio */
		}
	}

	function revokeVisualAdvance() {
		if (mixAdvance) {
			mixAdvance.status = "cancelled";
			revokedAdvance = mixAdvance;
			revokedAdvanceTicket = mixAdvance.ticket;
		}
		mixAdvance = undefined;
	}
	/** event-layer position tracking is independent from the audio scheduler. */
	let lastMixSeenPos = -1;
	let lastMixPosChangeAt = 0;

	function syncMixState() {
		if (!ownsHostGain()) return;
		try {
			const ncm = useNCMStore();
			const track = ncm.track;
			const at = Math.max(0, Number.isFinite(playback.position) ? playback.position : 0);
			const durationMs = Math.max(0, Number.isFinite(track?.durationMs) ? Number(track?.durationMs) : 0);
			const trackId = track?.id != null ? String(track.id) : "";
			const mode = dbgMode;
			let isAutomix = true;
			try {
				isAutomix = opt.beatMatch ? !!opt.beatMatch() : true;
			} catch {
				/* diagnostic field failure must not affect state sync */
			}
			const now = Date.now();
			if (at !== lastMixSeenPos) {
				lastMixSeenPos = at;
				lastMixPosChangeAt = now;
			}
			// Use explicit host state when available; keep independent progress tracking for older hosts.
			const nativeState = Number(readHostPlayback()?.playingState);
			const paused = suspended || nativeState === 1 || (nativeState !== 2 &&
				(lastMixPosChangeAt <= 0 || now - lastMixPosChangeAt >= 1500));
			const advance = mixAdvance && mixAdvance.until > now ? mixAdvance : undefined;
			const businessKey = [indicatingMix(), phase, trackId, mode, isAutomix, paused, advance?.until].join("\u0001");
			const advanceTicket = advance?.ticket ?? revokedAdvanceTicket;
			if (businessKey === lastMixBusinessKey && advanceTicket === lastAdvanceTicket) return;
			lastMixBusinessKey = businessKey;
			lastAdvanceTicket = advanceTicket;
			const snapshot = { phase, trackId, mode, isAutomix, paused, at, durationMs, advance,
				revokedAdvanceTicket, progress: currentMixProgress(mixTime()) };
			(window as unknown as { __AMS_MIX_STATE__?: typeof snapshot }).__AMS_MIX_STATE__ = snapshot;
			window.dispatchEvent(new CustomEvent("ams:mix-state", { detail: snapshot }));
			if (!suppressFactSnapshot) emitMixFact("snapshot");
		} catch {
			/* state events must not affect the audio engine */
		}
	}
	function setPhase(next: "idle" | "in" | "out" | "handover") {
		phase = next;
		// During a manual cancellation the visual layer owns the held ratio;
		// publish the dedicated cancel fact after cleanup instead of an idle
		// snapshot that would make it snap back immediately.
		if (!manualVisualHold) syncMixState();
	}

	let endTimer: number | undefined;
	let lastEnd: object | undefined;
	function cancelEndRecovery() {
		if (endTimer !== undefined) window.clearTimeout(endTimer);
		endTimer = undefined;
	}
	function onNativeEnded() {
		const host = window as Window & {
			__AMS_NATIVE_ENDED__?: {playId: string; resourceId: string; trackId: string; at: number; code?: number};
			__AMS_NATIVE_CLOCK__?: unknown;
		};
		const ended = host.__AMS_NATIVE_ENDED__, store = getNCMStore(true);
		// Older AMLL emits a tail heuristic without the native End reason. Fail closed.
		if (!ended || ended.code !== 0 || ended === lastEnd || !store || !useStrict() || !opt.enabled()) return;
		cancelEndRecovery(); // A different generation supersedes the outgoing timer.
		lastEnd = ended;
		const decision = getPlaybackDecision("automatic"), id = decision.nativePlaybackId;
		const key = getIncomingKey(ended.resourceId, decision, ended.trackId);
		const eligible = () => {
			const p = readHostPlayback(), d = getPlaybackDecision("automatic");
			return host.__AMS_NATIVE_ENDED__ === ended && ended.code === 0 && !host.__AMS_NATIVE_CLOCK__ &&
				!suspended && !stopped && ownsHostGain() && opt.enabled() && useStrict() && !hiddenMixActive() &&
				!!id && !!key && !hasAttemptedAdvance(id) && store === getNCMStore(true) &&
				!d.modePending && !d.userSeeking && !isUserPlaybackSeeking() && !wasRecentManualPlaybackAdvanceFrom(id) &&
				d.nativePlaybackId === id && getIncomingKey(ended.resourceId, d, ended.trackId) === key &&
				Number(p?.playingState) === 2 && String(p?.playId) === ended.playId &&
				String(p?.resourceTrackId) === ended.trackId && queueItemId(p?.curPlaying) === ended.resourceId;
		};
		if (!id || !key) return; // The mixer can still be cleaning up during the End callback.
		// The native player owns normal EOF. Only recover a stranded, unchanged
		// playing generation, once, after it has had time to start the next Load.
		endTimer = window.setTimeout(() => {
			endTimer = undefined;
			const age = mixTime() - ended.at;
			if (!(age >= 1800 && age <= 4500) || !eligible()) return;
			advanceAttempts.set(store, id);
			if (decision.action === "repeat") ncmControls.nativeRepeat();
			else ncmControls.nativeNext(true);
		}, 1850);
	}

	function hasAttemptedAdvance(nativePlaybackId: string) {
		const hostStore = getNCMStore();
		return !!hostStore && advanceAttempts.get(hostStore) === nativePlaybackId;
	}

	function advanceNativeTrack(fromId: string, toId: string | null, nativePlaybackId: string): boolean {
		const selection = activeIncoming;
		const hostStore = getNCMStore();
		if (!toId || !selection || selection.targetTrackKey !== toId || activeIncomingFrom !== fromId ||
			!hostStore || advanceAttempts.get(hostStore) === nativePlaybackId || !currentIncomingToken(incomingEpoch.token())) return false;
		// This guard follows the host play ID instead of a queue index/revision, and
		// survives an App remount. An unconfirmed first dispatch must not become two.
		const isStrictDispatch = !!strict?.crossing;
		advanceAttempts.set(hostStore, nativePlaybackId);
		advanceDeadline = mixTime() + 1800;
		revokedAdvanceTicket = undefined;
		revokedAdvance = undefined;
		mixAdvance = { fromId, toId, until: Date.now() + 1800, ticket: Symbol("mix-view"), token: ++advanceSeq, status: "planned" };
		syncMixState();
		if (strict && isStrictDispatch && (!useStrict() || !strict.crossing || !ownsHostGain() ||
			!currentIncomingToken(incomingEpoch.token()))) {
			if (advanceAttempts.get(hostStore) === nativePlaybackId) advanceAttempts.delete(hostStore);
			revokeVisualAdvance();
			syncMixState();
			return false;
		}
		let issued = false;
		const markIssued = () => { issued = true; };
		nextIssued = selection.repeat ? ncmControls.nativeRepeat(markIssued) : ncmControls.nativeNext(false, markIssued);
		if (!nextIssued) {
			// If no host command even left the renderer, a later independent native End is safe to recover.
			// Explicit host refusal/throw after issue remains ambiguous; do not dispatch twice.
			if (!issued && advanceAttempts.get(hostStore) === nativePlaybackId) advanceAttempts.delete(hostStore);
			advanceDeadline = 0;
			revokeVisualAdvance();
			syncMixState();
			emitMixFact("cancel", { cancelReason: "advance-dispatch" });
		} else if (mixAdvance) {
			mixAdvance.status = "dispatched";
			syncMixState();
			emitMixFact("handover");
		}
		return nextIssued;
	}

	/**
	 * 统一的音量写入口（BUGS A4 安全阀）。
	 * 背景：淡出会把原生音量写到 0，网易云会把 playingVolume **持久化**。
	 * 一旦切歌时序没走完 ramp（暂停/切歌抖动/异常），音量就停在 0，
	 * 而且重启客户端后还是 0 —— 用户看到的就是"歌不放了"。
	 * 所以：只要 0 是我们写的，就必须在有限时间内被我们改回来。
	 */
	function safeSetVolume(v: number, temporary = false): boolean {
		if (!ownsHostGain() || !Number.isFinite(v)) return false;
		const clamped = Math.max(0, Math.min(1, v));
		// Temporary gain never updates Redux or persisted user intent.
		try {
			const cmder = (window as unknown as {
				legacyNativeCmder?: { _envAdapter?: { callAdapter?: (...args: unknown[]) => unknown } };
			}).legacyNativeCmder;
			const adapter = cmder?._envAdapter?.callAdapter;
			if (typeof adapter !== "function" ||
				adapter.call(cmder!._envAdapter, "audioplayer.setVolume", () => {}, ["", "", clamped]) === false) {
				gainRetryAfter = mixTime() + AVAILABILITY_RETRY_MS;
				return false;
			}
		} catch {
			gainRetryAfter = mixTime() + AVAILABILITY_RETRY_MS;
			return false;
		}
		lastNativeVol = clamped;
		nativeGainNeedsRestore = temporary && Math.abs(clamped - getRestoreVolume()) > 0.0001;
		zeroedAt = clamped <= 0.001 && nativeGainNeedsRestore ? (zeroedAt || mixTime()) : 0;
		return true;
	}

	function readLatestVolumeIntent(): number | null {
		const w = window as unknown as { __AMS_USER_VOLUME__?: { v?: number; until?: number } };
		const ov = w.__AMS_USER_VOLUME__;
		if (!ov || typeof ov.v !== "number" || !Number.isFinite(ov.v) ||
			typeof ov.until !== "number" || !Number.isFinite(ov.until)) return null;
		if (Date.now() >= ov.until) {
			volumeIntentExpired = true;
			try { delete w.__AMS_USER_VOLUME__; } catch { /* ignore */ }
			return null;
		}
		return Math.max(0, Math.min(1, ov.v));
	}

	/** 交还/回退后的目标音量：最后一次手动操作优先，绝不取过渡期被压小的镜像值。 */
	function pinVolumeIntent(volume: number): void {
		const w = window as unknown as { __AMS_USER_VOLUME__?: { v?: number; until?: number } };
		const cur = w.__AMS_USER_VOLUME__;
		if (!cur || typeof cur.until !== "number" || !Number.isFinite(cur.until) || Date.now() >= cur.until) {
			w.__AMS_USER_VOLUME__ = { v: Math.max(0, Math.min(1, volume)), until: Date.now() + 60000 };
		}
	}

	function getRestoreVolume(): number {
		const requested = readLatestVolumeIntent();
		if (requested !== null) return requested;
		if (Number.isFinite(userVolume) && userVolume >= 0) return userVolume;
		const stored = readUserVolume();
		if (stored !== null) return stored;
		if (lastGoodVol >= 0.001) return lastGoodVol;
		if (frozenVol >= 0.001) return frozenVol;
		return Number.isFinite(playback.volume) && playback.volume >= 0 ? Math.min(1, playback.volume) : 0;
	}

	function cancelIncomingStartWait() {
		const cancel = cancelIncomingStartWaitFn;
		cancelIncomingStartWaitFn = null;
		kickIncomingStartWait = () => {};
		startingIncoming = false;
		if (cancel) cancel();
	}

	function lockCrossingStart() {
		startedAt = mixTime();
		if (beatEntry) {
			const media = el, entry = beatEntry, source = getNativeSeekTarget();
			const a = source && strict?.position(source.resourceId, source.trackId, startedAt, getRestoreVolume());
			const b = media ? media.currentTime * 1000 : NaN;
			const remain = source && a !== undefined ? source.durationMs - a : NaN;
			const bailBeat = () => { blocked = true; abortTransient("beat-entry-unproven"); };
			if (!media || a === undefined || !Number.isFinite(b) ||
				!Number.isFinite(remain) || remain < NATIVE_ADVANCE_TAIL_MS + MIN_MIX_OVERLAP_MS) {
				bailBeat(); return;
			}
			const dt = (a - entry.aMs) - (b - entry.bMs) / entry.rate;
			const half = entry.cycle * .5;
			const error = ((dt + half) % entry.cycle + entry.cycle) % entry.cycle - half;
			if (Math.abs(error) > 38) {
				const corrected = b + error * entry.rate;
				if (entry.nudged || !Number.isFinite(corrected) || corrected < 0 ||
					Math.abs(error) > 250 || Math.abs(corrected - entry.bMs) > 360 ||
					(corrected + activeFadeMs * Math.max(1,entry.rate)) >= (activeIncoming?.durationMs ?? 0) - 2000 ||
					remain < NATIVE_ADVANCE_TAIL_MS + MIN_MIX_OVERLAP_MS + 300) {
					bailBeat(); return;
				}
				entry.nudged = true;
				try { media.currentTime = corrected / 1000; } catch { bailBeat(); return; }
				if (el === media && strict?.active) beginCrossingStartAfterSeek(media, corrected / 1000);
				return;
			}
			const fit = Math.min(activeFadeMs, remain - NATIVE_ADVANCE_TAIL_MS);
			if (activeEnginePlan && fit < activeFadeMs - 150) activeEnginePlan = false;
			activeFadeMs = fit;
		}
		if (activeSeam || activeAlbumBoundary) {
			const source = getNativeSeekTarget();
			const position = source ? useStrict()
				? strict?.position(source.resourceId, source.trackId, startedAt, getRestoreVolume())
				: playback.position : undefined;
			if (activeSeam) {
				// play()/seeked can settle after the planned entry. Recheck both
				// actual clocks before making B audible; shortening A alone can
				// otherwise execute a different pair of samples than was analyzed.
				const expectedB = position === undefined ? NaN : activeSeam.bStartMs + position - activeSeam.aStartMs;
				if (position === undefined || activeSeam.aEndMs - position < MIN_MIX_OVERLAP_MS || !el ||
					!Number.isFinite(el.currentTime) || Math.abs(el.currentTime * 1000 - expectedB) > INCOMING_SEEK_TOLERANCE_MS) {
					abortTransient("seam-entry-missed"); return;
				}
				activeFadeMs = activeSeam.aEndMs - position;
			} else {
				// The short bridge owns only the remaining natural tail. A late
				// decoder-ready signal must not push Next beyond that boundary.
				const remaining = position === undefined || !source ? NaN : source.durationMs - position - FAST_TICK_MS;
				if (!Number.isFinite(remaining) || remaining < 500) { abortTransient("album-entry-missed"); return; }
				activeFadeMs = remaining;
			}
		}
		frozenVol = getRestoreVolume();
		if (!useStrict()) pinVolumeIntent(frozenVol);
		mixFromId = lastTrackId;
		mixFromTrackKey = activeIncomingFrom || lastTrackId;
		setPhase("out");
		emitMixFact("start");
		if (phase !== "out" || !ownsHostGain()) return; // synchronous user cancellation
		try {
			document.documentElement.dataset.amsCrossing = "1";
		} catch {
			/* 忽略 */
		}
	}

	/**
	 * B 的 currentTime 在元数据到达前后可能异步生效。必须等 seeked 且位置接近目标，
	 * 才锁存 startedAt；超时则有限时间回退单流，绝不把 B 曲首当成计划起点淡入。
	 */
	function beginCrossingStartAfterSeek(media: HTMLAudioElement, targetOffsetSec: number) {
		cancelIncomingStartWait();
		startingIncoming = true;
		const token = incomingEpoch.token();
		const targetMs = Math.max(0, targetOffsetSec * 1000);
		let seekObserved = targetMs <= INCOMING_SEEK_TOLERANCE_MS || (!media.seeking && media.readyState >= 2 && Math.abs(media.currentTime * 1000 - targetMs) <= INCOMING_SEEK_TOLERANCE_MS);
		let finished = false;
		let poll = 0;
		let timeout = 0;
		const applySeek = () => {
			if (finished || !Number.isFinite(targetOffsetSec)) return;
			try {
				if (Math.abs(media.currentTime * 1000 - targetMs) > INCOMING_SEEK_TOLERANCE_MS) {
					media.currentTime = Math.max(0, targetOffsetSec);
				}
			} catch {
				/* 元数据未到，loadedmetadata 会再次尝试 */
			}
		};
		const teardown = () => {
			finished = true;
			if (poll) window.clearInterval(poll);
			if (timeout) window.clearTimeout(timeout);
			media.removeEventListener("seeking", onSeeking);
			media.removeEventListener("seeked", onSeeked);
			media.removeEventListener("loadedmetadata", applySeek);
			media.removeEventListener("canplay", tryFinish);
			startingIncoming = false;
			kickIncomingStartWait = () => {};
			if (cancelIncomingStartWaitFn === cancel) cancelIncomingStartWaitFn = null;
		};
		const tryFinish = () => {
			if (finished) return;
			if (el !== media) {
				teardown();
				return;
			}
			if (!currentIncomingToken(token)) {
				teardown();
				bail();
				return;
			}
			if (
				incomingPlayReady && !media.paused && !media.muted && media.readyState >= (strict?.active ? 3 : 2) &&
				(!getBGraph(media) || audioCtx?.state === "running") &&
				isIncomingSeekReady({
					currentTimeMs: media.currentTime * 1000,
					targetTimeMs: targetMs,
					seeking: media.seeking,
					seekObserved,
					toleranceMs: INCOMING_SEEK_TOLERANCE_MS,
				})
			) {
				teardown();
				lockCrossingStart();
			}
		};
		const onSeeking = () => {
			seekObserved = false;
		};
		const onSeeked = () => {
			seekObserved = true;
			tryFinish();
		};
		kickIncomingStartWait = tryFinish;
		const cancel = () => {
			if (finished) return;
			finished = true;
			kickIncomingStartWait = () => {};
			if (poll) window.clearInterval(poll);
			if (timeout) window.clearTimeout(timeout);
			media.removeEventListener("seeking", onSeeking);
			media.removeEventListener("seeked", onSeeked);
			media.removeEventListener("loadedmetadata", applySeek);
			media.removeEventListener("canplay", tryFinish);
		};
		cancelIncomingStartWaitFn = cancel;
		media.addEventListener("seeking", onSeeking);
		media.addEventListener("seeked", onSeeked);
		media.addEventListener("loadedmetadata", applySeek);
		media.addEventListener("canplay", tryFinish);
		applySeek();
		poll = window.setInterval(tryFinish, 20);
		timeout = window.setTimeout(() => {
			if (finished) return;
			if (el !== media) {
				teardown();
				return;
			}
			teardown();
			blocked = true;
			bail("incoming-seek-timeout");
		}, document.hidden ? HIDDEN_INCOMING_SEEK_TIMEOUT_MS : INCOMING_SEEK_TIMEOUT_MS);
	}

	function releaseMedia(media: HTMLAudioElement) {
		// A failed pause must not leave the old element audible on native recovery.
		try { media.muted = true; } catch { /* also disconnect and release below */ }
		const graph = getBGraph(media);
		if (graph) {
			for (const node of [graph.src, graph.lp, graph.g]) {
				try { node.disconnect(); } catch { /* allow the other nodes to be released */ }
			}
			delete (media as HTMLAudioElement & { __amsGraph?: BGraph }).__amsGraph;
		}
		try { media.pause(); } catch { /* independently release resource and node */ }
		try {
			media.removeAttribute("src");
			media.load();
		} catch { /* closing/detached host */ }
		try { media.remove(); } catch { /* closing/detached host */ }
	}

	function watchActiveMedia(media: HTMLAudioElement) {
		removeIncomingListeners();
		const fail = () => {
			if (el !== media || stopped) return;
			abortTransient("incoming-media-error");
			blocked = true;
			seekCooldownUntil = mixTime() + SEEK_COOLDOWN_MS;
		};
		for (const type of ["error", "abort", "ended"]) media.addEventListener(type, fail);
		removeIncomingListeners = () => {
			for (const type of ["error", "abort", "ended"]) media.removeEventListener(type, fail);
			removeIncomingListeners = () => {};
		};
	}

	function cleanup() {
		coverFadeAt = 0;
		coverFadeFrom = 0;
		coverRestoreRequested = false;
		auxMotionWaitSince = 0;
		cancelIncomingStartWait();
		incomingPlayReady = false;
		activePlan = null;
		activeEnginePlan = false;
		activeWideTempo = false;
		activeRateDeadline = 1;
		beatEntry = undefined;
		activeSeam = null;
		activeAlbumBoundary = false;
		lastAudibleAux = undefined;
		advanceDeadline = 0;
		handingOver = false;
		if (!manualVisualHold) endUiSwitch();
		removeIncomingListeners();
		const incomingMedia = el;
		el = null;
		if (incomingMedia) releaseMedia(incomingMedia);
		if (strict?.active) {
			strict.release(); // only after the auxiliary is silent and detached
			nativeGainNeedsRestore = false;
			zeroedAt = 0;
			lastNativeVol = getRestoreVolume();
		}
		setPhase("idle");
		// AutoMix 把 native A 改过速：无论成功与否，交还/回退时恢复 1.0，
		// 否则下一首会继承 A 的倍速，用户听到的就是“第二首速度不对”。
		if (nativeRateApplied) {
			try {
				ncmControls.setPlaybackRate(1);
			} catch {
				/* 忽略 */
			}
			nativeRateApplied = false;
		}
		dbgGainA = 1;
		dbgGainB = 0;
		dbgRate = 1;
		try {
			if (ownsHostGain()) delete document.documentElement.dataset.amsCrossing;
		} catch {
			/* 忽略 */
		}
	}

	function bail(reason = "bail") {
		if (strict?.active) { abortTransient(reason); return; }
		// 双轨这条路走不通：标记回退。若已在交叉段，native 可能已被我们压低，
		// 必须平滑升回交叉前音量，绝不能停在小音量/静音（否则切歌后长时间偏小声）。
		const wasOut = phase === "out" || handingOver;
		const from = lastNativeVol;
		cleanup();
		crossNextId = "";
		nextIssued = false;
		if (wasOut) {
			// frozenVol 是交叉开始锁存的目标音量；兜底取真实用户音量
			frozenVol = getRestoreVolume();
			incomingHandoverVol = 0;
			restoreStartVol = from; // 从当前音量平滑升上去，避免突兀跳变
			setPhase("in");
			startedAt = mixTime();
		}
		if (wasOut || blocked) fallback = true;
	}

	function abortTransient(reason = "unspecified", targetConfirmed = false, manual = false) {
		cueingMix = false;
		if (manual || targetConfirmed) clearHeardRecovery(manual ? reason : "completed");
		else if (strict?.active && !strict.crossing && activeIncoming &&
			["incoming-media-error", "aux-ended-or-seeking", "aux-motion-or-plan", "aux-clock-stalled"].includes(reason)) {
			const decision = getPlaybackDecision("automatic"), source = getNativeSeekTarget();
			if (source && incomingEpoch.canUse(incomingEpoch.token(), getIncomingKey(activeIncomingFrom, decision, source.trackId))) {
				const capture = strict.captureRecovery(activeIncoming.targetTrackKey, activeIncoming.targetId,
					activeIncoming.durationMs, mixTime(), activeIncoming.repeat);
				if (capture) {
					heardRecovery = { capture, queueRevision: decision.queueRevision, backendMode: decision.backendMode,
						shuffle: decision.shuffle, repeat: decision.repeat,
						expiresAt: mixTime() + Math.min(35000, Math.max(5000, source.durationMs - playback.position + 5000)) };
					recoveryStatus("awaiting-exact-target");
				}
			}
		}
		// Capture the visible mix ratio before teardown. Manual cancellation must
		// not force the UI back to zero; the visual layer holds this fact and steers
		// from it to the real native target.
		const held = currentMixProgress(mixTime());
		const heldGains = { master: getRestoreVolume(), a: dbgGainA, b: dbgGainB };
		lastHeldProgress = held;
		lastHeldGains = heldGains;
		// Record the transport-level abort reason on the strict proof before the
		// strict attempt is released; check/raw failures keep their own stage.
		try { strict?.noteAbort(reason); } catch { /* never block cleanup */ }
		strict?.cancelPreparation();
		const protectedLane = strict?.active;
		const restore = !protectedLane && (nativeGainNeedsRestore || phase !== "idle" || fallbackFading);
		// A cover cut dispatched Next while the native deck was still muted. If we
		// abort before the master was restored, put it back explicitly.
		const coverDispatched = !targetConfirmed && !!protectedLane && strict?.crossing === true && strict?.pendingReturn === false;
		const forceRestore = !targetConfirmed && !!protectedLane;
		const preferred = getRestoreVolume();
		if (reason === "aux-stopped-early") seekCooldownUntil = Math.max(seekCooldownUntil, mixTime() + SEEK_COOLDOWN_MS);
		// cleanup() publishes idle synchronously. Never expose a rejected or
		// abandoned advance as if the native fallback were our transition.
		if (!targetConfirmed) {
			revokeVisualAdvance();
			dbgMode = "none";
		} else if (mixAdvance) {
			mixAdvance.status = "confirmed";
			revokedAdvance = mixAdvance;
		}
		updateIncomingSelection("", null);
		manualVisualHold = manual;
		suppressFactSnapshot = true;
		try {
			if (protectedLane || el || phase !== "idle" || startingIncoming || handingOver || nativeRateApplied) cleanup();
		} finally {
			manualVisualHold = false;
			suppressFactSnapshot = false;
		}
		destroyPrewarm();
		fallback = false;
		fallbackFading = false;
		crossNextId = "";
		nextIssued = false;
		mixAdvance = undefined;
		dbgMode = "none";
		if (restore || coverDispatched || forceRestore) safeSetVolume(preferred);
		emitMixFact(targetConfirmed ? "complete" : "cancel", {
			manual, cancelReason: targetConfirmed ? null : reason, progress: held, heldProgress: held,
		});
	}

	let strictPrewarmAllowed = false;
	function allowStrictPrewarm() {
		return !useStrict() || strictPrewarmAllowed;
	}

	/**
	 * 取 B 直链：已就绪返回 url；未就绪返回 null 并启动**一次**异步请求。
	 * 成功后缓存 url 并顺手 warmTempo（分析 B 的 BPM，供变速/拍点对齐）。
	 */
	function ensureSrc(nextId: string): string | null {
		if (activeIncoming?.targetId !== nextId) return null;
		const ready = urlCache.get(nextId);
		if (ready) {
			if (phase === "idle" && !startingIncoming && !handingOver && prewarmForId !== nextId && allowStrictPrewarm()) {
				prewarm(nextId, ready);
			}
			return ready;
		}
		if (!urlPending.has(nextId)) {
			const token = incomingEpoch.token();
			const scope = useStrict() && typeof AbortController === "function" ? (() => {
				const signal = (scopedSourceAbort ??= new AbortController()).signal;
				const key = activeIncoming!.key;
				const current = () => !signal.aborted && useStrict() &&
					Number(readHostPlayback()?.playingState) === 2 && currentIncomingToken(token);
				return { signal, current, retryBudgetMs: () => strictSourceRetryUntil - mixTime(), claimRetry: () => {
					if (!current() || strictSourceRetryKey === key) return false;
					strictSourceRetryKey = key;
					return true;
				} };
			})() : undefined;
			const usable = () => scope ? scope.current() : currentIncomingToken(token);
			const p = getSongUrl(nextId, scope)
				.then((u) => {
					if (!usable()) return null;
					if (u) {
						urlCache.set(nextId, u);
						warmTempo(`nxt:${nextId}`, u, false);
						if (phase === "idle" && !startingIncoming && !handingOver && allowStrictPrewarm()) prewarm(nextId, u);
					} else {
						urlFailed.add(nextId);
					}
					return u;
				})
				.catch(() => {
					if (usable()) urlFailed.add(nextId);
					return null;
				})
				.finally(() => { if (urlPending.get(nextId) === p) urlPending.delete(nextId); });
			urlPending.set(nextId, p);
		}
		return null;
	}

	/** 销毁预热元素（换歌 / 禁用 / 回退老路径时调用）。 */
	function destroyPrewarm() {
		const pe = prewarmEl;
		prewarmEl = null;
		prewarmForId = "";
		prewarmFailed = false;
		warmPlayPending = null;
		nextWarmPlayAt = 0;
		removePrewarmListeners();
		if (pe) releaseMedia(pe);
	}

	/**
	 * 预取到下一首直链后，立即静音起播一个隐藏 <audio>（prewarm）。
	 * 静音自动播放通常被允许；即使被拒也**不**置 blocked、不 bail，只记 prewarmFailed，
	 * 由窗口期回退到"新建 + play"老路径。核心：把 play() 从交叉窗口挪到用户正在播放时。
	 */
	function prewarm(id: string, url: string) {
		if (!allowStrictPrewarm()) return; // Strict waits for real initial Volume evidence before any auxiliary media.
		if (prewarmForId === id) return; // 该曲已建过（成功或失败），不重复
		destroyPrewarm(); // 队列下一首变了 → 清旧的
		prewarmForId = id; // 先占位，防重入
		try {
			const a = document.createElement("audio");
			setMediaSource(a, url);
			a.preload = "auto";
			a.volume = 0;
			a.muted = true; // muted 才允许无手势自动起播；交接处会解除并再次 play()
			a.loop = true; // 静音预热可能早于交叉窗口很久，循环防止 B 在交接前播完
			a.playbackRate = 1;
			a.style.display = "none";
			document.body.appendChild(a);
			prewarmEl = a;
			const failed = () => {
				if (prewarmEl !== a) return;
				urlFailed.add(id);
				urlCache.delete(id);
				destroyPrewarm();
			};
			a.addEventListener("error", failed);
			removePrewarmListeners = () => {
				a.removeEventListener("error", failed);
				removePrewarmListeners = () => {};
			};
			try {
				a.load();
			} catch {
				/* 忽略 */
			}
			kickPrewarm(a);
		} catch {
			prewarmFailed = true;
		}
	}

	/**
	 * 窗口期把已在静音播放的 prewarmEl 接管为 B 路（不再新建、不再 play）。
	 * 返回 true=接管成功；false=不可用，调用方回退老路径。
	 */
	function tryAdoptPrewarm(id: string, url: string, rate: number, offset: number): boolean {
		const pe = prewarmEl;
		if (!pe || prewarmForId !== id) return false;
		// 以实际播放状态为准：首次静音 play() 可能被拒，但用户在客户端里
		// 点过任意控件后 unlock 会重新 play() 成功；此时 prewarmFailed 不应再拒绝。
		// readyState 够就接管；即使当前 paused，也在接管处立刻 play()（此时 native 在播，
		// 用户手势上下文已存在），绝不能因为预热曾暂停就退回单流——那会让 B 从 0 开始，切入点全错。
		if (pe.readyState < 2) return false;
		el = pe; // 移交所有权：之后 cleanup() 销毁的就是它
		removePrewarmListeners();
		watchActiveMedia(pe);
		prewarmEl = null;
		prewarmForId = "";
		try {
			el.loop = false; // 结束静音循环，切回单次播放
			el.volume = 0; // 先静音，等交叉段 setBLevel 淡入（接图则由 gain 控制）
			if (strict?.active && el.volume !== 0) throw new Error("unsafe auxiliary gain");
			el.muted = false; // 此刻 native 正在播放，激活可用
			el.playbackRate = rate;
			startRate = rate;
			rateRestored = false;
			// 预热可能已静音跑了很久，也可能因自动播放策略一直是 paused；
			// 统一定位到计划给出的 B 起点（I KNOW? = 12.214s）。
			try {
				el.currentTime = Math.max(0, offset);
			} catch {
				/* 忽略 */
			}
			const media = el;
			startingIncoming = true;
			incomingPlayReady = false;
			const token = incomingEpoch.token();
			buildBGraph(media, url);
			void media.play().then(() => {
				if (el === media && currentIncomingToken(token)) {
					incomingPlayReady = true;
					kickIncomingStartWait();
				} else {
					media.muted = true;
					try { media.pause(); } catch { /* already released */ }
					if (el !== media) { try { media.remove(); } catch { /* already detached */ } }
				}
			}).catch((error: unknown) => {
				if (el === media && currentIncomingToken(token)) bail(`incoming-play-${(error as { name?: string })?.name || "failed"}`);
			});
			beginCrossingStartAfterSeek(media, offset);
			return true;
		} catch {
			blocked = true;
			bail();
			return true; // handled; do not recreate the same failed element each tick.
		}
	}

	/** 启动 B 的隐藏 <audio>：只播下一首，rate 变速、offset 起播、音量 0。 */
	function startIncoming(url: string, rate: number, offset: number) {
		try {
			el = document.createElement("audio");
			watchActiveMedia(el);
			// Cross-origin playback stays on the ordinary media element, without changing credentials.
			setMediaSource(el, url);
			el.preload = "auto";
			el.volume = 0;
			el.muted = true; // muted 才允许无手势自动起播；成功后解除并再次 play()
			if (strict?.active && el.volume !== 0) throw new Error("unsafe auxiliary gain");
			el.playbackRate = rate;
			startRate = rate;
			rateRestored = false;
			// 按拍对齐：从 B 自己的第一个强拍起播（元数据未到就先不管，play 后再对齐不可行，退化为 0）
			if (offset > 0.05) {
				try {
					el.currentTime = offset;
				} catch {
					/* 元数据还没到就先不管 */
				}
			}
			el.style.display = "none";
			document.body.appendChild(el);
			// 尝试给 B 接 Web Audio 图（lowpass 扫频 + 等功率 gain）；失败/无 CORS 就退回 el.volume 纯音量
			buildBGraph(el, url);
			startingIncoming = true;
			incomingPlayReady = false;
			const media = el;
			const token = incomingEpoch.token();
			void media.play().then(async () => {
				if (el !== media || !currentIncomingToken(token)) {
					media.muted = true; try { media.pause(); } catch { /* already released */ }
					return;
				}
				media.muted = false;
				await media.play();
				if (el === media && currentIncomingToken(token)) {
					incomingPlayReady = true;
					kickIncomingStartWait();
				} else {
					// Cleanup may have paused/released this element while the second
					// play() promise was pending. Re-silence it so a stale callback
					// cannot resurrect the auxiliary track after a manual skip.
					media.muted = true;
					try { media.pause(); } catch { /* already released */ }
					if (el !== media) { try { media.remove(); } catch { /* already detached */ } }
				}
			}).catch((e: unknown) => {
				if (el !== media || !currentIncomingToken(token)) return;
				if ((e as { name?: string })?.name === "NotAllowedError") blocked = true;
				bail(`incoming-play-${(e as { name?: string })?.name || "failed"}`);
			});
			beginCrossingStartAfterSeek(media, offset); // seek 超时仍会有限回退，不会把 100ms tick 卡成永久起点
		} catch {
			blocked = true;
			bail();
		}
	}

	function endUiSwitch() {
		// The strict path never substitutes the auxiliary for a native UI sample.
		if (strict?.active) return;
		try {
			delete (window as unknown as Record<string, unknown>).__AMS_HANDOVER_HOLD__;
			window.dispatchEvent(new CustomEvent("ams-ui-switch-end"));
		} catch {
			/* 忽略 */
		}
	}

	function publishHandoverClock(id: string) {
		if (!el || !Number.isFinite(el.currentTime)) return;
		(window as unknown as Record<string, unknown>).__AMS_HANDOVER_HOLD__ = {
			id: String(id), timeMs: Math.max(0, el.currentTime * 1000), until: Date.now() + 700,
		};
	}

	function finishStrictCut(now: number) {
		if (!strict?.crossing || !useStrict()) { abortTransient("source-return"); return; }
		const status = strict.releaseBeforeNext(now);
		if (status === "wait") return;
		if (status !== "ready" || !currentIncomingToken(incomingEpoch.token()) ||
			!advanceNativeTrack(lastTrackId, crossNextId, lastNativePlaybackId)) abortTransient("next-dispatch");
	}

	function tick() {
		cueingMix = false;
		fastTick = phase !== "idle" || startingIncoming || handingOver || fallbackFading;
		const now = mixTime();
		// 诊断：记录本 tick 走到哪一步（排查早退/异常导致永不过渡）
		const S = (s: string) => { try {
			(window as unknown as Record<string, unknown>).__AMS_STAGE__ = s;
			const d = (window as unknown as Record<string, unknown>).__AMS_XFADE__ as Record<string, unknown> | undefined;
			if (d) d.skipReason = s;
		} catch { /* ignore */ } };
		try {
			const decision = getPlaybackDecision("automatic");
			const clock = (window as unknown as { __AMS_NATIVE_CLOCK__?: { progress?: { at: number } } }).__AMS_NATIVE_CLOCK__;
			(window as unknown as Record<string, unknown>).__AMS_XFADE__ = {
				t: Date.now(), phase, startingIncoming, enabled: opt.enabled(), skipReason: "tick",
				nativePlaybackId: decision?.nativePlaybackId ?? null, queueRevision: decision?.queueRevision,
				repeat: decision?.repeat, selection: activeIncoming?.key ?? null,
				clockAgeMs: clock?.progress ? now - clock.progress.at : null,
			};
		} catch { /* diagnostic must precede all gates */ }
		// 记录 enabled 状态，供单流 crossfade 让位（见 isDualCrossfadeActive）
		moduleEnabled = opt.enabled();
		const gainIntent = (window as Window & { __AMS_USER_VOLUME__?: {v: number; until: number} }).__AMS_USER_VOLUME__;
		const userOverride = readLatestVolumeIntent();
		const freshVolumeIntent = userOverride !== null && gainIntent !== previousGainIntent;
		const strictMode = useStrict();
		if (abortMissedAlbumEntryStart(now)) return;
		if (strict && !strictMode) {
			strict.cancelPreparation();
			cancelScopedSource();
		}
		if (strict?.active) {
			if (!strictMode) { abortTransient("mode-disabled"); return; }
			if (strict.crossing) {
				// The auxiliary deck is the only audible source while the native
				// target is muted. If it ends, pauses, mutes, stalls or loses its
				// graph early, restore native playback immediately and stop all
				// further handover seeks instead of chasing a dead clock.
				const auxLost = !el || el.ended || el.paused || el.muted || el.readyState < 2 ||
					(!!getBGraph(el) && audioCtx?.state !== "running");
				if (auxLost) {
					abortTransient("aux-stopped-early");
					return;
				}
				const motion = strict.observeAux(el!.currentTime * 1000, el!.playbackRate, now, true);
				if (motion === "invalid") { abortTransient("aux-handover-motion"); return; }
				if (motion !== "moving") {
					if (!auxMotionWaitSince) auxMotionWaitSince = now;
					if (now - auxMotionWaitSince > 750) { abortTransient("aux-handover-stalled"); return; }
				} else {
					auxMotionWaitSince = 0;
					strict.observeAuxOutput(commanded(el!) > 0);
					rememberAudibleAux(now);
				}
				if (strict.pendingReturn) {
					finishStrictCut(now);
					return;
				}
				// Alignment remains a live proof while asynchronous gain receipts
				// pace the ramp, including ticks that otherwise only await a receipt.
				const tickTarget = strict.waitForTarget(now, el!.currentTime * 1000);
				if (tickTarget === "unconfirmed") { abortTransient("target-result"); return; }
				const master = getRestoreVolume();
				if (coverFadeAt > 0) {
					// Same-source handover: native target and auxiliary play the SAME
					// audio. Keep their gains complementary from the host-confirmed
					// native level. Do not stop the auxiliary before the master receipt
					// arrives; that was the final short dropout after the auxiliary ended.
					if (!coverRestoreRequested) {
						if (tickTarget !== "ready") {
							if (!strict.targetPending && !strict.targetLevel) coverFadeAt = now;
							return;
						}
						const p = Math.max(0, Math.min(1, (now - coverFadeAt) / COVER_FADE_MS));
						const k = p * p * (3 - 2 * p);
						// Keep the last pair of requested gains until its receipt. Raising
						// the auxiliary back to the old level here produces an audible pulse.
						if (strict.targetPending) return;
						const confirmed = strict.targetLevel ?? 0;
						const confirmedAmplitude = master > 0 ? nativeAmplitude(confirmed / master) : 1;
						const nextAmplitude = Math.min(k, confirmedAmplitude + COVER_GAIN_STEP);
						if (nextAmplitude >= 1) {
							// Only the final bounded step remains. Reserve its headroom
							// before asking for master, just like an intermediate write.
							const auxLevel = auxiliaryRemainder(master, coverFadeFrom, master);
							if (el) { try { setBLevel(el, auxLevel); } catch { /* ignore */ } }
							dbgGainA = confirmed;
							dbgGainB = auxLevel;
							if (!strict.restoreTargetMaster(now)) { abortTransient("target-restore"); return; }
							coverRestoreRequested = true;
							// A synchronous host applies immediately; recompute from the fresh
							// receipt while retaining reserved headroom on an asynchronous host.
							const after = strict.targetLevel ?? confirmed;
							const auxAfter = auxiliaryRemainder(master, coverFadeFrom, after);
							if (el) { try { setBLevel(el, auxAfter); } catch { /* ignore */ } }
							dbgGainA = after;
							dbgGainB = auxAfter;
							return;
						}
						const requested = nativeFadeKnob(master, nextAmplitude);
						// Prevent native gain from being observed ahead of the complementary
						// auxiliary gain: lower aux to coverFadeFrom-requested first.
						const auxLevel = auxiliaryRemainder(master, coverFadeFrom, requested);
						if (el) { try { setBLevel(el, auxLevel); } catch { /* ignore */ } }
						if (!strict.setTargetGain(requested, now)) { abortTransient("same-source-ramp"); return; }
						dbgGainA = strict.targetLevel ?? confirmed;
						dbgGainB = auxLevel;
						emitMixFact("progress", { progress: 1 });
						return;
					}
					const confirmedNative = strict.targetLevel ?? 0;
					// Preserve the final reserved headroom while master is pending;
					// restoring the old auxiliary remainder here causes a gain pulse
					// when the delayed native write is applied.
					const auxLevel = auxiliaryRemainder(master, coverFadeFrom, strict.targetPending ? master : confirmedNative);
					if (el) { try { setBLevel(el, auxLevel); } catch { /* ignore */ } }
					dbgGainA = confirmedNative;
					dbgGainB = auxLevel;
					const auxMs = el && Number.isFinite(el.currentTime) ? el.currentTime * 1000 : undefined;
					const target = tickTarget;
					if (target === "observed") {
						if (el) { try { setBLevel(el, 0); } catch { /* ignore */ } }
						coverFadeAt = 0;
						coverFadeFrom = 0;
						dbgGainA = master;
						dbgGainB = 0;
						abortTransient("target-result", true);
					} else if (target !== "wait") {
						abortTransient("target-result", false);
					}
					return;
				}
				// Cover handover: hand the live aux position straight to the strict
				// controller so its seek aims at the same instant as the auxiliary.
				const auxMs = el && Number.isFinite(el.currentTime) ? el.currentTime * 1000 : undefined;
				const target = tickTarget;
				if (target === "wait") return;
				if (target === "ready") {
					coverFadeAt = now;
					coverFadeFrom = el ? commanded(el) : 0;
					coverRestoreRequested = false;
					emitMixFact("handover");
					return;
				}
				if (target === "observed") {
					if (el) { try { setBLevel(el, 0); } catch { /* ignore */ } }
					dbgGainA = master;
					dbgGainB = 0;
					abortTransient("target-result", true);
					return;
				}
				abortTransient("target-result", false);
				return;
			}
			if (!strict.check(now)) { abortTransient("check-failed"); return; }
		} else if (strictMode && (phase !== "idle" || startingIncoming || fallbackFading)) {
			// Crossing mode changed in the middle of an ordinary crossfade.
			abortTransient("mode-changed");
			return;
		}
		previousGainIntent = gainIntent;
		// Returning an accepted temporary gain write is independent of the AutoMix mode
		// and of whether the host currently exposes a track during a failed switch.
		if (nativeGainNeedsRestore && phase === "idle" && !fallbackFading && !startingIncoming && !handingOver &&
			(freshVolumeIntent || now >= gainRetryAfter) && !safeSetVolume(getRestoreVolume())) return;
		const ncm = useNCMStore();
		const track = ncm.track;
		if (!track) {
			if (strict?.active) { abortTransient("mirror-track-missing"); return; }
			updateIncomingSelection("", null);
			if (phase !== "idle" || startingIncoming || handingOver || fallbackFading) {
				cleanup();
				fallbackFading = false;
				safeSetVolume(getRestoreVolume());
			}
			lastTrackId = "";
			lastNativePlaybackId = "";
			return;
		}
		const decision = getPlaybackDecision("automatic");
		const alreadyAttempted = hasAttemptedAdvance(decision.nativePlaybackId) ||
			(strictMode && strict!.retired(decision.nativePlaybackId));
		const hostPlaying = readHostPlayback();
		recoverHeardPosition(now, decision, Number(hostPlaying?.playingState) === 1);
		const fromAudioId = String(hostPlaying?.curPlaying?.track?.id ?? track.id);
		const hostTrackId = String(hostPlaying?.curPlaying?.resourceId ?? hostPlaying?.curPlaying?.track?.id ?? hostPlaying?.resourceTrackId ?? "");
		const mirrorBehind = hostTrackId !== "" && hostTrackId !== String(track.id);
		// The queue index can change under the same playing item. It invalidates a
		// selected successor, but is not a native transport acknowledgement.
		const trackChanged = track.id !== lastTrackId || decision.nativePlaybackId !== lastNativePlaybackId;
		const strictRestoreVolume = getRestoreVolume();
		const strictPlanPosition = strictMode && !strict?.active ? strict!.planningPosition(track.id, fromAudioId, now, strictRestoreVolume) : undefined;
		let strictPosition = strictMode ? strict!.position(track.id, fromAudioId, now, strictRestoreVolume) : undefined;
		// Download muted media early. kickPrewarm and adoption still require
		// the actual track and volume receipts before any playback.
		strictPrewarmAllowed = !strictMode || strictPosition !== undefined ||
			(strictPlanPosition !== undefined && (track.durationMs ?? 0) - strictPlanPosition <= 30000);
		const strictSelectionPosition = strictPosition ?? strictPlanPosition;
		const motion = observeNativeMotion(now, trackChanged, hostPlaying?.playingState, strictSelectionPosition);
		const expectedSeek = handingOver && handoverSeekCount > 0 && now - lastHandoverSeekAt <= 950 &&
			Math.abs(playback.position - handoverTarget * 1000) <= 750;
		if (postSeek && postSeek.nativeId !== decision.nativePlaybackId) postSeek = undefined;
		if (motion.jumped && !expectedSeek) {
			seekCooldownUntil = now + SEEK_COOLDOWN_MS;
			if (strictMode) markPostSeek(decision.nativePlaybackId);
		}
		if (strictMode && decision.userSeeking && (!postSeek || postSeek.settledRemain !== undefined))
			markPostSeek(decision.nativePlaybackId);
		const selection = moduleEnabled && (!strictMode || !postSeek?.blocked) && (!strictMode || (strictSelectionPosition !== undefined &&
			(strict?.active || (track.durationMs ?? 0) - strictSelectionPosition > Math.min(opt.fadeMs(), NATIVE_ADVANCE_TAIL_MS + MIN_MIX_OVERLAP_MS)))) &&
			!mirrorBehind && !motion.explicitPaused && !decision.userSeeking && now >= seekCooldownUntil
			? incomingSelection(String(track.id), fromAudioId, decision)
			: null;
		// Conservative budget snapshot only. Never use it for position/gain proof.
		strictSourceRetryUntil = strictMode && selection && strictSelectionPosition !== undefined && !alreadyAttempted
			? now + Math.max(0, (track.durationMs ?? 0) - strictSelectionPosition - opt.fadeMs() - strict!.prepareDeadlineMs)
			: -Infinity;
		const nextId = selection?.targetId ?? null;
		const sameAlbumNext = !!selection?.albumId && String(track.albumId ?? "") === selection.albumId;
		const selectionChanged = updateIncomingSelection(String(track.id), selection);
		// 普通切歌恢复 AutoMix 双轨：不能再为规避卡顿而关闭预热/双轨。
		// 只在首次初始化时读取一次原生音量；之后一律以用户拖动写入的 __AMS_USER_VOLUME__ 为准。
		// 绝不能在每次 idle tick 都从 playback.volume 采样：交还/淡出刚结束时它可能还是
		// 0.09 之类的残值，采进来会让整个会话的音量基准永久变低。

		// 只做一次：把原生实际音量对齐到 store 里的持久化值。
		// 注意：用户可能把音量调得很低（例如 0.02），不能用 >0.08 过滤，
		// 否则原生仍以默认 100% 播放，而 UI 显示最低 = 用户听到的“音量最低但震耳”。
		// playback.volume 初始值是 -1（store 尚未加载），不能把 -1 当成 0 写下去，
		// 否则首帧会把原生音量锁死为 0，之后又按旧 lastGoodVol 回弹，正是“第一次启动音量乱蹦”。
		if (strictMode && !startupVolumeSynced) {
			const committed = userOverride ?? readUserVolume() ?? playback.volume;
			if (Number.isFinite(committed) && committed >= 0 && committed <= 1) {
				userVolume = lastGoodVol = lastNativeVol = committed;
				startupVolumeSynced = true; // captured only, not an unrequested native write
			}
		}
		if (!strictMode && !startupVolumeSynced && phase === "idle" && now >= gainRetryAfter) {
			const bootVol = userOverride ?? readUserVolume() ?? (Number.isFinite(playback.volume) && playback.volume >= 0
				? Math.min(1, playback.volume) : null);
			if (bootVol !== null) {
				userVolume = bootVol;
				lastGoodVol = bootVol;
				startupVolumeSynced = safeSetVolume(bootVol);
			}
		}
		// 用户手动调节优先，绝不能被过渡期的旧 userVolume 覆盖。
		if (userOverride !== null) {
			userVolume = userOverride;
			lastGoodVol = userVolume;
			targetVol = userVolume;
			if (phase === "out" || handingOver) frozenVol = userVolume;
			if (strictMode) lastNativeVol = userVolume;
			else if (phase === "idle" && !fallbackFading && (freshVolumeIntent || now >= gainRetryAfter) && Math.abs(lastNativeVol - userVolume) > 0.001) {
				safeSetVolume(userVolume);
			}
		}
		// External/native volume changes become authoritative only after the Shell
		// intent marker expires (or was absent). While the marker is active, user
		// adjustments made during a transition remain authoritative; once idle,
		// changes in the native mirror refresh the stored/displayed user volume.
		const idleSettled = phase === "idle" && !startingIncoming && !handingOver && !fallbackFading &&
			!strict?.active && !nativeGainNeedsRestore && now >= settlingUntil;
		if (idleSettled) {
			const hostVol = idleVolume(Number((readHostPlayback() as (NCMPlaying & { playingVolume?: number }) | undefined)?.playingVolume));
			if (Number.isFinite(hostVol) && hostVol >= 0 && hostVol <= 1) {
				if (userOverride !== null) {
					lastObservedHostVol = hostVol;
					volumeIntentExpired = false;
				} else {
					const changed = volumeIntentExpired || lastObservedHostVol === null ||
						Math.abs(hostVol - lastObservedHostVol) > 0.001;
					if (changed && Math.abs(hostVol - userVolume) > 0.001) {
						userVolume = lastGoodVol = targetVol = lastNativeVol = hostVol;
						playback.volume = hostVol;
						try { localStorage.setItem("ams-user-volume", String(hostVol)); } catch { /* storage may be unavailable */ }
					}
					lastObservedHostVol = hostVol;
					volumeIntentExpired = false;
				}
			}
		}
		if (!moduleEnabled) {
			// A disabled mixer cannot vouch for a visual handover, even if an
			// already-sent native click is still pending. Clear this owner's proof
			// before cleanup publishes idle; do not cancel or resend that click.
			revokeVisualAdvance();
			if (phase !== "idle" || startingIncoming || handingOver || fallbackFading) {
				cleanup();
				fallback = false;
				fallbackFading = false;
				crossNextId = "";
				nextIssued = false;
				safeSetVolume(getRestoreVolume());
			}
			lastTrackId = track.id;
			lastNativePlaybackId = decision.nativePlaybackId;
			dbgMode = "none";
			return;
		}
		// A UI drag starts before the native position mirror moves. Stop mix-owned
		// audio and handover seeks before they can override the user's position.
		if (motion.explicitPaused || decision.userSeeking || now < seekCooldownUntil) {
			if (el || phase !== "idle" || startingIncoming || prewarmEl || fallbackFading) abortTransient("user-transport");
			lastTrackId = track.id;
			lastNativePlaybackId = decision.nativePlaybackId;
			return;
		}
		if (now < gainRetryAfter) return;
		if (strict?.active && (mirrorBehind || trackChanged || selectionChanged || !selection ||
			!nextId || (opt.skipSameAlbum?.() && sameAlbumNext))) {
			abortTransient("selection-changed");
			return;
		}
		if (mirrorBehind) {
			// Raw Redux can confirm the target ahead of the throttled display/progress.
			// Keep only the already-audible, exact target until the views agree; never
			// seek or prewarm for a different song based on the old display identity.
			if (nextIssued && hostTrackId === crossNextId && now < advanceDeadline && el && !el.ended && !el.paused) {
				setBLevel(el, getRestoreVolume());
			} else if (phase !== "idle" || startingIncoming || handingOver || fallbackFading) {
				abortTransient("mirror-behind");
			}
			return;
		}
		if (!trackChanged && nextIssued) {
			if (now >= advanceDeadline || !el || el.ended || el.paused) abortTransient("advance-timeout-or-aux-ended");
			else setBLevel(el, getRestoreVolume());
			return; // On accepted native-next, await host observation; never dispatch twice.
		}
		if (!trackChanged && !handingOver && selectionChanged) {
			if (phase === "out" || startingIncoming) bail();
			if (fallbackFading) {
				fallbackFading = false;
				safeSetVolume(getRestoreVolume());
			}
			fallback = false;
		}
		const dur = track.durationMs ?? 0;
		const remain = dur - (strictPosition ?? strictPlanPosition ?? playback.position);
		const baseFadeMs = opt.fadeMs();
		// automix：把重叠窗口拉长到 12-20s（Apple AutoMix 允许长重叠、裁掉 A 的尾巴可接受）。
		// 用户滑块 1-12s 当“强度”：×3 后夹到 8-20s（4s 基准→12s，12s 滑块→20s 上限）。
		const isAutomix = opt.beatMatch ? opt.beatMatch() : true;
		let fadeMs = isAutomix ? Math.min(20000, Math.max(8000, baseFadeMs * 3)) : baseFadeMs;
		if (dur > 0) fadeMs = Math.min(fadeMs, Math.max(2000, dur - 2000)); // 不超过曲长
		// 单流回退仍用原短时长，避免失败时拖 40s 的淡出
		const fallbackFadeMs = strictMode ? Math.min(baseFadeMs, NATIVE_ADVANCE_TAIL_MS + MIN_MIX_OVERLAP_MS) : baseFadeMs;
		if (strictMode && postSeek) {
			if (postSeek.settledRemain === undefined && motion.playing && strictSelectionPosition !== undefined && Number.isFinite(remain))
				postSeek.settledRemain = remain;
			if (postSeek.settledRemain !== undefined && postSeek.settledRemain <= POST_SEEK_MIN_RUNWAY_MS) postSeek.blocked = true;
			if (postSeek.blocked || postSeek.settledRemain === undefined) {
				suppressPostSeekMix("late-user-seek");
				S("post-seek-native");
				return;
			}
		}
		// 上一条 fallback 结束后如果已经回到曲首（单曲循环），必须解除 fallback 锁，
		// 否则本圈永远走不到 automix 计划窗口。
		if (phase === "idle" && !fallbackFading && remain > fallbackFadeMs + 2000) {
			fallback = false;
			if (dbgMode === "crossfade") dbgMode = "none";
		}
		// 单流淡出如果因为下一首没就绪/播放器没切歌而卡在中途，1.2s 后强制把 native 音量
		// 恢复到用户设定值，绝不让底部音量条（和实际音量）一直停在 0.03。
		if (
			fallbackFading &&
			phase === "idle" &&
			mixTime() - fallbackStartedAt > Math.max(3000, fallbackFadeMs + 1200)
		) {
			fallbackFading = false;
			safeSetVolume(getRestoreVolume());
		}

		// —— 换歌检测 ——
		if (trackChanged) {
			if (startingIncoming) cleanup();
			// 任何一次真实换歌都必须结束歌词页的假时间覆盖。之前只在 track.id===expectId
			// 时 endUiSwitch；随机播放/预热错歌时 expectId 对不上，歌词就永远停在上一首。
			if (uiSwitchSent || phase === "out" || handingOver) endUiSwitch();
			// 交还期间又被手动切歌：销毁 el 并把音量从 0 平滑升起，避免卡在 native 近 0 音量
			if (handingOver) {
				handingOver = false;
				cleanup();
				setPhase("in");
				startedAt = mixTime();
				incomingHandoverVol = 0;
				restoreStartVol = 0;
				safeSetVolume(0, true);
			}
			const wasOut = phase === "out";
			const manualHandoff = wasRecentManualPlaybackAdvanceFrom(lastNativePlaybackId);
			const manualCrossing = wasOut && !nextIssued && manualHandoff;
			// fallback 单流淡出到 0 后切歌，也要走"回升"分支，否则 native 音量停在 0 → 第二首几乎无声
			const wasFaded = wasOut || fallbackFading;
			fallbackFading = false;
			if (wasFaded) settlingUntil = mixTime() + 1500;
			const played = el && Number.isFinite(el.currentTime) ? el.currentTime * 1000 : 0;
			const expectId = crossNextId;
			// 只要 native 已经切到下一首，就必须结束歌词页的“假时间”覆盖：
			// nativeAlive 依赖位置/目标重试，某些声卡/缓冲下可能永远不成立，
			// 那样 uiSwitch 会一路推到 maxMs，停在第二首最后一句。
			if (expectId && String(track.id) === String(expectId)) endUiSwitch();
			if (mixAdvance && mixAdvance.toId === String(track.id)) mixAdvance.status = "confirmed";
			lastTrackId = track.id;
			lastNativePlaybackId = decision.nativePlaybackId;
			advanceDeadline = 0;
			fallback = false;
			nextIssued = false;
			uiSwitchSent = false;
			blocked = false; // blocked 不再永久粘滞：每次换歌重试双轨（之前一旦被拦就整会话只走淡出）
			if (manualCrossing) {
				// The button already reached native. Cancel only our old temporary mix,
				// not the native request or its new track's playhead.
				revokeVisualAdvance();
				cleanup();
				crossNextId = "";
				if (nativeGainNeedsRestore) safeSetVolume(getRestoreVolume());
				emitMixFact("cancel", { manual: true, cancelReason: "manual-crossing" });
			} else if (wasFaded) {
				const canHandover = !!el && !!expectId && track.id === expectId &&
				!el.ended && !el.paused && !el.muted && el.readyState >= 2;
				if (canHandover) {
					// native 已切到 B，但可能仍在缓冲（无声）→ 不要立刻销毁 el，
					// 让 el(B) 保持音量继续盖住这段 gap（见下面 handingOver 处理）。
					// 位置对齐 seek 放在 hidden B 仍满音量覆盖时执行；native 此时静音，
					// seek 造成的解码/缓冲由 B 盖住，等 native 真正出声再停 B。
					if (el && played > 400 && played < dur - 2000) {
						handoverTarget = Math.max(0, played / 1000);
						lastHandoverSeekAt = mixTime();
						handoverSeekCount = 1;
						try {
							ncmControls.seek(handoverTarget);
						} catch {
							/* 忽略 */
						}
					} else {
						handoverTarget = 0;
					}
					handingOver = true;
					handoverAt = mixTime();
					handoverPos = playback.position;
					incomingHandoverVol = el ? el.volume : frozenVol;
					setPhase("handover");
					if (el) el.playbackRate = 1;
					publishHandoverClock(String(track.id));
					crossNextId = "";
					nextIssued = false;
					try {
						delete document.documentElement.dataset.amsCrossing;
					} catch {
						/* 忽略 */
					}
				} else {
					// 无法交还（拿不到 el / 切到的不是 B）→ 立即销毁，native 平滑回升
					cleanup();
					crossNextId = "";
					setPhase("in");
					startedAt = mixTime();
					incomingHandoverVol = 0;
					restoreStartVol = lastNativeVol;
					// Recover smoothly from the actual native output rather than forcing a new dip.
					safeSetVolume(restoreStartVol, true);
				}
			} else {
				crossNextId = "";
				setPhase("idle");
				fallbackFading = false;
				// Ordinary native switches do not acquire the mixer volume lane. Only
				// release an accepted temporary write that this instance still owns.
				if (nativeGainNeedsRestore) safeSetVolume(getRestoreVolume());
			}
			// Native target metadata changed; keep publishing facts so the visual
			// layer can converge from its held mix ratio to the real new target.
			emitMixFact("target", { manual: manualHandoff || revokedAdvance?.status === "cancelled" });
			// New automatic target is already reconciled and old work invalidated above.
			if (!alreadyAttempted && nextId && !(opt.skipSameAlbum?.() && sameAlbumNext)) ensureSrc(nextId);
			return;
		}

		// —— 交还中：native 已切到 B，可能还在缓冲。保持 el(B) 音量盖住 gap，直到 native 出声 ——
		if (handingOver) {
			if (!el || el.ended || el.paused || el.muted || el.readyState < 2 ||
				(getBGraph(el) && audioCtx?.state !== "running")) {
				cleanup();
				safeSetVolume(getRestoreVolume());
				return;
			}
			// Seek once loading has settled; compare with moving B, never the initial frozen target.
			publishHandoverClock(String(track.id));
			const audibleSeconds = el && Number.isFinite(el.currentTime) ? Math.max(0, el.currentTime) : handoverTarget;
			const alignmentError = Math.abs(playback.position / 1000 - audibleSeconds);
			if (alignmentError > 0.35 && mixTime() - lastHandoverSeekAt >= 750 && handoverSeekCount < 4) {
				handoverTarget = audibleSeconds;
				lastHandoverSeekAt = mixTime();
				handoverSeekCount++;
				try { ncmControls.seek(handoverTarget); } catch { /* native timeout is handled below */ }
			}

			const advanced = playback.position > handoverPos;
			if (advanced) handoverPos = playback.position;
			const elapsed = mixTime() - handoverAt;
			const atTarget = alignmentError <= 0.35;
			// native 切歌后要先完成解码/缓冲才真正出声；给隐藏 B 至少 900ms 覆盖，
			// 否则 native 还在静音缓冲时 B 已被停掉，听感就是“卡一下”。
			const nativeAlive = advanced && elapsed > 900 && atTarget; // 位置在推进且已到目标位置 → native 已出声
			const giveUp = elapsed > 5000 || !el; // 兜底：最多盖 5s，el 没了就交还
			// 交还阶段 el 保持接近满电平盖住 native 缓冲（B 此刻已全开、亮着）
			// 用满电平（frozenVol）而非 0.85：交叉末端 B 已是 frozenVol，这里再掉到 0.85 会听出变小
			const lv = getRestoreVolume();
			try {
				if (el) {
					el.muted = false;
					setBLevel(el, lv);
					setBLowpass(el, 20000); // 交还阶段 B 已全开
				}
			} catch {
				/* 忽略 */
			}
			if (nativeAlive) {
				// native 已出声，歌词覆盖结束，跟随 native 的真实时间。
				endUiSwitch();
				// native 已确认出声：立刻停掉隐藏的 B 音轨，避免它和 native 里的同一首歌
				// 同时播放（用户会听到同一句歌词被重复唱一次）。不做淡出，因为两路同源，
				// 淡出过程就是两条同内容音轨叠加的瞬间。
				try {
					if (el) {
						el.pause();
						el.muted = true;
						setBLevel(el, 0);
					}
				} catch {
					/* 忽略 */
				}
				handingOver = false;
				incomingHandoverVol = 0;
				setPhase("idle");
				startedAt = mixTime();
				restoreStartVol = 0;
				// native 已出声后立即恢复到用户音量：不再经过 0→frozenVol 的 300ms 回升，
				// 否则交还瞬间会有一个听感上的“音量凹陷/空隙”。
				safeSetVolume(getRestoreVolume());
				cleanup();
				emitMixFact("complete");
			} else if (giveUp) {
				endUiSwitch();
				handingOver = false;
				incomingHandoverVol = el ? lv : 0;
				setPhase("in");
				startedAt = mixTime();
				restoreStartVol = 0;
				safeSetVolume(0, true);
			}
			return;
		}

		// —— 交还后的音量恢复：300ms 从起始点平滑升到 frozenVol（中断时从当时音量起，不跳变）——
		if (phase === "in") {
			const k = Math.min(1, (mixTime() - startedAt) / 300);
			const tgt = getRestoreVolume();
			// A new lower user target is a ceiling, including during a recovery ramp.
			const from = Math.max(0, Math.min(tgt, restoreStartVol));
			const restoreGain = tgt === 0 ? 0 : from + (tgt - from) * k;
			// A-only, zero-span return, not a decision based on IPC having applied earlier writes.
			const soloNoRamp = !el && from === tgt;
			if (!safeSetVolume(restoreGain, k < 1 && !soloNoRamp)) {
				abortTransient("native-restore-failed");
				return;
			}
			if (el) {
				// 交还时 el(B) 与 native(B) 同步交叉：el 电平线性降到 0，避免两路同时断
				setBLevel(el, (1 - k) * Math.min(tgt, incomingHandoverVol));
				setBLowpass(el, 20000);
			}
			if (k >= 1 || soloNoRamp) {
				if (el) cleanup();
				if (soloNoRamp) seekCooldownUntil = Math.max(seekCooldownUntil, startedAt + 300);
				setPhase("idle");
				targetVol = tgt;
				restoreStartVol = 0;
			}
			return;
		}

		// If an explicit handover already failed, leave the rest of this track entirely to native.
		if (alreadyAttempted) return;

		// Repeat-one, queue end and ambiguous shuffle all remain native. No hidden stream
		// or single-stream fade should attenuate or advance an unconfirmed track.
		if (!nextId || (opt.skipSameAlbum?.() && sameAlbumNext)) {
			if (phase === "out" || startingIncoming || fallbackFading) {
				cleanup();
				fallbackFading = false;
				safeSetVolume(getRestoreVolume());
			}
			destroyPrewarm();
			fallback = false;
			dbgMode = "none";
			return;
		}
		if (nextId !== prefetchedLyricId) {
			prefetchedLyricId = nextId;
			try {
				window.dispatchEvent(new CustomEvent("ams-ui-prefetch-next", { detail: { id: nextId } }));
			} catch { /* optional metadata */ }
		}
		if (!blocked && !urlFailed.has(nextId)) ensureSrc(nextId);

		// —— 安全阀（BUGS A4）：0 是我们写的，超时未恢复就强制拉回 ——
		// 交叉段（phase=out）音量本就被有意压小，不在此强拉；只兜非交叉期的"停在 0"。
		if (phase !== "out" && zeroedAt && mixTime() - zeroedAt > fallbackFadeMs + 1500) {
			// 优先恢复到用户当前音量（拖动覆盖 > userVolume > lastGoodVol），不用旧 frozenVol
			const tgt = getRestoreVolume();
			targetVol = tgt;
			safeSetVolume(tgt);
		}

		// 诊断快照：DevTools 里看 window.__AMS_XFADE__
		// hasNextSrc=false → 没找到下一首；srcReady=false → B 直链还没取到；会退化单流。
		if (motion.playing && prewarmForId === nextId) kickPrewarm(prewarmEl);
		// 自适应接缝：A 尾段与 B 头段的 RMS 包络相似度。只有两边都取到直链才计算；
		// 同专辑顺序播放只有“真的能接上”时才允许交叉，否则继续走无渐变专辑缝。
		const observedSrc = curSrcInfo();
		const currentId = String(track.id);
		// UI/queue rows and decoded songs can have different IDs. Both analysis roles
		// must use the song ID; keep queue identity for visual/transport decisions.
		const currentAudioId = fromAudioId || currentId;
		const observedUrl = observedSrc?.songId === currentAudioId ? observedSrc.url : null;
		// A cached player URL may have expired. Try a fresh analysis URL once
		// per selection instead of re-requesting the failed file every tick.
		const cachedUrl = urlCache.get(currentAudioId);
		const curSeamUrl = cachedUrl ?? observedUrl;
		if (isAutomix && !cachedUrl && (!observedUrl || tempoUnavailable(`cur:${currentAudioId}`, observedUrl)) &&
			!urlPending.has(currentAudioId) && !urlFailed.has(currentAudioId)) {
			// One fallback lookup serves both current-track BPM and seam analysis.
			const token = incomingEpoch.token();
			const lookup = getSongUrl(currentAudioId)
				.then((u) => {
					if (currentIncomingToken(token)) {
						if (u) urlCache.set(currentAudioId, u);
						else urlFailed.add(currentAudioId);
					}
					return u;
				})
				.catch(() => {
					if (currentIncomingToken(token)) urlFailed.add(currentAudioId);
					return null;
				})
				.finally(() => { if (urlPending.get(currentAudioId) === lookup) urlPending.delete(currentAudioId); });
			urlPending.set(currentAudioId, lookup);
		}
		const nextSeamUrl = nextId ? urlCache.get(nextId) ?? null : null;
		const analysisIdle = isAutomix && phase === "idle" && !startingIncoming &&
			remain > Math.max(15000, fadeMs + 8000);
		if (analysisIdle && curSeamUrl) {
			warmTempo(`cur:${currentAudioId}`, curSeamUrl, true);
			warmSeam(curSeamUrl, getCachedTempo(`cur:${currentAudioId}`)?.bpm ?? 0, dur);
		}
		if (analysisIdle && nextSeamUrl) {
			warmTempo(`nxt:${nextId}`, nextSeamUrl, false);
			warmSeam(nextSeamUrl, getCachedTempo(`nxt:${nextId}`)?.bpm ?? 0, selection?.durationMs ?? 0);
		}
		if (analysisIdle && curSeamUrl && nextSeamUrl) warmSeamPair(curSeamUrl, nextSeamUrl);
		const seamMatch: SeamMatch | null = phase === "out" || startingIncoming ? activeSeam :
			curSeamUrl && nextSeamUrl ? getSeamMatch(curSeamUrl, nextSeamUrl) : null;
		const seamScore = seamMatch?.score ?? null;
		const seamOk = !!seamMatch && seamMatch.score >= .82 &&
			[seamMatch.aStartMs, seamMatch.aEndMs, seamMatch.bStartMs, seamMatch.overlapMs].every(Number.isFinite) &&
			seamMatch.aStartMs >= 0 && seamMatch.aEndMs <= dur && seamMatch.overlapMs >= MIN_MIX_OVERLAP_MS &&
			Math.abs(seamMatch.aEndMs - seamMatch.aStartMs - seamMatch.overlapMs) <= 80 &&
			seamMatch.bStartMs >= 0 && seamMatch.bStartMs + seamMatch.overlapMs < (selection?.durationMs ?? 0) - 2000;
		const seamAligned = isAutomix && seamOk;
		const seamBarMs = seamMatch?.overlapMs ?? 0;
		const seamMatchMs = seamMatch?.matchMs ?? 0;
		const seamLagMs = seamMatch?.bStartMs ?? 0;
		// Album boundaries retain the complete outgoing tail and incoming intro.
		// Without verified duplicate audio, use the host's natural boundary and
		// muted decoder prewarm rather than shorten either track with a long mix.
		const albumBoundary = phase === "out" || startingIncoming ? activeAlbumBoundary :
			isAutomix && sameAlbumNext && !seamAligned;
		// 人声结构（通用）：当前曲最后一句人声结束、下一首第一句人声开始。
		// 有歌词才用；纯音乐/伴奏没有歌词时 vocalA/vocalB 为 null，自动退回节拍/等功率逻辑。
		if (isAutomix) {
			warmVocal(currentAudioId);
			warmVocal(nextId);
		}
		const vocalA = getVocalCue(currentAudioId);
		const vocalB = nextId ? getVocalCue(nextId) : null;
		// Analyze the two source tempos independently.
		const bpmA = getCachedTempo(`cur:${currentAudioId}`)?.bpm ?? 0;
		const bpmB = nextId ? (getCachedTempo(`nxt:${nextId}`)?.bpm ?? 0) : 0;
		const durB = selection?.durationMs ?? 0;
		// Optional structuring is independent of live playback receipts.
		// Fix the plan at start: analysis finishing during overlap must not change the envelope.
		const autoPlan = phase === "out" || startingIncoming
			? activePlan : getOptionalMixPlan(String(track.id), nextId);
		try {
			(window as unknown as Record<string, unknown>).__AMS_XFADE__ = {
				...((window as unknown as Record<string, unknown>).__AMS_XFADE__ as Record<string, unknown>),
				t: Date.now(),
				phase,
				trackId: track.id,
				remain,
				dur,
				fadeMs,
				position: playback.position,
				paused: playback.paused,
				volume: playback.volume,
				userVolume,
				hasCur: !!curSrcInfo()?.url,
				hasNextSrc: !!nextId,
				srcReady: !!(nextId && urlCache.has(nextId)),
				prewarmed: !!(prewarmEl && prewarmForId === nextId),
				prewarmId: prewarmForId || null,
				prewarmPaused: prewarmEl ? prewarmEl.paused : null,
				prewarmReady: prewarmEl ? prewarmEl.readyState : null,
				prewarmFailed,
				mode: dbgMode,
				isAutomix,
				beatMatchNow: opt.beatMatch ? opt.beatMatch() : null,
				crossing: phase === "out",
				rate: dbgRate,
				dbgGainA, dbgGainB,
			rateA: startRateA,
			nativeRate: nativeRateApplied,
				rateNow: el ? el.playbackRate : dbgRate,
				restored: rateRestored,
				seek: (seconds: number) => ncmControls.seek(seconds),
				fallback,
				fallbackFading,
				blocked,
				enabled: (() => { try { return opt.enabled(); } catch { return "err"; } })(),
				isRepeatOne: !!selection?.repeat,
				albumBoundary,
				seamScore,
				seamOk,
				seamAligned,
				// Diagnostic hints are not proof that the audio entered a particular mode.
				strategy: seamAligned ? "verified-seam" : albumBoundary ? "album-boundary" : autoPlan?.strategy ?? (seamAligned
					? "rhythm"
					: vocalA && vocalB && dur - (vocalA.endMs ?? 0) <= 15000 && (vocalB.startMs ?? 99999) <= 15000
						? "vocal"
						: "crossfade"),
				enginePlan: autoPlan,
				seamBarMs,
				seamMatchMs,
				seamLagMs,
				vocalAStart: vocalA?.startMs ?? null,
				vocalAEnd: vocalA?.endMs ?? null,
				vocalBStart: vocalB?.startMs ?? null,
				vocalBEnd: vocalB?.endMs ?? null,
				skipSameAlbum: (() => { try { return !!opt.skipSameAlbum?.(); } catch { return "err"; } })(),
				sameAlbum: sameAlbumNext,
				bpmA: getCachedTempo(`cur:${currentAudioId}`)?.bpm ?? null,
				confA: getCachedTempo(`cur:${currentAudioId}`)?.confidence ?? null,
				bpmB: nextId ? (getCachedTempo(`nxt:${nextId}`)?.bpm ?? null) : null,
				confB: nextId ? (getCachedTempo(`nxt:${nextId}`)?.confidence ?? null) : null,
				allowedFlag: dur > fadeMs + 1000 && remain > 0,
			};
		} catch {
			/* 诊断失败不影响播放 */
		}
		if (selection?.repeat && !seamAligned) {
			dbgMode = "none";
			S("repeat-unverified-seam");
			return;
		}

		if (!motion.playing || dur <= 0) {
			S("notplaying:pos" + Math.round(playback.position) + ":dur" + dur);
			if (phase === "out" || startingIncoming || fallbackFading) abortTransient("not-playing");
			return;
		}

		// 长度不允许 → 正常切（交叉进行中即便 remain 已到 0 也放行，交给交叉段收尾）
		// automix 长重叠下 fadeMs 可达 40s，不能再用 *3 门槛；只要曲子比交叉窗口长即可
		const allowed = dur > fadeMs + 1000 && (remain > 0 || phase === "out");
		if (!allowed) {
			S("notallowed:remain" + Math.round(remain));
			if (phase === "out") bail();
			if (fallbackFading) {
				fallbackFading = false;
				safeSetVolume(getRestoreVolume());
			}
			return;
		}
		S("decision:" + Math.round(remain));

		// targetVol 只在非交叉期重算（交叉期 native 音量正被我们写小，不能用镜像值）
		// 注意：绝不能从 playback.volume 采样用户音量（残值污染），只用已锁存的 userVolume。
		if (phase !== "out" && !fallbackFading && mixTime() > settlingUntil) {
			// 低音量用户（例如 5%）也必须按自己的音量走，不能用 >8% 阈值回退到 lastGoodVol。
			targetVol = getRestoreVolume();
		}

		// 3) 剩余时间不够做双轨（remain < 回退时长）且还没进入交叉 → 单流等功率淡出，绝不硬切
		if (albumBoundary && strictMode && phase === "idle" && !startingIncoming && !strict!.active && remain <= 3800) {
			// Acquire the unchanged master receipt early, then leave both music
			// timelines alone until the short boundary bridge can actually start.
			if (remain <= fallbackFadeMs + strict!.prepareDeadlineMs) return;
			const master = getRestoreVolume();
			if (!strict!.prepareInitialVolume(track.id, fromAudioId, decision.nativePlaybackId, master, now)) return;
			if (!strict!.begin(track.id, fromAudioId, decision.nativePlaybackId, master, mixTime())) return;
			activeAlbumBoundary = true;
		}
		if (albumBoundary && strictMode && strict!.active && phase === "idle" && !startingIncoming && remain < 540) {
			// Progress callbacks can jump over the short entry window. Release the
			// early preparation instead of holding a useless strict lease to EOF.
			abortTransient("album-window-missed");
			return;
		}
		if (strictMode && !albumBoundary && phase !== "out" && remain <= fallbackFadeMs) {
			// An unproven native-only fade can strand the next song at zero.
			// Leave ordinary native continuation entirely to the host.
			if (startingIncoming) abortTransient("incoming-start-abort");
			else destroyPrewarm();
			return;
		}
		if (!albumBoundary && phase !== "out" && remain <= fallbackFadeMs) {
			fallback = true;
		}

		// —— 回退路径：单流等功率淡出（remain<=fadeMs 时把 native 音量 cos 淡出到 0 再切）——
		if (fallback && phase !== "out" && remain <= fallbackFadeMs) {
			S("fade:remain" + Math.round(remain));
			// 只在刚进入单流淡出时记起点；不能每个 tick 重置，否则 4.2s 超时永远不触发，
			// fallbackFading 会永久卡住、音量停在 0.087、第二首听不到声音。
			if (!fallbackFading) {
				fallbackStartedAt = mixTime();
				fallbackStartRemain = remain;
			}
			const gain = getNativeFallbackGain(fallbackStartRemain, remain, fallbackFadeMs);
			if (gain === null) return; // Too little musical tail: preserve native, not a sudden dip.
			fallbackFading = true;
			frozenVol = getRestoreVolume();
			if (!safeSetVolume(frozenVol * gain, true)) {
				abortTransient("native-fade-gain-failed");
				return;
			}
			dbgMode = "crossfade";
			return;
		}

		// 节拍对齐开关：automix 打开（对拍 + 变速）；crossfade 纯等功率交叉，不动拍子/不变速。
		const beatMatch = opt.beatMatch ? opt.beatMatch() : true;
		// Both decks must run at native speed through a strict handover.
		const speedMatch = opt.speedMatch();
		const aBeatPosition = strictSelectionPosition ?? playback.position;
		const localGridA = beatMatch ? (getMeasuredEdgeBeat(curSeamUrl,"tail",aBeatPosition,dur,bpmA) ?? readNearMixBeat(currentAudioId, aBeatPosition, dur)) : null;
		const outT = localGridA ?? getCachedTempo(`cur:${currentAudioId}`);
		// confidence 太低的分析结果不能用来对齐拍子：拍点位置是猜的。0.15 为放宽后的信任门槛。
		const outTrust = outT && outT.confidence >= 0.15 ? outT : null;
		const beatPeriod = outTrust ? 60 / outTrust.bpm : 0;

		// 2) 剩余时间够（remain >= fadeMs + 安全余量）且 B 直链已预取就绪 → 真双轨 automix
		//    安全余量保证交叉能在切歌前完整走完；窗口上界避免过早启动。
		// automix 长窗口：允许 remain 略大于 fadeMs 时就进入重叠（最多约 40s 前）
		const PRE_WINDOW_MS = isAutomix ? 5000 : 2500;
		// 不再用“最后一句人声 / 第一句人声”硬串歌词：那会把两首歌剪成一句接一句，
		// 听起来很牵强。默认只在自然曲尾前 fadeMs 进入等功率交叉，保留尾奏/前奏。
		// 只有接缝分析确认“A 最后一小节 = B 第一小节”时才用接缝窗口对齐。
		// 检测窗口用 4 小节（seamMatchMs）判断是否同一段，但实际重叠只取最后一小节（seamBarMs）：
		// 隐藏 B 提前跑得越久，交还 native 时要 seek 的位置越深，缓冲越久，用户会听到“第二首几秒没声音”。
		// 本地 automixEffect 计划：song_a.mix_start/end 是 A 歌曲时间轴，换算成“距曲尾”。
		// tick 是 1s 一次，计划窗口不能卡在 aStart 前后几十毫秒；提前 1.5s 进入，
		// 代价是 A 的尾奏多留 1.5s，换来稳定命中计划。
		// 计划窗口必须覆盖整个交叉段（remain 从大到小）：
		// 严格按手机端计划：A 从 aStart 开始退出、到 aEnd 结束；不做 ±1.5s 的窗口偏移。
		const planEnterRemain = autoPlan ? Math.max(300, dur - autoPlan.aStartMs) : 0;
		// A plan that ends within ~0.7s of the metadata end can lose the race to the
		// host's own early end-of-track switch. Ignore such a late plan and use the
		// standard fade window, which preserves PRE_WINDOW_MS of tail safety.
		const planTailMs = autoPlan ? dur - autoPlan.aEndMs : -Infinity;
		// A smart plan may open only after Strict has already forbidden new audio.
		// Use the usual window then, with the exact same clock/gain/identity gates.
		// Keep the cold window while a level confirmation is armed, even when its
		// receipt just arrived, so that the same tick can consume the fresh receipt.
		const strictStartFloor = strictMode && phase !== "out" && !startingIncoming
			? Math.max(NATIVE_ADVANCE_TAIL_MS + MIN_MIX_OVERLAP_MS, fallbackFadeMs + (strictPosition === undefined || strict!.preparingInitialVolume
				? strict!.prepareDeadlineMs : 0))
			: -Infinity;
		// A smaller interval can fit between two fast scheduler ticks.
		const windowFits = (entry: number) => strictStartFloor === -Infinity || entry > strictStartFloor + FAST_TICK_MS;
		const seamEnterRemain = seamMatch ? dur - seamMatch.aStartMs : 0;
		// A verified match owns both absolute source coordinates. Generic plans,
		// beat nudges and tempo matching must never move B out of analyzed audio.
		const useSeam = phase === "out" || startingIncoming ? !!activeSeam :
			seamAligned && !!seamMatch && windowFits(seamEnterRemain) &&
			remain >= dur - seamMatch.aEndMs + MIN_MIX_OVERLAP_MS;
		if (selection?.repeat && !useSeam) {
			dbgMode = "none";
			if (phase === "out" || startingIncoming) abortTransient("repeat-window-missed");
			S("repeat-window-missed");
			return;
		}
		const useEnginePlan = phase === "out" || startingIncoming
			? activeEnginePlan : !useSeam && !albumBoundary && !!autoPlan && isAutomix && autoPlan.fadeMs >= 1200 &&
				planTailMs >= MIN_AUTOMIX_PLAN_TAIL_MS && windowFits(planEnterRemain);
		// 进入窗口后只保留 0.8s 的最低剩余时间；不再要求 remain 必须大于 fadeMs+300，
		// 否则每次只有约 2.7s 的命中带，预取/拍点判断稍慢就永远错过（“有时候卡不上”）。
		const mixStartRemain = albumBoundary ? 540 : 800;
		const mixEndRemain = albumBoundary ? 640 : useSeam
			? seamEnterRemain
			: useEnginePlan
				? planEnterRemain
				: fadeMs + PRE_WINDOW_MS;
		if (strictMode && phase === "idle" && !startingIncoming &&
			postSeek?.settledRemain !== undefined && postSeek.settledRemain <= mixEndRemain) {
			postSeek.blocked = true;
			suppressPostSeekMix("late-user-seek-plan");
			S("post-seek-native-plan");
			return;
		}
		if (remain >= mixStartRemain && remain <= mixEndRemain + FAST_TICK_LEAD_MS) fastTick = true;
		// Cue at the last beat before entry. Never show a mix for idle playlist prefetch.
		cueingMix = strictMode && phase === "idle" && !fallback && !blocked && !alreadyAttempted &&
			!!nextId && urlCache.has(nextId) && !urlFailed.has(nextId) && getRestoreVolume() > 0 &&
			remain >= mixStartRemain && remain <= mixEndRemain + 900;
		if (
			!fallback &&
			!blocked &&
			!alreadyAttempted &&
			phase !== "out" &&
			!startingIncoming &&
			remain >= mixStartRemain &&
			remain <= mixEndRemain
		) {
			S("automixwin:" + Math.round(remain));
			if (!nextId) {
				// 拿不到下一首 → 退单流等功率淡出
				fallback = true;
				return;
			}
			if (urlFailed.has(nextId)) {
				// B 直链确认取不到（版权/试听/未登录）→ 退单流等功率淡出
				fallback = true;
				return;
			}
			// 直接用提前预取好的缓存（此处不再发请求，避免异步来不及 → 永不触发）
			const bUrl = urlCache.get(nextId) ?? null;
			if (!bUrl) return; // 预取尚未完成；仍有安全余量，下一拍再试
			const restoreVol = getRestoreVolume();
			if (restoreVol === 0) return; // Don't manufacture a transition while really muted.
			// Arm the one-shot scoped receipt near the beat, not one beat ahead.
			// Once armed, consume it as soon as validated; waiting for another beat
			// lets the moving Progress pair outrun the single Volume receipt.
			const pos = (strictSelectionPosition ?? playback.position) / 1000;
			const hasBeat = beatMatch && !!outTrust && Number.isFinite(beatPeriod) && beatPeriod > 0;
			const ph = hasBeat ? (((pos - outTrust!.beatOffset) % beatPeriod) + beatPeriod) % beatPeriod : 0;
			const nearBeat = useSeam || albumBoundary || !hasBeat || (localGridA
				? Math.abs(aBeatPosition - localGridA.nearestMs) <= 70
				: ph <= 0.07 || beatPeriod - ph <= 0.07);
			if (!nearBeat && !(strictMode && strict!.preparingInitialVolume)) return;
			if (strictMode && !strict!.preparingInitialVolume && !strict!.active && opt.wideTempo?.() && localGridA && prewarmEl &&
				("preservesPitch" in prewarmEl || "webkitPreservesPitch" in prewarmEl || "mozPreservesPitch" in prewarmEl) &&
				!useSeam && !albumBoundary && !selection?.repeat && aBeatPosition < localGridA.nearestMs) return;
			if (strictMode && !strict!.active && strictPosition === undefined) {
				// Near-window only; exact current Load/level and the same freshness
				// limits still gate the start. Never substitute a planned clock.
				if (remain <= fallbackFadeMs + strict!.prepareDeadlineMs) return;
				if (!strict!.prepareInitialVolume(track.id, fromAudioId, decision.nativePlaybackId, restoreVol, mixTime())) return;
				strictPosition = strict!.position(track.id, fromAudioId, mixTime(), restoreVol);
				if (strictPosition === undefined) return;
			}
			// An element can play even when the native volume transport disappeared.
			// Do not start B unless A's current gain can be written successfully.
			if (!strictMode && !safeSetVolume(restoreVol)) return;
			// 变速/对齐参数：单曲循环绝不改速率（同一首歌的两份分析可能有 BPM 偏差，
			// 一旦套 rateB 就会变成慢放）；两首歌也只在 BPM 接近、置信度足够时轻微对速。
			const desiredOffsetMs = useEnginePlan && autoPlan &&
				Math.min(Math.max(1200, Math.min(30000, autoPlan.fadeMs)), remain - NATIVE_ADVANCE_TAIL_MS) >= autoPlan.fadeMs - 150
				? autoPlan.bStartMs : 0;
			const localGridB = beatMatch ? (getMeasuredEdgeBeat(nextSeamUrl,"head",desiredOffsetMs,durB,bpmB) ?? readNearMixBeat(nextId, desiredOffsetMs, durB)) : null;
			const inT = localGridB ?? getCachedTempo(`nxt:${nextId}`);
			const inTrust = inT && inT.confidence >= 0.5 ? inT : null;
			let rate = 1;
			let rateA = 1;
			if (!useSeam && !albumBoundary && !selection?.repeat && speedMatch && nextId !== fromAudioId && outTrust && outTrust.confidence >= .5 && inTrust) {
				const candidate = pickMixRate(outTrust.bpm, inTrust.bpm);
				if (Math.abs(candidate - 1) <= .060001) rate = Math.max(.94, Math.min(1.06, candidate));
			}
			startRate = rate;
			startRateA = rateA;
			rateRestored = false;
			dbgRate = rate;
			// Without a verified seam or an optional authored cue, retain the beginning of B.
			let offset = 0;
			// 计划/接缝都是“理想时长”；如果进入窗口偏晚，按实际剩余时间缩短，
			// 保证交叉在曲尾前结束（否则 t 永远到不了 1，native 不会 handover）。
			const desiredFadeMs = useSeam && seamMatch
				? seamMatch.overlapMs
				: useEnginePlan && autoPlan
					? Math.max(1200, Math.min(30000, autoPlan.fadeMs))
					: fadeMs;
			const seamElapsedMs = useSeam && seamMatch ? Math.max(0, dur - remain - seamMatch.aStartMs) : 0;
			const crossFadeMs = albumBoundary ? remain - FAST_TICK_MS : useSeam && seamMatch ? desiredFadeMs - seamElapsedMs :
				Math.min(desiredFadeMs, remain - NATIVE_ADVANCE_TAIL_MS);
			if (crossFadeMs < (albumBoundary ? 500 : MIN_MIX_OVERLAP_MS)) {
				fallback = true;
				return;
			}
			// Do not drag B to a planned later section when the overlap can no longer fit.
			const planFits = useEnginePlan && !!autoPlan && crossFadeMs >= autoPlan.fadeMs - 150;
			if (useSeam && seamMatch) {
				// Coordinates already include decoder origin and edge trims. The
				// late-entry displacement is applied exactly once to both decks.
				offset = (seamMatch.bStartMs + seamElapsedMs) / 1000;
			} else if (planFits && autoPlan) {
				// 计划给出的 B 起始时间（相对 B 曲首）。
				offset = Math.max(0, autoPlan.bStartMs / 1000);
			}
			// The legacy speed setter has no receipt. Leave A untouched in strict
			// mode; B can still align its own source phase and time-stretch.
			nativeRateApplied = !strictMode && speedMatch && Math.abs(rateA - 1) > 0.001
				? ncmControls.setPlaybackRate(rateA) : false;
			const wideCarrier = strictMode && strictPosition !== undefined && opt.wideTempo?.() &&
				speedMatch && !useSeam && !albumBoundary && !selection?.repeat && nextId !== fromAudioId &&
				localGridA && localGridB && Math.min(localGridA.confidence,localGridB.confidence) >= .82 &&
				crossFadeMs >= 6500 && prewarmEl && prewarmForId === nextId && prewarmEl.readyState >= 2
				? prewarmEl : null;
			let wide = false;
			if (wideCarrier && localGridA && localGridB) {
				const candidate = localGridA.bpm / localGridB.bpm;
				const endpoint = Math.min(1.25,Math.max(.75,candidate));
				if (Math.abs(candidate - endpoint) <= 1e-8 && Math.abs(endpoint - 1) > .060001 &&
					enablePitchCorrection(wideCarrier)) {
					const candidateAlignment=alignNearGrids(localGridA,localGridB,strictPosition!,offset*1000,endpoint);
					if(candidateAlignment.accepted) {rate=endpoint; wide=true;}
				}
			}
			// Reserve the full phase-correction window before calculating the speed ramp.
            const plan=vocalTempo(rate,wide,vocalB?.startMs,offset*1000+360,crossFadeMs);
            rate=plan.rate;
            if (rate!==1 && (!prewarmEl || prewarmForId!==nextId || prewarmEl.readyState<2 ||
                 !enablePitchCorrection(prewarmEl))) rate=1;
            if (rate===1) wide=false;
            activeRateDeadline=plan.deadline;
            startRate = dbgRate = rate;
			const effectiveRateA = nativeRateApplied ? rateA : 1;
			startRateA = effectiveRateA;
			// 结构计划决定 B 从哪里进；beatOffset 仅做此起点附近的短距离相位修正，
			// 绝不能把拍点偏移直接当成 B 的结构起播位置。
			beatEntry = undefined;
			if (!useSeam && !albumBoundary && beatMatch && outTrust && inTrust) {
				const align = strictMode ? strict!.align : alignIncomingBeat;
				const alignment = localGridA && localGridB
					? alignNearGrids(localGridA, localGridB, strictPosition ?? playback.position, offset * 1000, rate)
					: align({
					requestedOffsetMs: offset * 1000,
					aPositionMs: strictPosition ?? playback.position,
					aBeatOffsetMs: outTrust.beatOffset * 1000,
					aBpm: outTrust.bpm,
					bBeatOffsetMs: inTrust.beatOffset * 1000,
					bBpm: inTrust.bpm,
					rateA: effectiveRateA,
					rateB: rate,
				});
				if (alignment.accepted) {
					offset = alignment.offsetMs / 1000;
					if (strictMode && Number.isFinite(strictPosition)) {
						const p = 60_000 / outTrust.bpm, q = 60_000 / (inTrust.bpm * rate);
						const cycle = [[1,1],[1,2],[2,1],[2,3],[3,2],[3,4],[4,3]]
							.map(([m,n]) => [m*p,n*q])
							.find(([x,y]) => Number.isFinite(x+y) && Math.min(x,y) > 0 &&
								Math.abs(x-y) <= Math.min(16, Math.min(x,y)*.018));
						if (cycle) beatEntry = { aMs: strictPosition!, bMs: alignment.offsetMs, cycle:cycle[1],rate,nudged:false };
					}
				}
			}
			// 非接缝场景从 B 的 0 秒自然起播：保留前奏，不再为了人声而对齐到歌曲中段。
			targetVol = getRestoreVolume();
			if (strictMode) {
				if (!selection || !Number.isFinite(offset) || offset < 0 ||
					offset * 1000 + crossFadeMs * Math.max(1, rate) >= selection.durationMs - 2000) return;
				// Strict owns a transient mix value, independent of user slider intent.
				if (!strict!.active && !strict!.begin(track.id, fromAudioId, decision.nativePlaybackId, targetVol, mixTime())) return;
				if (wide && (!beatEntry || prewarmEl !== wideCarrier || !currentIncomingToken(incomingEpoch.token()) ||
					!strict!.authorizeWideAuxRate(rate,crossFadeMs,mixTime()))) {
					blocked = true; abortTransient("wide-tempo-not-confirmed"); return;
				}
			}
			activeWideTempo = wide;
			crossNextId = selection?.targetTrackKey ?? nextId;
			nextIssued = false;
			dbgMode = "automix";
			activePlan = autoPlan;
			activeEnginePlan = planFits;
			activeSeam = useSeam ? seamMatch : null;
			activeAlbumBoundary = albumBoundary;
			activeFadeMs = crossFadeMs; // 锁存本轮交叉时长（接缝对齐时用最后一小节长度）
			// 优先接管已预热的 prewarmEl。即使它当前是 paused（Chromium 自动播放策略
			// 在页面加载时拒过 play），也必须在接管处立刻 play，否则 canAdopt=false
			// 会退到窗口期新建 audio，用户听到的就是“卡一下、没有过渡”。
			const canAdopt =
				!!prewarmEl && prewarmForId === nextId && prewarmEl.readyState >= 2;
			if (wide && !canAdopt) { blocked = true; abortTransient("wide-tempo-carrier-lost"); return; }
			const adopted = canAdopt ? tryAdoptPrewarm(nextId, bUrl, rate, offset) : false;
			if (adopted) {
				// tryAdoptPrewarm 已在 seek/play 就绪后通过 lockCrossingStart() 锁存起点。
				return;
			} else if (prewarmEl && prewarmForId === nextId && !prewarmFailed && !prewarmEl.paused && prewarmEl.readyState >= 2) {
				// prewarm 已在播放且数据就绪：等它下一次 tick 接手。
				S("prewarmbuffering");
				return;
			} else {
				// prewarm 不可用（未建 / 被拒 / 已暂停）→ 回退老路径：窗口期新建 + play
				destroyPrewarm();
				startIncoming(bUrl, rate, offset);
			}
			return;
		}

		// —— 交叉段：等功率（A native cos 淡出 / B el sin 淡入），fade 走完主动交还 ——
		if (phase === "out") {
			dbgMode = activeAlbumBoundary ? "album-seam" : isAutomix ? "automix" : "crossfade";
			// 安全阀：B 路没有真正出声（预热元素被 autoplay 策略暂停 / 播放失败）时，
			// 绝不能继续把 native 淡到 0，否则用户听到的是整段静音，误以为“没有自动过渡”。
			if (!el || el.readyState < 2 || el.muted || el.paused ||
				(getBGraph(el) && audioCtx?.state !== "running")) {
				bail();
				return;
			}
			const t = Math.max(0, Math.min(1, (mixTime() - startedAt) / (activeFadeMs || fadeMs)));
			el.playbackRate = incomingRateAt(startRate, t, activeWideTempo, activeRateDeadline);
			rateRestored = Math.abs(el.playbackRate - 1) <= 1e-6;
			// The visual layer uses this same timeline for the mid-fade lyric switch.
			// 第二首歌词由 ams-ui-prefetch-next 提前缓存，真正切歌时直接命中。
			// 优先使用本地引擎可用的音量和 EQ 曲线，不主张与任何商业实现一致。
			// 没有计划曲线时才退回文档的 1-t² / 1-(1-t)² 近似。
			// 两路都必须按同一个交叉进度采样。native position 与隐藏 B 的 currentTime
			// 起点不同，分别采样会让归一化比较两个不同时刻的增益，产生响度跳变。
			const planElapsedMs = t * (activeFadeMs || fadeMs);
			const planAGain = useEnginePlan
				? samplePlanCurve(
					autoPlan?.aVolTimes,
					autoPlan?.aVolValues,
					(autoPlan?.aStartMs ?? 0) + planElapsedMs,
				)
				: null;
			const planBGain = useEnginePlan
				? samplePlanCurve(
					autoPlan?.bVolTimes,
					autoPlan?.bVolValues,
					(autoPlan?.bStartMs ?? 0) + planElapsedMs,
				)
				: null;
			// 两条曲线在交叉中点会同时接近 0.7~0.75，直接相乘会让总响度出现鼓包。
			// 无计划时归一化为等功率；有计划时只处理过响，不放大故意衰减段。
			// Constant-power crossfade. normalizeCrossfadeGains uses a unit-SUM budget
			// (A+B = master), and the engine plan curves are linear too: at midpoint the
			// RMS falls to ~0.14 of 0.2 (-3 dB), heard as volume sag / the auxiliary
			// suddenly too loud. Re-normalise the pair to unit power, then cap the
			// worst-case coherent sum at full scale.
			// normalizeCrossfadeGains already applies equal-power normalization and
			// the coherent-sum ceiling. Do not re-normalize plan curves here: lifting
			// intentional engine dips is what made the auxiliary deck sound too loud.
			// Boundary bridge: retain A through its complete tail, with only a
			// short final de-click ramp. B enters from sample zero during this short
			// boundary window; no metadata tail or intro is skipped.
			const boundaryA = Math.max(0, Math.min(1, (1 - t) * activeFadeMs / 100));
			const boundaryB = t * t * (3 - 2 * t);
			const { a: gainA, b: gainB } = activeAlbumBoundary
				? normalizeCrossfadeGains(t, boundaryA, boundaryB, strictMode ? nativeAmplitude(frozenVol) : frozenVol, activeFadeMs)
				: normalizeCrossfadeGains(t, planAGain, planBGain, strictMode ? nativeAmplitude(frozenVol) : frozenVol, activeFadeMs || fadeMs);
			dbgGainA = gainA * frozenVol; dbgGainB = gainB * frozenVol;
			if (Math.abs(t - lastFactProgress) >= 0.004 || t === 1) emitMixFact("progress", { progress: t });
			const planEq = useEnginePlan && el
				? samplePlanCurve(autoPlan?.bEqTimes, autoPlan?.bEqValues, el.currentTime * 1000)
				: null;
			try {
				if (el.ended || (strictMode && (el.seeking || !Number.isFinite(el.currentTime) || el.currentTime < 0))) {
					abortTransient("aux-ended-or-seeking");
					return;
				}
				const bOutput = gainB * frozenVol;
				const bWas = commanded(el);
				// Lower the path that needs attenuation before raising the other one.
				// This controls our issued gains, not timing internal to the native audio device.
				if (bOutput < bWas) setBLevel(el, bOutput);
				if (strictMode) {
					const aux = el;
					// lastLevel is a gain command budget, not measured output.
					const planned = () => commanded(aux);
					const motion = strict?.observeAux(aux.currentTime * 1000, aux.playbackRate, mixTime(), t >= 1);
					if (!strict?.active || !Number.isFinite(planned()) || planned() > bOutput + 1e-7 || motion === "invalid") {
						abortTransient("aux-motion-or-plan");
						return;
					}
					if (motion !== "moving") {
						// Coalesced progress callbacks can produce one stationary sample. A sustained
						// stall means the auxiliary decoder is not driving the crossfade even though
						// the element reports playing; restore native before A is attenuated to silence.
						if (!auxMotionWaitSince) auxMotionWaitSince = now;
						else if (now - auxMotionWaitSince > 750) {
							abortTransient("aux-clock-stalled");
							return;
						}
						return;
					}
					auxMotionWaitSince = 0;
					rememberAudibleAux(now);
					const result = strict.gain(nativeFadeKnob(frozenVol, gainA), mixTime());
					if (!result || !strict.active || el !== aux) { abortTransient("gain-refused"); return; }
					setBLevel(aux, Math.min(bOutput, result.cap));
					if (!Number.isFinite(planned()) || planned() > result.cap + 1e-7) { abortTransient("aux-gain-cap"); return; }
					const output = !aux.muted && !aux.paused && aux.readyState >= 2 &&
						aux.volume > 0 && planned() > 0 && (!getBGraph(aux) || audioCtx?.state === "running");
					strict.observeAuxOutput(output);
					if (output) rememberAudibleAux(now);
					// A strongly filtered auxiliary exit sounds quieter than the
					// native source at the same commanded level. Make the final
					// 250 ms transparent; do not boost gain to guess at loudness.
					const eqEnd = Math.max(0, 1 - (1 - t) * (activeFadeMs || fadeMs) / 250);
					// The public mixer may shape a same-origin incoming deck without
                    // touching the outgoing native stream or coloring a verified seam.
                    const shaped = !!getBGraph(aux) && isAutomix && !activeSeam && !activeAlbumBoundary;
                    const open = Math.min(1, t / .42);
                    const localCutoff = shaped ? 1800 * Math.pow(20000/1800, open*open*(3-2*open)) : 20000;
                    const cutoff = Number.isFinite(planEq) ? planEq! : localCutoff;
					setBLowpass(aux, cutoff + (20000 - cutoff) * eqEnd * eqEnd * (3 - 2 * eqEnd));
					if (t < 1 || !result.zero) return;
				} else if (!safeSetVolume(Math.min(1, gainA * frozenVol), true)) {
					abortTransient("legacy-fade-gain-failed");
					return;
				}
				if (!strictMode && el) {
					el.muted = false;
					if (bOutput >= bWas) setBLevel(el, bOutput);
					// EQ：有真实计划时用计划 EQ 曲线（B 低通 500→20k），否则按 500ms 扫频。
					const eqT = Math.min(1, (mixTime() - startedAt) / 500);
					setBLowpass(el, planEq ?? 500 * Math.pow(40, eqT));
					// The shared envelope above already set the incoming speed.
				}
			} catch {
				bail();
				return;
			}
			if (t >= 1 && !nextIssued && track.id === lastTrackId) {
				// 交叉完成：让 native 切到 B。这里必须先把 native 速率恢复 1.0：
				// B 的隐藏 el 在交叉段用 rateB 已把节奏对齐，native 接管时若继承
				// rateB，会先以慢速起播、cleanup 再拉回 1.0，听感就是“顿一下再回来”。
				try {
					if (nativeRateApplied) {
						ncmControls.setPlaybackRate(1);
						nativeRateApplied = false;
					}
				} catch {
					/* 忽略 */
				}
				if (!currentIncomingToken(incomingEpoch.token())) {
					bail();
					return;
				}
				// The successful final gain write above already set A to zero. Avoid a
				// duplicate native IPC just before handing playback back to the host.
				if (strictMode) {
					if (!strict || !el || !selection || !strict.cut(crossNextId,
						selection.targetId, selection.durationMs, el.currentTime * 1000, mixTime(), selection.repeat)) {
						abortTransient("cut-refused");
						return;
					}
					// Cover handover: the outgoing native deck is already confirmed silent
					// (strict.gain reserved nothing, confirmed 0). Keep the auxiliary deck
					// audible while the host loads and seeks the muted target; muting it
					// here was the audible gap at every handover.
					setBLevel(el, frozenVol > 0 ? frozenVol : getRestoreVolume());
					setPhase("handover");
					finishStrictCut(mixTime());
					return;
				} else publishHandoverClock(String(crossNextId));
				if (!advanceNativeTrack(String(track.id), crossNextId, decision.nativePlaybackId)) abortTransient("advance-dispatch");
			}
			return;
		}
		S("end:" + Math.round(remain));
	}

	function hiddenMixActive() {
		return phase !== "idle" || startingIncoming || handingOver || fallbackFading ||
			nativeGainNeedsRestore || !!strict?.active;
	}

	function abortForSchedulerGap(now: number, reason = "scheduler-gap") {
		const strictPreCut = !!strict?.active && !strict.crossing;
		const preferred = getRestoreVolume();
		abortTransient(reason);
		// Strict release refuses a stale Volume receipt by design. On an emergency
		// watchdog abort, restore the user's master explicitly if A was still ours.
		if (strictPreCut) safeSetVolume(preferred);
		lastTickTime = null;
		lastSeenPos = null;
		seekCooldownUntil = now + SEEK_COOLDOWN_MS;
	}

	function scheduleTick() {
		if (stopped || !ownsHostGain() || suspended || scheduledTick !== undefined) return;
		if (document.hidden) {
			// Hidden pages clamp setTimeout; use a coarse safety watchdog only while a
			// transition is live. Native progress/volume events drive normal hidden ticks.
			if (!hiddenMixActive()) return;
			scheduledTick = window.setTimeout(runHiddenWatchdog, HIDDEN_WATCHDOG_MS);
			return;
		}
		scheduledTick = window.setTimeout(runTick, coverFadeAt > 0 ? 10 : fastTick ? FAST_TICK_MS : NORMAL_TICK_MS);
	}

	function executeTick(background: boolean) {
		if (runningTick) return;
		runningTick = true;
		try {
			const now = mixTime();
			const elapsed = lastTickTime === null ? 0 : now - lastTickTime;
			if (elapsed < 0 || elapsed > SCHEDULER_GAP_MS) {
				if (hiddenMixActive()) {
					abortForSchedulerGap(now, "scheduler-gap");
					return;
				}
				lastSeenPos = null;
				seekCooldownUntil = now + SEEK_COOLDOWN_MS;
			}
			lastTickTime = now;
			tick();
		} catch {
			abortTransient("tick-exception");
		} finally {
			runningTick = false;
			syncMixState();
			scheduleTick();
		}
	}

	function runTick() {
		scheduledTick = undefined;
		if (!ownsHostGain() && strict?.active) { abortTransient("owner-lost"); return; }
		if (stopped || !ownsHostGain() || suspended) return;
		if (document.hidden) {
			lastTickTime = null;
			lastSeenPos = null;
			scheduleTick();
			return;
		}
		executeTick(false);
	}

	let releasingLostOwner = false;
	function guardLostHiddenOwner() {
		if (ownsHostGain() || !strict?.active) return false;
		if (releasingLostOwner) return true;
		releasingLostOwner = true;
		try {
			clearScheduledTick();
			abortTransient("owner-lost");
		} finally {
			releasingLostOwner = false;
		}
		return true;
	}

	function runHiddenTick() {
		if (stopped || suspended || !document.hidden || guardLostHiddenOwner() || !ownsHostGain()) return;
		executeTick(true);
	}

	function runHiddenWatchdog() {
		scheduledTick = undefined;
		if (stopped || suspended || guardLostHiddenOwner() || !ownsHostGain()) return;
		if (!document.hidden) {
			lastTickTime = null;
			lastSeenPos = null;
			scheduleTick();
			return;
		}
		try {
			const now = mixTime();
			const clock = (window as Window & { __AMS_NATIVE_CLOCK__?: { progress?: { at?: number } } }).__AMS_NATIVE_CLOCK__;
			const progressAt = clock?.progress?.at;
			const stale = typeof progressAt !== "number" || !Number.isFinite(progressAt) ||
				now - progressAt > HIDDEN_PROGRESS_STALE_MS;
			if (hiddenMixActive() && stale) abortForSchedulerGap(now, "hidden-progress-stale");
		} catch {
			abortTransient("watchdog-exception");
		} finally {
			syncMixState();
			scheduleTick();
		}
	}

	function onStrictPrepared() {
		// In the hidden player the same raw Volume callback already drives a
		// native tick. On the foreground consume a one-shot receipt immediately.
		if (stopped || !ownsHostGain() || suspended || document.hidden) return;
		// Don't reenter the native Volume callback. Re-evaluate on the next
		// turn even if the regular foreground timer would wait 40 ms.
		clearScheduledTick();
		scheduledTick = window.setTimeout(runTick, 0);
	}
	function onNativeMixTick() {
		if (document.hidden) runHiddenTick();
	}

	function clearScheduledTick() {
		if (scheduledTick !== undefined) {
			window.clearTimeout(scheduledTick);
			scheduledTick = undefined;
		}
	}

	function clearScheduledGainRestore() {
		if (scheduledGainRestore !== undefined) {
			window.clearTimeout(scheduledGainRestore);
			scheduledGainRestore = undefined;
		}
	}

	function scheduleHiddenGainRestore() {
		if (stopped || !suspended || !ownsHostGain() || !nativeGainNeedsRestore ||
			scheduledGainRestore !== undefined || hiddenGainRestoreAttempts >= MAX_HIDDEN_GAIN_RESTORE_ATTEMPTS) return;
		scheduledGainRestore = window.setTimeout(retryHiddenGainRestore, Math.max(10, gainRetryAfter - mixTime()));
	}

	function retryHiddenGainRestore() {
		scheduledGainRestore = undefined;
		if (stopped || !suspended || !ownsHostGain() || !nativeGainNeedsRestore) return;
		if (mixTime() >= gainRetryAfter) {
			hiddenGainRestoreAttempts++;
			if (safeSetVolume(getRestoreVolume())) return;
		}
		scheduleHiddenGainRestore();
	}

	function suspendPlaybackMix() {
		if (suspended) return;
		suspended = true;
		clearScheduledTick();
		lastTickTime = null;
		lastSeenPos = null;
		abortTransient("pagehide");
		// pagehide means the document is actually going away. Keep only the bounded
		// native gain restore; a merely hidden/minimized window stays live.
		scheduleHiddenGainRestore();
		syncMixState();
	}

	function resumePlaybackMix() {
		if (stopped || !suspended) return;
		clearScheduledGainRestore();
		hiddenGainRestoreAttempts = 0;
		suspended = false;
		lastTickTime = null;
		lastSeenPos = null;
		scheduleTick();
		syncMixState();
	}

	function onVisibilityChange() {
		clearScheduledTick();
		lastTickTime = null;
		lastSeenPos = null;
		if (!stopped && !suspended && document.hidden && guardLostHiddenOwner()) return;
		if (!stopped && ownsHostGain() && !suspended) scheduleTick();
		syncMixState();
	}
	document.addEventListener("visibilitychange", onVisibilityChange);
	window.addEventListener(NATIVE_MIX_TICK_EVENT, onNativeMixTick);
	window.addEventListener("ams-native-ended", onNativeEnded);
	window.addEventListener("pagehide", suspendPlaybackMix);
	window.addEventListener("pageshow", resumePlaybackMix);
	scheduleTick();

	return () => {
		if (stopped) return;
		stopped = true;
		clearScheduledTick();
		clearScheduledGainRestore();
		document.removeEventListener("visibilitychange", onVisibilityChange);
		window.removeEventListener(NATIVE_MIX_TICK_EVENT, onNativeMixTick);
		window.removeEventListener("ams-native-ended", onNativeEnded);
		cancelEndRecovery();
		window.removeEventListener("pagehide", suspendPlaybackMix);
		window.removeEventListener("pageshow", resumePlaybackMix);
		window.removeEventListener("pointerdown", unlockAudio, { capture: true });
		window.removeEventListener("keydown", unlockAudio, { capture: true });
		abortTransient("dispose");
		moduleEnabled = false;
		started = false;
		emitMixFact("dispose");
		syncMixState(); // publish the final idle snapshot while this owner is still current
		if (ownerWindow.__AMS_MIX_CANCEL__ === cancelMixForUser) delete ownerWindow.__AMS_MIX_CANCEL__;
		if (ownsHostGain()) {
			delete ownerWindow.__AMS_SHELL_GAIN_OWNER__;
			delete ownerWindow.__AMS_SHELL_AUDIO_OWNER__;
		}
		const ctx = audioCtx;
		audioCtx = null;
		try { void ctx?.close().catch(() => {}); } catch { /* host already closed the context */ }
	};
}

