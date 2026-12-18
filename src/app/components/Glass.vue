<script setup lang="ts">
// 全窗只在封面变化时取色、烘焙模糊纹理。悬浮面板和工具栏读取短半径的背景模糊。
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { useNCMStore } from "../../ncm/store";
import { ncmApi } from "../../ncm/api";
import { useSettings } from "../theme";

const { settings } = useSettings();

const props = defineProps<{
	/** 表面类型：panel 面板（默认）/ bar 工具条 / content 全窗背景 */
	variant?: "panel" | "bar" | "content";
	/** Opt-in: only the real navigation sidebar has a local pulse layer. */
	railBeat?: boolean;
}>();

const ncm = useNCMStore();
// 烘焙源图尺寸：256px 足够保留封面的色彩层次（明暗/色块过渡）
const SRC_SIZE = 256;
// 烘焙画布尺寸：192px。
// 【打磨】之前用 64px，放大到 1059px 后只剩一团色块，专辑结构全被抹平（用户：
// “背景图非常糊、非常奇怪”）。192px + 真正的 canvas 高斯模糊，能在“足够虚”
// 和“还能看出封面结构”之间取平衡；且模糊是一次性烘焙，不是 CSS filter，
// 不会每帧重算。
const BAKE_SIZE = 192;
// 在 192px 画布上模糊 14px，放大到全窗约等于 77px，接近 Apple Music 的观感
const BAKE_BLUR_PX = 14;
// 饱和度：Apple 的 vibrancy 会把底图饱和度拉高，避免糊成灰
const BAKE_SAT = 1.7;

const source = computed(() => ncmApi.cover(ncm.track?.cover ?? "", SRC_SIZE));
type Artwork = { dominant: string; vivid: string; baked: string; source: string };
const artwork = ref<Artwork | null>(null);
const previousArtwork = ref<Artwork | null>(null);
let artworkFade: Animation | undefined;
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

// 鼓点能量由 bncm 的 AudioBeatContext 写入 window.__AMS_BEAT__（0~1）。
// 整窗只做很轻的缩放+发光，避免变成“闪屏”。
// 关键：beat 不能是 ref。每帧改 ref 会让整个 Glass 组件重渲染，60fps 下
// 会把内容区所有 slot/VNode 全部 diff 一遍，第二首鼓点密集时整壳卡死。
// 这里改成普通变量 + 直接写两个叶子节点的 style，不进入 Vue 响应式系统。
let beatRaf = 0;
let beatObserver: MutationObserver | undefined;
let beatCovered = false;
let lastBeatStyle = -1;
let lastGlowOpacity = -1;
let lastBaseGlow = -1;
let lastRailGlow = -1;
let railGlowEl: HTMLElement | null = null;
let lyricViewEl: HTMLElement | null = null;
let lyricBgEl: HTMLElement | null = null;
const bgLayerRef = ref<HTMLElement | null>(null);
const glowLayerRef = ref<HTMLElement | null>(null);
const baseGlowRef = ref<HTMLElement | null>(null);
let lastPaintAt = -Infinity;
// Preferences generally stay fixed for thousands of frames. Read/normalize
// them once per actual change, while continuing to sample beat at the same cadence.
const shellBeatPrefs = computed(() => {
	const strength = settings.beatStrength;
	return {
		power: Number.isFinite(strength) ? Math.max(0, Math.min(100, strength)) / 100 : 0,
		animate: !settings.reduceMotion && settings.perfMode !== "low",
		motion: settings.beatMotion,
		glow: settings.beatGlow,
		maskGlow: settings.beatMaskGlow,
	};
});
function beatTick(now: number) {
	beatRaf = requestAnimationFrame(beatTick);
	if (now - lastPaintAt < 1000 / 60 - 0.5) return;
	lastPaintAt = now;
	// Lyrics can mount after the body class change. Stop painting the covered Shell.
	if (!beatCovered && document.body.classList.contains("ams-lyric-covered")) {
		syncCoveredBeat();
		if (beatCovered) return;
	}
	const v = document.hidden ? 0 : Number((window as any).__AMS_BEAT__ || 0);
	const beatValue = Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
	const prefs = shellBeatPrefs.value;
	const animate = prefs.animate && !reducedMotion.matches;
	const motion = animate && prefs.motion;
	const glowOn = animate && prefs.glow;
	const maskGlowOn = animate && prefs.maskGlow;
	const settledAtZero = lastBeatStyle === 0 && lastBaseGlow === 0 && lastGlowOpacity === 0 && lastRailGlow <= 0;
	if (settledAtZero) {
		if (!motion && !glowOn && !maskGlowOn) {
			cancelAnimationFrame(beatRaf);
			beatRaf = 0;
			return;
		}
		// Pause, visibility and zero parts of the same envelope: the current
		// layers already match their neutral output. Keep polling the source so
		// the first nonzero frame is still painted at the original timestamp.
		if (beatValue === 0) return;
	}
	const power = prefs.power;
	// Preserve the exact soft-knee and thresholds for every nonzero sample.
	const d2 = beatValue * beatValue;
	const shape = (1.0324 * d2) / (d2 + .0324);
	const zoom = motion ? shape * (.0243 * power / (.35 + power)) : 0;
	const glowDrive = glowOn ? shape * (1.12 * power / (.40 + power)) : 0;
	const haloDrive = maskGlowOn ? (2.4 * beatValue * power / (1 + 1.4 * beatValue)) * (1 - .55 * glowDrive) : 0;
	const next = Math.round(zoom * 10000) / 10000;
	if (next !== lastBeatStyle) {
		lastBeatStyle = next;
		const transform = next > 0 ? `scale(${(1 + next).toFixed(4)})` : "scale(1)";
		const bg = bgLayerRef.value;
		if (bg) {
			// 只在值变化时写，避免每帧无意义地触发样式重算。
			if (bg.style.transform !== transform) bg.style.transform = transform;
		}
		// 缓存 #amll-view 根节点：歌词页未打开时不每帧从 document 全量查询。
		if (!lyricViewEl || !lyricViewEl.isConnected) {
			lyricViewEl = document.getElementById("amll-view");
			lyricBgEl = null;
		}
		if (lyricViewEl) {
			if (!lyricBgEl || !lyricBgEl.isConnected) {
				lyricBgEl = lyricViewEl.querySelector(".amll-background-render-wrapper") as HTMLElement | null;
			}
			// Current AMLL owns its own mesh and scene. Keep the bridge only for legacy pairs.
			if (lyricBgEl && !lyricBgEl.hasAttribute("data-amll-beat-paint")) {
				if (lyricBgEl.style.transform !== transform) lyricBgEl.style.transform = transform;
				const bgGlow = glowOn ? String((1 + beatValue * power * 0.6).toFixed(3)) : "1";
				const maskGlow = maskGlowOn ? String(Math.min(0.8, beatValue * power * 1.2)) : "0";
				if (lyricBgEl.style.getPropertyValue("--ams-lyric-bg-glow") !== bgGlow)
					lyricBgEl.style.setProperty("--ams-lyric-bg-glow", bgGlow);
				if (lyricBgEl.style.getPropertyValue("--ams-lyric-mask-glow") !== maskGlow)
					lyricBgEl.style.setProperty("--ams-lyric-mask-glow", maskGlow);
			}
		}
	}
	const baseGlow = baseGlowRef.value;
	const nextBaseGlow = glowDrive >= .002 ? Math.round(glowDrive * 1000) / 1000 : 0;
	if (baseGlow && nextBaseGlow !== lastBaseGlow && (nextBaseGlow === 0 || Math.abs(nextBaseGlow - lastBaseGlow) >= 0.004)) {
		baseGlow.style.opacity = String(nextBaseGlow);
		lastBaseGlow = nextBaseGlow;
	}
	const glow = glowLayerRef.value;
	const nextGlow = haloDrive >= .002 ? Math.round(haloDrive * 1000) / 1000 : 0;
	if (glow && nextGlow !== lastGlowOpacity && (nextGlow === 0 || Math.abs(nextGlow - lastGlowOpacity) >= 0.004)) {
		glow.style.opacity = String(nextGlow);
		lastGlowOpacity = nextGlow;
	}
	// Only the sidebar gets a direct copy of the ambient pulse. Its dense
	// material attenuates the shared backdrop; don't change the resting tint.
	const railSignal = Math.max(glowDrive, .78 * haloDrive);
	const railNext = railSignal > .001 ? Math.round(385 * railSignal / (.18 + railSignal)) / 1000 : 0;
	if (railNext !== lastRailGlow && (railNext === 0 || Math.abs(railNext - lastRailGlow) >= .004)) {
		if (!railGlowEl?.isConnected && railNext > 0) {
			railGlowEl = bgLayerRef.value?.closest("#amshell-root")
				?.querySelector<HTMLElement>(".ams-sidebar .am-glass-rail-beat") ?? null;
		}
		if (railGlowEl) {
			railGlowEl.style.opacity = String(railNext);
			lastRailGlow = railNext;
		} else if (railNext === 0) {
			lastRailGlow = 0;
		}
	}
}
function syncCoveredBeat() {
	// The completed, opaque lyrics page paints its own modern AMLL scene.
	// Keep Shell motion running throughout both page transitions or on legacy AMLL.
	const body = document.body.classList;
	const covered = body.contains("amll-lyric-page-open") && body.contains("ams-lyric-covered") &&
		!body.contains("ams-lyric-sliding") &&
		document.getElementById("amll-view")?.querySelector(".amll-background-render-wrapper[data-amll-beat-paint]") != null;
	if (covered === beatCovered) return;
	beatCovered = covered;
	if (covered) {
		cancelAnimationFrame(beatRaf);
		beatRaf = 0;
	} else wakeBeat();
}
onMounted(() => {
	if (props.variant === "content") {
		reducedMotion.addEventListener("change", wakeBeat);
		beatObserver = new MutationObserver(syncCoveredBeat);
		// The UI switches coverage atomically with classes; body childList also
		// catches removal of a top-level lyric view during teardown.
		beatObserver.observe(document.body, { attributes: true, attributeFilter: ["class"], childList: true });
		syncCoveredBeat();
		wakeBeat();
	}
});
function wakeBeat() {
	lastBeatStyle = lastGlowOpacity = lastBaseGlow = lastRailGlow = -1;
	if (props.variant === "content" && !beatCovered && beatRaf === 0) beatRaf = requestAnimationFrame(beatTick);
}
watch(
	() => [settings.beatMotion, settings.beatGlow, settings.beatMaskGlow, settings.beatStrength, settings.reduceMotion, settings.perfMode],
	wakeBeat,
);
onUnmounted(() => {
	reducedMotion.removeEventListener("change", wakeBeat);
	beatObserver?.disconnect();
	cancelAnimationFrame(beatRaf);
	coverMemo.clear();
	if (railGlowEl) railGlowEl.style.opacity = "0";
	railGlowEl = null;
	artworkFade?.cancel();
	++bakeSeq;
});

let bakeSeq = 0;
type BakedCover = Pick<Artwork, "dominant" | "vivid" | "baked">;
const coverMemo = new Map<string, { cover: BakedCover; at: number }>();
const COVER_MEMO_TTL = 120_000;
const MAX_COVER_MEMO_ENTRIES = 4;
const MAX_COVER_MEMO_CHARS = 160_000;
function recalledCover(url: string): BakedCover | undefined {
	const hit = coverMemo.get(url);
	if (!hit) return undefined;
	coverMemo.delete(url);
	if (performance.now() - hit.at > COVER_MEMO_TTL) return undefined;
	coverMemo.set(url, hit);
	return hit.cover;
}
function rememberCover(url: string, cover: BakedCover) {
	if (cover.baked.length > MAX_COVER_MEMO_CHARS) return;
	coverMemo.set(url, { cover, at: performance.now() });
	let units = 0;
	for (const { cover: item } of coverMemo.values()) units += item.baked.length;
	while (coverMemo.size > MAX_COVER_MEMO_ENTRIES || units > MAX_COVER_MEMO_CHARS) {
		const oldest = coverMemo.keys().next().value;
		if (oldest == null) break;
		units -= coverMemo.get(oldest)!.cover.baked.length;
		coverMemo.delete(oldest);
	}
}

function parseRgb(s: string): [number, number, number] {
	const m = s.match(/(\d+)[,\s]+(\d+)[,\s]+(\d+)/);
	return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [26, 26, 29];
}

// Reuse one confirmed 8×8 palette for the room and its two rails.
// Same OKLab hue and chroma, staggered lightness: no independent grey overlay.
// The two rail layers still Gaussian-blur the same pictorial underlay.
function publishRoomMaterial(k: Artwork | null) {
	const root = document.getElementById("amshell-root");
	if (!root) return;
	const tokens = [
		"--ams-beat-ink", "--am-room-art-dark", "--am-room-art-light",
		"--am-rail-art-light-r", "--am-rail-art-light-g", "--am-rail-art-light-b",
		"--am-rail-art-dark-r", "--am-rail-art-dark-g", "--am-rail-art-dark-b",
	];
	if (!k) {
		tokens.forEach((token) => root.style.removeProperty(token));
		root.removeAttribute("data-art-tint");
		return;
	}
	const dominant = parseRgb(k.dominant);
	const vivid = parseRgb(k.vivid || k.dominant);
	const [Ld, ad, bd] = rgbToOklab(dominant[0], dominant[1], dominant[2]);
	const [Lv, av, bv] = rgbToOklab(vivid[0], vivid[1], vivid[2]);
	// Preserve the original pigment input for the beat envelope. Use the same
	// softened hue across the room and both structural rails.
	const mixL = 0.68 * Lv + 0.32 * Ld;
	const mixA = 0.68 * av + 0.32 * ad;
	const mixB = 0.68 * bv + 0.32 * bd;
	const chroma = Math.hypot(mixA, mixB);
	const makeTint = (targetL: number, chromaScale: number, chromaCap: number): [number, number, number] => {
		const targetC = Math.min(chroma * chromaScale, chromaCap);
		const kC = chroma > 1e-4 ? targetC / chroma : 0;
		return oklabToRgb(targetL, mixA * kC, mixB * kC);
	};
	const clamp = (v: number, low: number, high: number) => Math.max(low, Math.min(high, v));
	const darkL = clamp(.330 + (mixL - .55) * .108, .298, .359);
	const lightL = clamp(.955 + (mixL - .52) * .035, .942, .970);
	const dark = makeTint(darkL - .048, .33, .037);
	const light = makeTint(lightL - .046, .30, .023);
	const roomDark = makeTint(darkL, .33, .037);
	const roomLight = makeTint(lightL, .30, .023);
	// Expose a washed room color rather than a flat opaque sheet. It leaves the
	// rendered cover field and Gaussian texture underneath at rest and on beat.
	root.style.setProperty("--am-room-art-dark", "rgba(" + roomDark.join(", ") + ", .855)");
	root.style.setProperty("--am-room-art-light", "rgba(" + roomLight.join(", ") + ", .962)");
	const publish = (suffix: string, rgb: [number, number, number]) => {
		root.style.setProperty(`--am-rail-art-${suffix}-r`, String(rgb[0]));
		root.style.setProperty(`--am-rail-art-${suffix}-g`, String(rgb[1]));
		root.style.setProperty(`--am-rail-art-${suffix}-b`, String(rgb[2]));
	};
	// Bounded pigment from the already decoded album. Feed both players
	// without another texture, canvas read or per-frame color recalculation.
	root.style.setProperty("--ams-beat-ink", makeTint(.69, .93, .115).join(","));
	publish("light", light);
	publish("dark", dark);
	root.setAttribute("data-art-tint", "ready");
}

function srgbToLinear(v: number): number {
	const x = Math.min(1, Math.max(0, v / 255));
	return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
}
function linearToSrgb(v: number): number {
	const x = Math.min(1, Math.max(0, v));
	return Math.round(255 * (x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055));
}
function rgbToOklab(r: number, g: number, b: number): [number, number, number] {
	const lr = srgbToLinear(r), lg = srgbToLinear(g), lb = srgbToLinear(b);
	const l = 0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb;
	const m = 0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb;
	const s = 0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb;
	const l_ = Math.cbrt(l), m_ = Math.cbrt(m), s_ = Math.cbrt(s);
	return [
		0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_,
		1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_,
		0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_,
	];
}
function oklabToRgb(L: number, A: number, B: number): [number, number, number] {
	const l_ = L + 0.3963377774 * A + 0.2158037573 * B;
	const m_ = L - 0.1055613458 * A - 0.0638541728 * B;
	const s_ = L - 0.0894841775 * A - 1.291485548 * B;
	const l = l_ * l_ * l_, m = m_ * m_ * m_, s = s_ * s_ * s_;
	return [
		linearToSrgb(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
		linearToSrgb(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
		linearToSrgb(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
	];
}
/** 用 OKLab 插值生成多段渐变停靠点，绕过 Chrome 91 不支持 `in oklab` 的限制。 */
function oklabStops(
	c1: [number, number, number],
	c2: [number, number, number],
	a1: number,
	a2: number,
	steps = 18,
): string {
	const [L1, A1, B1] = rgbToOklab(c1[0], c1[1], c1[2]);
	const [L2, A2, B2] = rgbToOklab(c2[0], c2[1], c2[2]);
	const out: string[] = [];
	for (let i = 0; i < steps; i++) {
		const t = i / (steps - 1);
		const rgb = oklabToRgb(L1 + (L2 - L1) * t, A1 + (A2 - A1) * t, B1 + (B2 - B1) * t);
		const a = a1 + (a2 - a1) * t;
		out.push(`rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${a.toFixed(3)}) ${(t * 100).toFixed(2)}%`);
	}
	return out.join(", ");
}

/** 内容区底色：专辑色柔和径向渐变（不是可辨认的照片）。
 * Apple Music 的库视图背景是“低频色彩场”，不是把封面糊上去。 */
function artworkStyle(cover: Artwork) {
	const base = parseRgb(cover.dominant);
	const [r, g, b] = parseRgb(cover.vivid);
	const soften = (channel: number) => Math.round(24 + (channel - 24) * 0.65);
	const accent: [number, number, number] = [soften(r), soften(g), soften(b)];
	return {
		backgroundColor: `rgb(${base.map((channel) => Math.round(12 + channel * 0.2)).join(", ")})`,
		backgroundImage: [
			`radial-gradient(82% 60% at 19% 0%, ${oklabStops(accent, base, 0.46, 0)})`,
			`radial-gradient(72% 85% at 92% 96%, ${oklabStops(base, accent, 0.23, 0)})`,
		].join(", "),
	};
}
// The outgoing layer can render again as the incoming layer settles. Reuse
// its exact gradients without retaining covers after both reactive refs release them.
const artworkStyles = new WeakMap<Artwork, {
	dominant: string; vivid: string; style: ReturnType<typeof artworkStyle>;
}>();
function styleForArtwork(cover: Artwork) {
	const hit = artworkStyles.get(cover);
	if (hit && hit.dominant === cover.dominant && hit.vivid === cover.vivid) return hit.style;
	const style = artworkStyle(cover);
	artworkStyles.set(cover, { dominant: cover.dominant, vivid: cover.vivid, style });
	return style;
}
const artworkLayers = computed(() => {
	const covers = [artwork.value, previousArtwork.value].filter((cover): cover is Artwork => cover !== null);
	return covers.map((cover) => ({ ...cover, style: styleForArtwork(cover) }));
});

function liftColor(r: number, g: number, b: number) {
	const max = Math.max(r, g, b) / 255;
	const min = Math.min(r, g, b) / 255;
	const l = (max + min) / 2;
	// 亮度地板 0.17：低于这个值就往白里混，避免"黑上加黑"
	const L = Math.max(l, 0.17);
	if (l >= 0.17) return `rgb(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)})`;
	const k = (L - l) / (1 - l);
	const mix = (c: number) => Math.round(c + (255 - c) * k);
	return `rgb(${mix(r)}, ${mix(g)}, ${mix(b)})`;
}

/**
 * 一次加载同时做两件事：
 * 1) 8×8 采样得到平均底色和饱和度加权的主色；
 * 2) 在小画布上模糊、调色，输出静态纹理。
 * 返回 null 表示失败，调用方保留上一张。
 */
async function bakeAndAnalyze(
	url: string,
	isCurrent: () => boolean,
): Promise<BakedCover | null> {
	const img = new Image();
	img.crossOrigin = "anonymous";
	img.src = url;
	await img.decode();
	// A slow source which lost ownership may finish decoding, but needn't bake.
	if (!isCurrent()) return null;

	// —— 1) 平均色（8×8） ——
	const c8 = document.createElement("canvas");
	c8.width = 8;
	c8.height = 8;
	const x8 = c8.getContext("2d");
	if (!x8) return null;
	x8.drawImage(img, 0, 0, 8, 8);
	const d8 = x8.getImageData(0, 0, 8, 8).data;
	let r = 0;
	let g = 0;
	let b = 0;
	// 给成片的高饱和色更高权重，减少小块亮色对整窗色调的影响。
	let vr = 0;
	let vg = 0;
	let vb = 0;
	let vividWeight = 0;
	for (let i = 0; i < d8.length; i += 4) {
		const pr = d8[i];
		const pg = d8[i + 1];
		const pb = d8[i + 2];
		r += pr;
		g += pg;
		b += pb;
		const mx = Math.max(pr, pg, pb);
		const mn = Math.min(pr, pg, pb);
		// 饱和度高 + 亮度不低的点更像“专辑主色”
		const weight = ((mx - mn) / 255) ** 2 * (0.35 + (mx / 255) * 0.65);
		vividWeight += weight;
		vr += pr * weight;
		vg += pg * weight;
		vb += pb * weight;
	}
	const n = d8.length / 4;
	r /= n;
	g /= n;
	b /= n;
	const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
	// 深色封面把烘焙图提亮，让纹理还能看见；正常封面保持原样
	const lift = lum < 0.12 ? 2.1 : lum < 0.2 ? 1.4 : 1;

	// —— 2) 烘焙模糊位图（192×192，真高斯模糊） ——
	const c = document.createElement("canvas");
	c.width = BAKE_SIZE;
	c.height = BAKE_SIZE;
	const ctx = c.getContext("2d");
	if (!ctx) return null;
	ctx.imageSmoothingEnabled = true;
	ctx.imageSmoothingQuality = "high";
	// 超画幅绘制（pad）：模糊会把边缘往外“拉”，如果刚好画满画布，四边会出现
	// 透明渐隐（放大后就是一圈黑边）。把图画出画布 2×模糊半径，边缘就被填满。
	const pad = BAKE_BLUR_PX * 2;
	try {
		ctx.filter = `blur(${BAKE_BLUR_PX}px)`;
	} catch {
		/* CEF 不支持 ctx.filter 时退化为“缩小再放大”的平滑模糊 */
	}
	ctx.drawImage(img, -pad, -pad, BAKE_SIZE + pad * 2, BAKE_SIZE + pad * 2);
	ctx.filter = "none";

	// 像素级 saturate + brightness（避免再挂 CSS filter）
	const px = ctx.getImageData(0, 0, BAKE_SIZE, BAKE_SIZE);
	const data = px.data;
	for (let i = 0; i < data.length; i += 4) {
		let pr = data[i];
		let pg = data[i + 1];
		let pb = data[i + 2];
		// 亮度补偿
		if (lift !== 1) {
			pr = Math.min(255, pr * lift);
			pg = Math.min(255, pg * lift);
			pb = Math.min(255, pb * lift);
		}
		// 饱和度（围绕亮度做线性插值）
		if (BAKE_SAT !== 1) {
			const l = 0.2126 * pr + 0.7152 * pg + 0.0722 * pb;
			pr = Math.max(0, Math.min(255, l + (pr - l) * BAKE_SAT));
			pg = Math.max(0, Math.min(255, l + (pg - l) * BAKE_SAT));
			pb = Math.max(0, Math.min(255, l + (pb - l) * BAKE_SAT));
		}
		data[i] = pr;
		data[i + 1] = pg;
		data[i + 2] = pb;
	}
	ctx.putImageData(px, 0, 0);

	const dominant = liftColor(r, g, b);
	const vivid = vividWeight > 0
		? liftColor(vr / vividWeight, vg / vividWeight, vb / vividWeight)
		: dominant;
	return { dominant, vivid, baked: c.toDataURL("image/jpeg", 0.92) };
}

watch(
	source,
	(v) => {
		// Only the full-window content layer uses baked artwork. Panels/bars use native backdrop blur.
		if (props.variant !== "content") return;
		const seq = ++bakeSeq;
		if (!v) {
			coverMemo.clear();
			artwork.value = previousArtwork.value = null;
			publishRoomMaterial(null);
			return;
		}
		if (v === artwork.value?.source) return;
		void (async () => {
			try {
				const memo = recalledCover(v);
				const res = memo ?? await bakeAndAnalyze(v, () => seq === bakeSeq);
				if (!res || seq !== bakeSeq) return;
				if (!memo) rememberCover(v, res);
				previousArtwork.value = settings.reduceMotion || reducedMotion.matches ? null : artwork.value;
				artwork.value = { ...res, source: v };
				publishRoomMaterial(artwork.value);
			} catch {
				/* 取色/烘焙失败就保留上一张，不影响显示 */
			}
		})();
	},
	{ immediate: true },
);

watch(previousArtwork, (previous) => {
	artworkFade?.cancel();
	const layer = bgLayerRef.value?.querySelector(".am-glass-artwork.previous");
	if (!previous || !layer) return;
	const fade = layer.animate([{ opacity: 1 }, { opacity: 0 }], {
		duration: 420,
		easing: "cubic-bezier(0.22, 0.76, 0.24, 1)",
		fill: "forwards",
	});
	artworkFade = fade;
	const settle = () => {
		if (artworkFade !== fade) return;
		artworkFade = undefined;
		if (previousArtwork.value === previous) previousArtwork.value = null;
	};
	void fade.finished.then(settle, settle);
}, { flush: "post" });
</script>

<template>
	<div class="am-glass" :class="props.variant ?? 'panel'">
		<!--
			只有内容区（variant=content）用"封面预烘焙"位图：它背后是网易云原生界面，
			不能拿原生界面做 backdrop 模糊（会糊出一片脏色）。
			覆盖层（侧栏/工具栏/弹层/评论区）用真实 backdrop-filter ——
			这是 Apple 材质的本质：模糊的是"背后的内容"。
		-->
		<div
			v-if="props.variant === 'content'"
			ref="bgLayerRef"
			class="am-glass-bg"
			aria-hidden="true"
		>
			<div
				v-for="cover in artworkLayers"
				:key="cover.source"
				class="am-glass-artwork"
				:class="{ previous: cover.source === previousArtwork?.source }"
				:style="cover.style"
			>
				<img :src="cover.baked" alt="" />
			</div>
		</div>
		<div class="am-glass-tint" aria-hidden="true"></div>
		<div v-if="props.railBeat" class="am-glass-rail-beat" aria-hidden="true"></div>
		<!-- Above the opaque material but below all controls and typography. -->
		<template v-if="props.variant === 'content'">
			<div ref="baseGlowRef" class="am-glass-beat-base" aria-hidden="true" style="opacity: 0"></div>
			<div ref="glowLayerRef" class="am-glass-beat-glow" aria-hidden="true" style="opacity: 0"></div>
		</template>
		<div class="am-glass-content"><slot /></div>
	</div>
</template>

<style lang="scss" scoped>
.am-glass {
	position: relative;
	isolation: isolate; // 独立层叠上下文：滤镜层与动画内容隔离
	background: transparent;
}
// 全窗背景：确保 content 变体的 Glass 根节点铺满，内部 .am-glass-bg 才有尺寸。
.am-glass.content {
	width: 100%;
	height: 100%;
}
// 覆盖层（panel/bar）：真实毛玻璃。
// 参数取 Apple 官网实际使用值 saturate(180%) blur(20px)。
.am-glass.panel,
.am-glass.bar {
	-webkit-backdrop-filter: saturate(var(--am-glass-sat, 180%)) blur(var(--am-glass-blur, 20px));
	backdrop-filter: saturate(var(--am-glass-sat, 180%)) blur(var(--am-glass-blur, 20px));
}
// 内容区变体：整面跟随专辑色（用户指令），高不透明深 tint 保文字对比
.am-glass.content .am-glass-tint {
	background: var(--am-content-tint, rgba(18, 18, 20, 0.68));
	box-shadow: none;
}
// A single pigment washes the entire shared backdrop, not just the main
// column. RGB and fallbacks work on the legacy CEF without CSS color-mix.
#amshell-root[data-art-tint="ready"][data-content-tint="on"]:not([data-transparency="reduced"]):not([data-perf="low"]) .am-glass.content .am-glass-tint {
	background-color: var(--am-room-art-light, var(--am-content-tint));
}
#amshell-root[data-theme="dark"][data-art-tint="ready"][data-content-tint="on"]:not([data-transparency="reduced"]):not([data-perf="low"]) .am-glass.content .am-glass-tint {
	background-color: var(--am-room-art-dark, var(--am-content-tint));
}
#amshell-root[data-art-tint="ready"][data-content-tint="on"][data-motion="full"]:not([data-theme-paint]):not([data-transparency="reduced"]):not([data-perf="low"]) .am-glass.content .am-glass-tint {
	transition: background-color 420ms cubic-bezier(.22, .76, .24, 1);
}
@media (prefers-reduced-transparency: reduce), (forced-colors: active) {
	#amshell-root .am-glass.content .am-glass-tint {
		background-color: var(--am-content-tint) !important;
		transition: none !important;
	}
}
@media (prefers-reduced-motion: reduce) {
	#amshell-root .am-glass.content .am-glass-tint { transition: none !important; }
}
.am-glass-bg {
	position: absolute;
	inset: 0;
	overflow: hidden;
	border-radius: inherit;
	pointer-events: none;
	background: linear-gradient(135deg, #25262a, #191a1e);
}
.am-glass-artwork {
	position: absolute;
	inset: 0;
	img {
		width: 100%;
		height: 100%;
		object-fit: cover;
		opacity: 0.19;
	}
}
// Pre-shaped light pools. Opacity is the only per-pulse property; no
// full-window blur pass, animated gradient geometry or overlay on content.
@function ams-pool($geometry, $rgb, $peak) {
	@return radial-gradient($geometry, rgba($rgb, $peak) 0%, rgba($rgb, $peak * .95) 10%,
		rgba($rgb, $peak * .8) 21%, rgba($rgb, $peak * .58) 33%, rgba($rgb, $peak * .35) 46%,
		rgba($rgb, $peak * .16) 60%, rgba($rgb, $peak * .06) 74%, rgba($rgb, $peak * .014) 88%, rgba($rgb, 0) 100%);
}
.am-glass-beat-base,
.am-glass-beat-glow {
	position: absolute;
	inset: 0;
	z-index: 1;
	border-radius: inherit;
	pointer-events: none;
}
.am-glass-beat-base {
	$ink: var(--ams-beat-ink, 156, 156, 177);
	background: ams-pool(ellipse 76% 88% at 22% 22%, $ink, .23),
		ams-pool(ellipse 61% 73% at 76% 74%, $ink, .11);
}
.am-glass-beat-glow {
	background: ams-pool(ellipse 62% 77% at 35% 55%, #fffbf9, .088),
		ams-pool(ellipse 53% 66% at 75% 18%, #f4f7ff, .036);
}
.am-glass-rail-beat {
	position: absolute;
	inset: 0;
	z-index: 1;
	opacity: 0;
	pointer-events: none;
	border-radius: inherit;
	$ink: var(--ams-beat-ink, 156, 156, 177);
	background: ams-pool(ellipse 104% 67% at 31% 44%, $ink, .30),
		ams-pool(ellipse 86% 55% at 23% 64%, $ink, .085);
}
#amshell-root[data-theme="light"] .am-glass-rail-beat {
	background: ams-pool(ellipse 103% 68% at 31% 45%, #fff, .40),
		ams-pool(ellipse 86% 55% at 23% 64%, #fff, .10);
}
#amshell-root[data-content-tint="off"] .am-glass-rail-beat {
	--ams-beat-ink: 153, 155, 164;
}
.am-glass.collapsed > .am-glass-rail-beat,
#amshell-root[data-transparency="reduced"] .am-glass-rail-beat {
	display: none;
}
@media (prefers-reduced-transparency: reduce), (forced-colors: active) {
	.am-glass-rail-beat { display: none; }
}
#amshell-root[data-content-tint="off"] .am-glass-beat-base {
	--ams-beat-ink: 153, 155, 164;
}
#amshell-root[data-theme="light"] .am-glass-beat-glow {
	// A white light needs more coverage on a pale material to read.
	background: ams-pool(ellipse 62% 77% at 36% 54%, #fff, .47),
		ams-pool(ellipse 53% 66% at 74% 21%, #fff, .21);
}

#amshell-root[data-motion="reduced"] .am-glass-artwork.previous {
	display: none;
}
@media (prefers-reduced-motion: reduce) {
	.am-glass-artwork.previous { display: none; }
}
.am-glass-tint {
	position: absolute;
	inset: 0;
	border-radius: inherit;
	z-index: 1;
	background: var(--am-glass-tint);
	box-shadow: var(--am-glass-highlight), inset 0 0 0 1px var(--am-glass-line);
	pointer-events: none;
}
// 【DESIGN-SPEC §1.5】极细颗粒。
// Apple 的材质有一层几乎看不见的噪声，缺了它 tint 会显得像“塑料”。
// 用静态 SVG feTurbulence（一次生成，不参与重绘），opacity 0.035 + overlay。
// 【性能】这里曾经用 feTurbulence 生成的 SVG 背景做“极细颗粒”。
// 实测它会把主线程从 31% 抬到 65%（RecalcStyles 63 → 2504/6s）：
// 侧栏/工具栏的 backdrop-filter 每次采样背景时，都要把这个 SVG 滤镜纹理
// 重新栅格化一遍，而玻璃层是一直在的。
// 它只有 0.028 不透明度，肉眼几乎看不出 —— 直接删掉。
.am-glass-content {
	position: relative;
	z-index: 2;
	// 继承根元素上的布局（父组件把 flex 布局类挂在 Glass 根上）
	display: inherit;
	flex-direction: inherit;
	align-items: inherit;
	justify-content: inherit;
	flex: 1 1 auto;
	min-width: 0;
	min-height: 0;
}
</style>
