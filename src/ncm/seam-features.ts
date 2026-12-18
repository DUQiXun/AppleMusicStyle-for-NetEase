/** Bounded features for repeated audio. These do not establish song identity. */
export const SEAM_RATE = 4000;
export const SEAM_FRAME_MS = 40;
export const SEAM_SEARCH_MS = 45000;
const FRAME = 160, BANDS = 36;
export interface SeamFeatures {
	pcm: Float32Array; energy: Float32Array; spectrum: Float32Array;
	startMs: number; endMs: number; rawStartMs: number; rawEndMs: number;
	leadingTrimMs: number; trailingTrimMs: number;
}
export interface SeamMatch {
	score: number; lagMs: number; barMs: number; matchMs: number;
	aStartMs: number; aEndMs: number; bStartMs: number; overlapMs: number;
	headTrimMs: number; tailTrimMs: number;
	spectralScore: number; waveformScore: number; timingUncertaintyMs: number;
}

/** Preserve source offsets and choose the strongest channel, including right-only audio. */
export function analyzeSeamPcm(input: Float32Array | Float32Array[], sampleRate: number,
	sourceStartMs = 0, edge: "head" | "tail" = "head"): SeamFeatures | null {
	if (!Number.isFinite(sampleRate) || sampleRate < SEAM_RATE || sampleRate > 384000 ||
		!Number.isFinite(sourceStartMs) || sourceStartMs < 0) return null;
	const channels = input instanceof Float32Array ? [input] : input;
	if (!Array.isArray(channels) || !channels.length || channels.length > 8 ||
		channels.some(ch => !(ch instanceof Float32Array) || ch.length < 2)) return null;
	const size = Math.min(...channels.map(ch => ch.length));
	const limit = Math.min(size, Math.floor(sampleRate * SEAM_SEARCH_MS / 1000));
	if (limit < sampleRate * .8) return null;
	const offset = edge === "tail" ? size - limit : 0;
	let selected = channels[0], bestPower = -1;
	for (const ch of channels) {
		let power = 0;
		for (let i = offset; i < offset + limit; i++) {
			if (!Number.isFinite(ch[i])) return null;
			if (i % 16 === 0) power += ch[i] ** 2;
		}
		if (power > bestPower) { bestPower = power; selected = ch; }
	}
	const count = Math.floor(limit / sampleRate * SEAM_RATE), down = new Float32Array(count);
	for (let i = 0; i < count; i++) {
		const lo = offset + Math.floor(i * sampleRate / SEAM_RATE);
		const hi = Math.min(offset + limit, offset + Math.floor((i + 1) * sampleRate / SEAM_RATE));
		let sum = 0;
		for (let j = lo; j < hi; j++) sum += selected[j];
		down[i] = sum / Math.max(1, hi - lo);
	}
	const block = 20, blocks = Math.floor(count / block), rms = new Float32Array(blocks);
	let peak = 0;
	for (let i = 0; i < blocks; i++) {
		let sum = 0;
		for (let j = i * block; j < (i + 1) * block; j++) sum += down[j] ** 2;
		peak = Math.max(peak, rms[i] = Math.sqrt(sum / block));
	}
	if (peak < .0005) return null;
	const quiet = Math.max(.00008, peak * .01);
	let first = 0, last = blocks;
	while (first < last && rms[first] < quiet) first++;
	while (last > first && rms[last - 1] < quiet) last--;
	if ((last - first) * 5 < 800) return null;
	const pcm = down.slice(first * block, last * block);
	const frames = Math.floor(pcm.length / FRAME), energy = new Float32Array(frames);
	const spectrum = new Float32Array(frames * BANDS), hann = new Float32Array(FRAME * 2);
	const windowed = new Float64Array(hann.length);
	const coeff = Float64Array.from({ length: BANDS }, (_, n) => 2 * Math.cos(2 * Math.PI * 110 * 2 ** (n / 12) / SEAM_RATE));
	for (let j = 0; j < hann.length; j++) hann[j] = .5 - .5 * Math.cos(2 * Math.PI * j / (hann.length - 1));
	for (let f = 0; f < frames; f++) {
		let power = 0;
		for (let j = 0; j < FRAME; j++) power += pcm[f * FRAME + j] ** 2;
		energy[f] = Math.sqrt(power / FRAME);
		// Every band sees the same windowed samples. Use double precision to
		// preserve the exact multiplication used inside the previous recurrence.
		const base = f * FRAME - FRAME / 2;
		for (let j = 0; j < hann.length; j++) {
			const at = base + j;
			windowed[j] = (at >= 0 && at < pcm.length ? pcm[at] : 0) * hann[j];
		}
		let norm = 0;
		const bandBase = f * BANDS;
		// Four independent Goertzel bands share the same read-only window.
		// Interleave their recurrences to reduce loads/branch overhead and expose
		// independent instructions without changing any band's arithmetic order.
		let band = 0;
		for (; band + 3 < BANDS; band += 4) {
			const c0 = coeff[band], c1 = coeff[band + 1], c2 = coeff[band + 2], c3 = coeff[band + 3];
			let a0 = 0, b0 = 0, a1 = 0, b1 = 0, a2 = 0, b2 = 0, a3 = 0, b3 = 0;
			for (let j = 0; j < windowed.length; j++) {
				const x = windowed[j];
				const y0 = x + c0 * a0 - b0, y1 = x + c1 * a1 - b1;
				const y2 = x + c2 * a2 - b2, y3 = x + c3 * a3 - b3;
				b0 = a0; a0 = y0; b1 = a1; a1 = y1;
				b2 = a2; a2 = y2; b3 = a3; a3 = y3;
			}
			const v0 = Math.sqrt(Math.max(0, a0 * a0 + b0 * b0 - c0 * a0 * b0));
			const v1 = Math.sqrt(Math.max(0, a1 * a1 + b1 * b1 - c1 * a1 * b1));
			const v2 = Math.sqrt(Math.max(0, a2 * a2 + b2 * b2 - c2 * a2 * b2));
			const v3 = Math.sqrt(Math.max(0, a3 * a3 + b3 * b3 - c3 * a3 * b3));
			// Retain the original normalization sum order and Float32 writes.
			spectrum[bandBase + band] = v0; norm += v0 * v0;
			spectrum[bandBase + band + 1] = v1; norm += v1 * v1;
			spectrum[bandBase + band + 2] = v2; norm += v2 * v2;
			spectrum[bandBase + band + 3] = v3; norm += v3 * v3;
		}
		for (; band < BANDS; band++) {
			const c = coeff[band];
			let p1 = 0, p2 = 0;
			for (let j = 0; j < windowed.length; j++) {
				const value = windowed[j] + c * p1 - p2;
				p2 = p1; p1 = value;
			}
			const value = Math.sqrt(Math.max(0, p1 * p1 + p2 * p2 - c * p1 * p2));
			spectrum[bandBase + band] = value; norm += value * value;
		}
		norm = Math.sqrt(norm);
		if (norm > 1e-10) for (let band = 0; band < BANDS; band++) spectrum[f * BANDS + band] /= norm;
	}
	const rawStartMs = sourceStartMs + offset / sampleRate * 1000;
	const rawEndMs = rawStartMs + down.length / SEAM_RATE * 1000;
	return { pcm, energy, spectrum, rawStartMs, rawEndMs,
		startMs: rawStartMs + first * 5, endMs: rawStartMs + last * 5,
		leadingTrimMs: first * 5, trailingTrimMs: rawEndMs - rawStartMs - last * 5 };
}

type Candidate = { a: number; b: number; n: number; score: number; spectral: number };
function correlation(a: Float32Array, b: Float32Array, ai: number, bi: number, n: number, stride: number) {
	let ab = 0, aa = 0, bb = 0;
	for (let i = 0; i < n; i += stride) {
		const x = a[ai + i], y = b[bi + i]; ab += x * y; aa += x * x; bb += y * y;
	}
	return aa > 1e-8 && bb > 1e-8 ? ab / Math.sqrt(aa * bb) : 0;
}

/** Small resumable batches keep the renderer's media/clock tasks running. */
function* seamSearch(a: SeamFeatures, b: SeamFeatures, bpm: number, sameSource: boolean): Generator<void, SeamMatch | null> {
	if (!a?.energy?.length || !b?.energy?.length || !Number.isFinite(bpm) || bpm < 40 || bpm > 260 ||
		!Number.isFinite(a.startMs) || !Number.isFinite(b.startMs)) return null;
	const barMs = 240000 / bpm;
	const lengths = [...new Set([1, 2, 4].map(bars => Math.round(barMs * bars / SEAM_FRAME_MS)))]
		.filter(n => n >= 20 && n <= a.energy.length && n <= b.energy.length);
	if (!lengths.length) return null;
	const candidates: Candidate[] = [];
	const rank = (c: Candidate) => c.score + c.n * 1e-7 + c.a * 1e-9 - c.b * 1e-9;
	const minLength = Math.min(...lengths);
	// Prefix arrays are scratch for a single offset. Reuse their storage;
	// index 0 stays zero and every subsequently consumed entry is overwritten.
	const capacity = Math.min(a.energy.length, b.energy.length) + 1;
	const sa = new Float64Array(capacity), sb = new Float64Array(capacity);
	const saa = new Float64Array(capacity), sbb = new Float64Array(capacity);
	const sab = new Float64Array(capacity), ss = new Float64Array(capacity);
	for (let d = -b.energy.length + minLength; d <= a.energy.length - minLength; d++) {
		if ((d & 7) === 0) yield;
		const ai = Math.max(0, d), bi = Math.max(0, -d), count = Math.min(a.energy.length - ai, b.energy.length - bi);
		for (let i = 0; i < count; i++) {
			const x = a.energy[ai + i], y = b.energy[bi + i];
			sa[i + 1] = sa[i] + x; sb[i + 1] = sb[i] + y;
			saa[i + 1] = saa[i] + x * x; sbb[i + 1] = sbb[i] + y * y;
			sab[i + 1] = sab[i] + x * y;
		}
		let spectrumReady = false;
		for (const n of lengths) {
			// The original top-16 admitted at most one winner for this contiguous
			// (offset, length) group. Fix that local winner before touching the ordered list.
			let localIndex = -1, localRank = -Infinity, localSpectral = 0, localScore = 0;
			for (let i = 0; i + n <= count; i++) {
				// A short recording's head/tail windows overlap. Matching a sample to
				// itself is not evidence that its ending repeats its beginning.
				if (sameSource && a.startMs + (ai + i) * SEAM_FRAME_MS < b.startMs + (bi + i + n) * SEAM_FRAME_MS) continue;
				const sx = sa[i + n] - sa[i], sy = sb[i + n] - sb[i];
				if (sx / n < .0005 || sy / n < .0005) continue;
				const vx = saa[i + n] - saa[i] - sx * sx / n, vy = sbb[i + n] - sbb[i] - sy * sy / n;
				const envelope = vx > 1e-9 && vy > 1e-9 ? Math.max(0, (sab[i + n] - sab[i] - sx * sy / n) / Math.sqrt(vx * vy)) : 0;
				if (envelope < .65) continue;
				// The cheaper independent envelope gate rules out most offsets.
				// Only build this offset's spectral prefix on its first survivor;
				// preserve accumulation order, thresholds and all coordinates.
				if (!spectrumReady) {
					for (let j = 0; j < count; j++) {
						const aBand = (ai + j) * BANDS, bBand = (bi + j) * BANDS;
						let dot = 0;
						for (let band = 0; band < BANDS; band++) dot += a.spectrum[aBand + band] * b.spectrum[bBand + band];
						ss[j + 1] = ss[j] + dot;
					}
					spectrumReady = true;
				}
				const spectral = (ss[i + n] - ss[i]) / n;
				if (spectral < .88) continue;
				const score = spectral * .65 + envelope * .35;
				const value = score + n * 1e-7 + (ai + i) * 1e-9 - (bi + i) * 1e-9;
				if (value > localRank) { localIndex = i; localRank = value; localSpectral = spectral; localScore = score; }
			}
			if (localIndex < 0 || (candidates.length === 16 && localRank <= rank(candidates[15]))) continue;
			const candidate = { a: ai + localIndex, b: bi + localIndex, n, score: localScore, spectral: localSpectral };
			const index = candidates.findIndex(c => localRank > rank(c));
			if (index < 0) candidates.push(candidate);
			else candidates.splice(index, 0, candidate);
			if (candidates.length > 16) candidates.length = 16;
		}
	}
	let best: { candidate: Candidate; shift: number; aShift: number; waveform: number; score: number } | null = null;
	for (const candidate of candidates) {
		yield;
		const nominalA = candidate.a * FRAME, base = candidate.b * FRAME, samples = candidate.n * FRAME;
		const checkLength = Math.min(samples, SEAM_RATE * 2);
		let shift = 0, aShift = 0, waveform = -1;
		for (let delta = -FRAME - 4; delta <= FRAME + 4; delta += 2) {
			// A negative B cue is represented by moving A forward instead of
			// clipping B to zero and silently changing the alignment solution.
			const movedA = Math.max(0, -base - delta), ai = nominalA + movedA, bi = base + delta + movedA;
			if (bi < 0 || bi + samples > b.pcm.length || ai + samples > a.pcm.length) continue;
			if (sameSource && a.startMs + ai / SEAM_RATE * 1000 < b.startMs + (bi + samples) / SEAM_RATE * 1000) continue;
			const value = correlation(a.pcm, b.pcm, ai, bi, checkLength, 2);
			if (value > waveform) { shift = delta + movedA; aShift = movedA; waveform = value; }
		}
		for (const delta of [shift - aShift - 1, shift - aShift + 1]) {
			const movedA = Math.max(0, -base - delta), ai = nominalA + movedA, bi = base + delta + movedA;
			if (bi < 0 || bi + samples > b.pcm.length || ai + samples > a.pcm.length) continue;
			if (sameSource && a.startMs + ai / SEAM_RATE * 1000 < b.startMs + (bi + samples) / SEAM_RATE * 1000) continue;
			const value = correlation(a.pcm, b.pcm, ai, bi, checkLength, 1);
			if (value > waveform) { shift = delta + movedA; aShift = movedA; waveform = value; }
		}
		if (waveform < .6) continue;
		const whole = correlation(a.pcm, b.pcm, nominalA + aShift, base + shift, samples, 4);
		if (whole < .55) continue;
		const score = Math.min(candidate.score, .7 * waveform + .3 * whole);
		if (score < .82) continue;
		const r = score + candidate.n * 1e-6 + candidate.a * 1e-8 - candidate.b * 1e-8;
		const previous = best ? best.score + best.candidate.n * 1e-6 + best.candidate.a * 1e-8 - best.candidate.b * 1e-8 : -1;
		if (r > previous) best = { candidate, shift, aShift, waveform, score };
	}
	if (!best) return null;
	const { candidate, shift, aShift, waveform, score } = best;
	const aStartMs = a.startMs + candidate.a * SEAM_FRAME_MS + aShift / SEAM_RATE * 1000;
	const bStartMs = b.startMs + candidate.b * SEAM_FRAME_MS + shift / SEAM_RATE * 1000;
	const overlapMs = candidate.n * SEAM_FRAME_MS;
	return { score, lagMs: bStartMs, barMs, matchMs: overlapMs,
		aStartMs, aEndMs: aStartMs + overlapMs, bStartMs, overlapMs,
		headTrimMs: b.leadingTrimMs, tailTrimMs: a.trailingTrimMs,
		spectralScore: candidate.spectral, waveformScore: waveform, timingUncertaintyMs: .25 };
}

/** Pure synchronous helper for offline tests, never called from a live playback tick. */
export function matchSeamFeatures(a: SeamFeatures, b: SeamFeatures, bpm = 120, sameSource = false): SeamMatch | null {
	const search = seamSearch(a, b, bpm, sameSource);
	for (;;) { const result = search.next(); if (result.done) return result.value; }
}

/** null when work becomes unsafe; undefined means cancelled and must not be cached. */
export async function matchSeamFeaturesAsync(a: SeamFeatures, b: SeamFeatures, bpm = 120,
	sameSource = false, canWork = () => true,
	yieldTask: () => Promise<void> = () => new Promise(resolve => setTimeout(resolve, 0))): Promise<SeamMatch | null | undefined> {
	const search = seamSearch(a, b, bpm, sameSource);
	for (;;) {
		await yieldTask();
		if (!canWork()) { search.return(null); return undefined; }
		const result = search.next();
		if (result.done) return result.value;
	}
}
