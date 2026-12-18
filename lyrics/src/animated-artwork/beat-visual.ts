// The audio worker owns timing. Paint only the two background surfaces, with no
// per-frame React state, synchronous layout reads, new decoder, or invented beats.
type Role = "mesh" | "scene";
interface Entry { role: Role; last: string }
const targets = new Map<HTMLElement, Entry>();
const key = "ams-settings";
// Match layer.sass exactly: only this sibling layout disables BOTH scene
// pulses. The mesh keeps all beat cues; no-mesh layouts keep their own light.
// matches() reads DOM relationships only, never computed style or geometry.
const meshOwnsPulse = 'body.amll-lyric-page-open #amll-view .amll-background-render-wrapper[data-amll-beat-paint="mesh"] ~ .lyric-player-horizonal > .amll-artwork-atmosphere';
type Preferences = { motion: boolean; glow: boolean; mask: boolean; strength: number; reduced: boolean };
const defaults: Preferences = { motion: true, glow: true, mask: true, strength: .5, reduced: false };
let preferences = defaults;
let raw: string | null = null;
let nextRead = -Infinity;
let ink = "";
let reducedMotion: MediaQueryList | undefined;

function readPreferences(now: number): Preferences {
	if (now < nextRead) return preferences;
	nextRead = now + 200; // Same-window Shell updates do not emit a storage event.
	try {
		// Optional Shell supplies a bounded OKLab pigment per artwork (not per
		// frame). Reading a declared inline variable never forces computed layout.
		ink = document.getElementById("amshell-root")?.style.getPropertyValue("--ams-beat-ink") ?? "";
		const text = localStorage.getItem(key);
		if (text === raw) return preferences;
		raw = text;
		const value = raw ? JSON.parse(raw) : null;
		const number = value?.beatStrength;
		preferences = {
			motion: typeof value?.beatMotion === "boolean" ? value.beatMotion : true,
			glow: typeof value?.beatGlow === "boolean" ? value.beatGlow : true,
			mask: typeof value?.beatMaskGlow === "boolean" ? value.beatMaskGlow : true,
			strength: typeof number === "number" && Number.isFinite(number) ? Math.max(0, Math.min(100, number)) / 100 : .5,
			reduced: value?.reduceMotion === true || value?.perfMode === "low",
		};
	} catch { preferences = defaults; }
	return preferences;
}

const keys = ["--amll-beat-zoom", "--amll-beat-brightness", "--amll-beat-halo", "--amll-beat-color", "--amll-beat-ink"] as const;
function clear(element: HTMLElement, entry: Entry): void {
	if (!entry.last) return;
	entry.last = "";
	for (const prop of keys) element.style.removeProperty(prop);
}

export function attachLyricBeatPaint(element: HTMLElement, role: Role): () => void {
	const existing = targets.get(element);
	if (existing) clear(element, existing);
	const entry: Entry = { role, last: "" };
	targets.set(element, entry);
	element.dataset.amllBeatPaint = role;
	return () => {
		if (targets.get(element) !== entry) return;
		clear(element, entry);
		targets.delete(element);
		delete element.dataset.amllBeatPaint;
	};
}

export function paintLyricBeat(input: number, now: number): void {
	if (!targets.size) return;
	const body = document.body;
	reducedMotion ??= window.matchMedia("(prefers-reduced-motion: reduce)");
	const active = input > 0 && Number.isFinite(input) && !document.hidden && !reducedMotion.matches &&
		body.classList.contains("amll-lyric-page-open") && !body.classList.contains("ams-lyric-reduced") &&
		body.dataset.amsMotion !== "reduced" && body.dataset.amsPerf !== "low";
	const p = active ? readPreferences(now) : defaults;
	const drive = active && !p.reduced && (p.motion || p.glow || p.mask) ? Math.min(1, input) : 0;
	// Same monotonic transfer as Glass.vue: preserve each input onset and its
	// peak time. The low-energy toe is quiet; knee .18 makes real RMS peaks
	// legible before the slider reaches halfway, then compresses loud peaks.
	const d2 = drive * drive;
	const shape = (1.0324 * d2) / (d2 + .0324);
	const strength = p.strength;
	const beat = drive * strength;
	const glow = p.glow ? shape * (1.12 * strength / (.40 + strength)) : 0;
	const zoom = p.motion ? shape * (.0243 * strength / (.35 + strength)) : 0;
	// Keep the independent mask stable; protect white lyric contrast when the
	// two light pools overlap. Never use the mask as a fallback for normal glow.
	const mask = p.mask ? (2.4 * beat / (1 + 1.4 * drive)) * (1 - .55 * glow) : 0;
	for (const [element, entry] of targets) {
		if ((glow < .002 && mask < .002 && zoom < .00005) ||
			(entry.role === "scene" && element.matches(meshOwnsPulse))) {
			clear(element, entry);
			continue;
		}
		const values = [
			zoom >= .00005 && entry.role === "mesh" ? (1 + zoom).toFixed(4) : "",
			glow >= .002 && entry.role === "mesh" ? (1 + beat * .11).toFixed(3) : "",
			mask >= .002 ? mask.toFixed(3) : "",
			glow >= .002 ? glow.toFixed(3) : "",
			glow >= .002 ? ink : "",
		];
		const signature = values.join("/");
		if (signature === entry.last) continue;
		entry.last = signature;
		for (const [i, key] of keys.entries()) {
			if (element.style.getPropertyValue(key) === values[i]) continue;
			if (values[i]) element.style.setProperty(key, values[i]);
			else element.style.removeProperty(key);
		}
	}
}
