import { attachLyricBeatPaint } from "./beat-visual";

// The video remains the only decoder. An unmounted 16×10 buffer reads only
// that authorized local Blob's colors, never the page or desktop.
const W = 16, H = 10, SAMPLE_MS = 650;
type RGB = [number, number, number];
type Palette = { halo: RGB; edge: RGB; veil: RGB; floor: RGB };
type PaletteKey = keyof Palette;
const KEYS: PaletteKey[] = ["halo", "edge", "veil", "floor"];
const clamp = (n: number, lo = 0, hi = 255) => Math.min(hi, Math.max(lo, n));
const mix = (a: RGB, b: RGB, balance: number): RGB =>
	a.map((value, i) => Math.round(value + (b[i] - value) * balance)) as RGB;
const mixFloat = (a: RGB, b: RGB, balance: number): RGB =>
	[a[0] + (b[0] - a[0]) * balance, a[1] + (b[1] - a[1]) * balance, a[2] + (b[2] - a[2]) * balance];
const rgb = (c: RGB) => "rgb(" + c.map((v) => Math.round(clamp(v))).join(",") + ")";
const copyRGB = (c: RGB): RGB => [c[0], c[1], c[2]];
const copyPalette = (p: Palette): Palette => ({
	halo: copyRGB(p.halo), edge: copyRGB(p.edge), veil: copyRGB(p.veil), floor: copyRGB(p.floor),
});
const lum = (c: RGB) => c.reduce((sum, n, i) => {
	const s = clamp(n) / 255;
	return sum + [0.2126, 0.7152, 0.0722][i] * (s < 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4);
}, 0);
const contrast = (a: RGB, b: RGB) => (Math.max(lum(a), lum(b)) + .05) / (Math.min(lum(a), lum(b)) + .05);

function parseForeground(foreground: string): RGB {
	const pick = foreground.match(/^rgba?\(\s*(\d+(?:\.\d+)?)[, ]+\s*(\d+(?:\.\d+)?)[, ]+\s*(\d+(?:\.\d+)?)/i);
	return pick ? [clamp(+pick[1]), clamp(+pick[2]), clamp(+pick[3])] : [255, 255, 255];
}

function protectedColor(seed: RGB, base: RGB, fg: RGB, strength: number): RGB {
	for (let k = strength; k > 0; k -= .05) {
		const c = mix(base, seed, k);
		if (contrast(c, fg) >= 5.25) return c;
	}
	return base;
}

export function buildScenePalette(values: Uint8ClampedArray, foreground: string): Palette {
	const fg = parseForeground(foreground);
	const black: RGB = [9,12,19], white: RGB = [242,242,244];
	const floor = contrast(fg, black) >= contrast(fg, white) ? black : white;
	const total = [0,0,0], darkEdge = [0,0,0];
	let sum = 0, edgeSum = 0;
	for (let i = 0; i + 3 < values.length; i += 4) {
		const j = i >> 2, x = j % W, y = Math.floor(j / W);
		const r = values[i], g = values[i+1], b = values[i+2];
		const saturation = (Math.max(r,g,b) - Math.min(r,g,b)) / 255;
		const brightness = (r+g+b)/765;
		// Favor saturated midtones over a few bright title glyphs or deep black bars.
		const weight = .2 + saturation * .7 + (1 - Math.abs(brightness - .45)) * .22;
		total[0] += r*weight; total[1] += g*weight; total[2] += b*weight;
		sum += weight;
		if (x >= W - 4 || y >= H - 2) {
			darkEdge[0] += r*weight; darkEdge[1] += g*weight; darkEdge[2] += b*weight;
			edgeSum += weight;
		}
	}
	const seed = sum ? total.map(v => Math.round(v/sum)) as RGB : [27,42,70] as RGB;
	const edge = edgeSum ? darkEdge.map(v => Math.round(v/edgeSum)) as RGB : seed;
	return {
		halo: protectedColor(seed, floor, fg, 1),
		edge: protectedColor(edge, floor, fg, .81),
		veil: protectedColor(mix(seed, edge, .7), floor, fg, .39),
		floor: protectedColor(edge, floor, fg, .23),
	};
}

// Time-based palette transition. Extraction jitter is filtered on the target,
// while the painted palette always eases from the currently displayed color, so
// frequent video color changes interrupt without snapping to a new gradient.
export const PALETTE_TUNING = Object.freeze({
	// Target-side filter (runs once per sample).
	targetTauMs: 360,
	jitterDeadband: 4.0,
	targetMaxRate: 190,
	targetMaxLumaRate: 0.5,
	maxTargetDtMs: 1300,
	// Display-side continuous ease (runs on requestAnimationFrame).
	displayTauMs: 520,
	displayMaxRate: 200,
	displayMaxLumaRate: 0.45,
	maxFrameDtMs: 100,
	snapEpsilon: 0.35,
	// Contrast guard for a foreground flip while the palette is still easing.
	minContrast: 4.5,
});

export type PaletteStep = { palette: Palette; changed: boolean; settled: boolean };

export function createPaletteAnimator(initial?: Palette) {
	let displayed: Palette | undefined;
	let filtered: Palette | undefined;
	let target: Palette | undefined;
	let foreground: RGB = [255, 255, 255];
	let lastTargetAt: number | undefined;
	let lastOutput = "";
	const outputKey = (p: Palette) => KEYS.map((k) => rgb(p[k])).join("|");
	const settleKey = () => (displayed && target ? outputKey(displayed) === outputKey(target) : true);

	function seed(palette: Palette) {
		const p = copyPalette(palette);
		displayed = copyPalette(p);
		filtered = copyPalette(p);
		target = copyPalette(p);
		lastTargetAt = undefined;
		lastOutput = outputKey(p);
	}
	function setForeground(fg: RGB) {
		foreground = copyRGB(fg);
	}
	function setTarget(raw: Palette, now: number, force = false) {
		const next = copyPalette(raw);
		if (!displayed || !filtered || !target) { seed(next); return true; }
		if (force) {
			// Foreground polarity flipped: retarget immediately, but keep the
			// displayed palette so the paint continues from its current color.
			filtered = copyPalette(next);
			target = copyPalette(next);
			lastTargetAt = Number.isFinite(now) ? now : undefined;
			return true;
		}
		const at = Number.isFinite(now) ? now : 0;
		const dt = lastTargetAt === undefined ? 0 : Math.max(0, Math.min(at - lastTargetAt, PALETTE_TUNING.maxTargetDtMs));
		lastTargetAt = at;
		if (dt <= 0) { filtered = copyPalette(next); target = copyPalette(next); return true; }
		let maxDiff = 0;
		for (const key of KEYS) for (let i = 0; i < 3; i++)
			maxDiff = Math.max(maxDiff, Math.abs(next[key][i] - filtered[key][i]));
		if (maxDiff <= PALETTE_TUNING.jitterDeadband) return false;
		const alpha = 1 - Math.exp(-dt / PALETTE_TUNING.targetTauMs);
		const maxChannel = PALETTE_TUNING.targetMaxRate * dt / 1000;
		const maxLuma = PALETTE_TUNING.targetMaxLumaRate * dt / 1000;
		let t = alpha;
		if (maxDiff * t > maxChannel) t = maxChannel / maxDiff;
		const lumaOk = (k: number) => {
			for (const key of KEYS) {
				if (Math.abs(lum(mixFloat(filtered![key], next[key], k)) - lum(filtered![key])) > maxLuma) return false;
			}
			return true;
		};
		if (!lumaOk(t)) {
			let lo = 0, hi = t;
			for (let i = 0; i < 12; i++) {
				const mid = (lo + hi) / 2;
				if (lumaOk(mid)) lo = mid; else hi = mid;
			}
			t = lo;
		}
		const out = copyPalette(filtered);
		for (const key of KEYS) for (let i = 0; i < 3; i++)
			out[key][i] = filtered[key][i] + (next[key][i] - filtered[key][i]) * t;
		filtered = out;
		target = copyPalette(out);
		return true;
	}
	// Keep a displayed color readable when the lyric foreground flips while the
	// old palette is still visible. Moves only as far as the minimum contrast.
	function guardContrast(cur: RGB, goal: RGB): RGB {
		if (contrast(cur, foreground) >= PALETTE_TUNING.minContrast) return cur;
		if (contrast(goal, foreground) < PALETTE_TUNING.minContrast) return copyRGB(goal);
		let lo = 0, hi = 1;
		for (let i = 0; i < 14; i++) {
			const mid = (lo + hi) / 2;
			if (contrast(mixFloat(cur, goal, mid), foreground) >= PALETTE_TUNING.minContrast) hi = mid;
			else lo = mid;
		}
		return mixFloat(cur, goal, hi);
	}
	function step(dtMs: number): PaletteStep {
		if (!displayed || !target) {
			const empty: Palette = { halo: [0,0,0], edge: [0,0,0], veil: [0,0,0], floor: [0,0,0] };
			return { palette: empty, changed: false, settled: true };
		}
		// Contrast guard runs even with dt=0 so a foreground flip is safe at once.
		for (const key of KEYS) displayed[key] = guardContrast(displayed[key], target[key]);
		const dt = Math.max(0, Math.min(Number.isFinite(dtMs) ? dtMs : 0, PALETTE_TUNING.maxFrameDtMs));
		if (dt > 0) {
			const alpha = 1 - Math.exp(-dt / PALETTE_TUNING.displayTauMs);
			const maxChannel = PALETTE_TUNING.displayMaxRate * dt / 1000;
			const maxLuma = PALETTE_TUNING.displayMaxLumaRate * dt / 1000;
			for (const key of KEYS) {
				const cur = displayed[key], goal = target[key];
				let maxDiff = 0;
				for (let i = 0; i < 3; i++) maxDiff = Math.max(maxDiff, Math.abs(goal[i] - cur[i]));
				if (maxDiff <= PALETTE_TUNING.snapEpsilon) { displayed[key] = copyRGB(goal); continue; }
				let t = alpha;
				if (maxDiff * t > maxChannel) t = maxChannel / maxDiff;
				const lumaCur = lum(cur);
				if (Math.abs(lum(mixFloat(cur, goal, t)) - lumaCur) > maxLuma) {
					let lo = 0, hi = t;
					for (let i = 0; i < 12; i++) {
						const mid = (lo + hi) / 2;
						if (Math.abs(lum(mixFloat(cur, goal, mid)) - lumaCur) <= maxLuma) lo = mid;
						else hi = mid;
					}
					t = lo;
				}
				const next = mixFloat(cur, goal, t);
				let remain = 0;
				for (let i = 0; i < 3; i++) remain = Math.max(remain, Math.abs(goal[i] - next[i]));
				displayed[key] = remain <= PALETTE_TUNING.snapEpsilon ? copyRGB(goal) : next;
			}
		}
		const key = outputKey(displayed);
		const changed = key !== lastOutput;
		lastOutput = key;
		return { palette: displayed, changed, settled: settleKey() };
	}
	return {
		get hasPalette() { return !!displayed; },
		get palette(): Palette { return displayed ? copyPalette(displayed) : { halo: [0,0,0], edge: [0,0,0], veil: [0,0,0], floor: [0,0,0] }; },
		get settled() { return settleKey(); },
		seed, setForeground, setTarget, step,
	};
}
export type PaletteAnimator = ReturnType<typeof createPaletteAnimator>;

function canMask(): boolean {
	const g = "linear-gradient(#000, transparent)";
	return typeof CSS !== "undefined" && typeof CSS.supports === "function" &&
		((CSS.supports("mask-image", g) && CSS.supports("mask-composite", "intersect")) ||
		(CSS.supports("-webkit-mask-image", g) && CSS.supports("-webkit-mask-composite", "source-in")));
}

const leaving = new WeakMap<HTMLElement, () => void>();
const reducedMotion = () => {
	try { return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches; }
	catch { return false; }
};

export function startArtworkScene(cover: HTMLElement, video: HTMLVideoElement): (fadeToStill?: boolean) => void {
	const page = cover.closest<HTMLElement>(".lyric-player-horizonal");
	if (!page || page.classList.contains("no-lyric") || !canMask()) return () => {};
	leaving.get(page)?.();
	const paletteLayer = document.createElement("div");
	paletteLayer.className = "amll-artwork-atmosphere";
	paletteLayer.setAttribute("aria-hidden", "true");
	const buffer = document.createElement("canvas");
	buffer.width = W;
	buffer.height = H;
	let context: CanvasRenderingContext2D | null = null;
	try { context = buffer.getContext("2d", {willReadFrequently: true}); } catch { /* Keep the neutral gradient. */ }
	let timer: number | undefined;
	let raf = 0, lastFrameAt = 0;
	const animator = createPaletteAnimator();
	const applied: Partial<Record<PaletteKey, string>> = {};
	let stopped = false;
	const neutral = new Uint8ClampedArray(0);
	let foreground = getComputedStyle(page).color;
	const paintPalette = (palette: Palette) => {
		for (const key of KEYS) {
			const value = rgb(palette[key]);
			if (applied[key] === value) continue;
			applied[key] = value;
			paletteLayer.style.setProperty("--amll-scene-" + key, value);
		}
	};
	const motionQuery = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-reduced-motion: reduce)") : undefined;
	const shouldAnimate = () => !stopped && !document.hidden && !(motionQuery && motionQuery.matches) &&
		!document.body.classList.contains("ams-lyric-reduced");
	function frame(now: number) {
		raf = 0;
		if (!shouldAnimate()) { lastFrameAt = 0; return; }
		const dt = lastFrameAt ? now - lastFrameAt : 16.7;
		lastFrameAt = now;
		const result = animator.step(dt);
		if (result.changed) paintPalette(result.palette);
		if (!result.settled) raf = window.requestAnimationFrame(frame);
		else lastFrameAt = 0;
	}
	function kick() {
		if (raf || stopped || !animator.hasPalette || animator.settled || !shouldAnimate()) return;
		lastFrameAt = 0;
		raf = window.requestAnimationFrame(frame);
	}
	const onVisibility = () => {
		lastFrameAt = 0;
		if (document.hidden) {
			if (raf) { window.cancelAnimationFrame(raf); raf = 0; }
		} else {
			readOnce();
			kick();
		}
	};
	const onMotionChange = () => {
		lastFrameAt = 0;
		if (!shouldAnimate()) { if (raf) { window.cancelAnimationFrame(raf); raf = 0; } }
		else kick();
	};
	document.addEventListener("visibilitychange", onVisibility);
	motionQuery?.addEventListener?.("change", onMotionChange);
	const paint = (values: Uint8ClampedArray, now: number) => {
		const latest = getComputedStyle(page).color;
		const next = buildScenePalette(values, latest);
		const nextForeground = parseForeground(latest);
		if (!animator.hasPalette) {
			foreground = latest;
			animator.setForeground(nextForeground);
			animator.seed(next);
			paintPalette(animator.palette);
			return;
		}
		const force = latest !== foreground;
		if (force) {
			foreground = latest;
			animator.setForeground(nextForeground);
			// Retarget to the newly contrast-protected palette, but start from the
			// currently displayed colors. step(0) applies the contrast guard at once.
			animator.setTarget(next, now, true);
			const guarded = animator.step(0);
			if (guarded.changed) paintPalette(guarded.palette);
		} else {
			animator.setTarget(next, now);
		}
		kick();
	};
	function readOnce() {
		if (stopped) return;
		const now = typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
		if (!document.hidden && !video.paused && video.isConnected && context &&
			video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
			try {
				context.drawImage(video, 0, 0, W, H);
				paint(context.getImageData(0,0,W,H).data, now);
			} catch { context = null; }
		}
		if (!animator.hasPalette) paint(neutral, now);
	}
	readOnce();
	page.prepend(paletteLayer);
	const detachBeatPaint = attachLyricBeatPaint(paletteLayer, "scene");
	page.dataset.artworkScene = "blended";
	cover.dataset.artworkBlend = video.videoHeight / video.videoWidth > 1.2 ? "tall" : "wide";
	timer = window.setInterval(readOnce, SAMPLE_MS);
	return (fadeToStill = false) => {
		if (stopped) return;
		stopped = true;
		if (raf) { window.cancelAnimationFrame(raf); raf = 0; }
		document.removeEventListener("visibilitychange", onVisibility);
		motionQuery?.removeEventListener?.("change", onMotionChange);
		detachBeatPaint();
		window.clearInterval(timer);
		buffer.width = buffer.height = 0;
		context = null;
		delete cover.dataset.artworkBlend;
		if (!fadeToStill || !page.isConnected || !document.body.classList.contains("amll-lyric-page-open") ||
			document.hidden || reducedMotion() || document.body.classList.contains("ams-lyric-reduced")) {
			delete page.dataset.artworkScene;
			paletteLayer.remove();
			return;
		}
		// Track changes remove the old decoder and image immediately. Recede one
		// already-painted color gradient while the exact original still layout returns.
		let tailTimer: number | undefined;
		const media = motionQuery ?? window.matchMedia("(prefers-reduced-motion: reduce)");
		const end = () => {
			window.clearTimeout(tailTimer);
			window.removeEventListener("amll-lyric-page-closed", end);
			document.removeEventListener("visibilitychange", end);
			media.removeEventListener?.("change", end);
			paletteLayer.removeEventListener("animationend", end);
			paletteLayer.remove();
			delete cover.dataset.artworkReturning;
			if (leaving.get(page) === end) {
				leaving.delete(page);
				delete page.dataset.artworkScene;
			}
		};
		leaving.set(page,end);
		paletteLayer.style.setProperty("--amll-scene-tail-alpha",getComputedStyle(paletteLayer).opacity);
		paletteLayer.dataset.artworkTail = "on";
		cover.dataset.artworkReturning = "true";
		page.dataset.artworkScene = "leaving";
		window.addEventListener("amll-lyric-page-closed", end, {once:true});
		document.addEventListener("visibilitychange", end, {once:true});
		media.addEventListener?.("change", end, {once:true});
		paletteLayer.addEventListener("animationend", end, {once:true});
		tailTimer = window.setTimeout(end, 390);
	};
}
