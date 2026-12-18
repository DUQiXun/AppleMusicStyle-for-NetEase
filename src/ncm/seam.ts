import { edgeOnsets, measuredNearBeat } from "./measured-pulse";
import { analyzeSeamPcm, matchSeamFeaturesAsync, SEAM_SEARCH_MS, type SeamFeatures, type SeamMatch } from "./seam-features";
export type { SeamMatch } from "./seam-features";

interface Signature { generation: number; head: SeamFeatures; tail: SeamFeatures; headPulses: number[]; tailPulses: number[]; bpm: number; durationMs: number }
interface CacheEntry { signature: Signature | null; attempts: number; retryAt: number; updatedAt: number; durationHintMs: number }
const MAX_BYTES = 12 * 1024 * 1024;
const MAX_DURATION_MS = 8 * 60 * 1000;
const MAX_CACHE = 12;
const CACHE_TTL_MS = 10 * 60 * 1000;
const sigs = new Map<string, CacheEntry>();
const pending = new Map<string, Promise<Signature | null>>();
// Pair metadata must not keep full PCM/features alive after signature eviction.
const matches = new Map<string, { a: number; b: number; bpm: number; match: SeamMatch | null }>();
const pairPending = new Map<string, Promise<void>>();
const ANALYSIS_CANCELLED = Symbol("analysis-cancelled");
let generation = 0;

/** Decoder/DSP work must finish well before the overlap and its handover. */
function safeAnalysisWindow(): boolean {
	if (typeof window === "undefined") return true;
	const state = window as unknown as {
		__AMS_XFADE__?: { phase?: string; remain?: number; fadeMs?: number; startingIncoming?: boolean };
		__AMS_MIX_FACT__?: { autoActive?: boolean; phase?: string; wallAt?: number };
	};
	const snapshot = state.__AMS_XFADE__, fact = state.__AMS_MIX_FACT__;
	if (snapshot?.phase && snapshot.phase !== "idle") return false;
	if (snapshot?.startingIncoming) return false;
	if (fact?.autoActive || (fact?.phase && fact.phase !== "idle" && Date.now() - (fact.wallAt ?? 0) < 3000)) return false;
	if (typeof snapshot?.remain === "number" && snapshot.remain <= Math.max(15000, (snapshot.fadeMs ?? 0) + 8000)) return false;
	return true;
}

async function idleTask(): Promise<void> {
	if (typeof window !== "undefined" && window.requestIdleCallback) {
		await new Promise<void>(resolve => window.requestIdleCallback(() => resolve(), { timeout: 250 }));
	} else await new Promise<void>(resolve => setTimeout(resolve, 0));
}

/** Metadata bounds for common lossless/container formats before allocating PCM. */
export function seamContainerDurationMs(bytes: ArrayBuffer): number | null {
	const view = new DataView(bytes), size = bytes.byteLength;
	const tag = (at: number, text: string) => at >= 0 && at + text.length <= size &&
		Array.from(text).every((char, i) => view.getUint8(at + i) === char.charCodeAt(0));
	if (size >= 42 && tag(0, "fLaC") && (view.getUint8(4) & 127) === 0) {
		const high = view.getUint32(18), low = view.getUint32(22);
		const rate = high >>> 12, samples = (high & 15) * 4294967296 + low;
		return rate > 0 ? samples / rate * 1000 : null;
	}
	if (size >= 44 && tag(0, "RIFF") && tag(8, "WAVE")) {
		let byteRate = 0, dataBytes = 0;
		for (let at = 12; at + 8 <= size;) {
			const length = view.getUint32(at + 4, true);
			if (at + 8 + length > size) return null;
			if (tag(at, "fmt ") && length >= 16) byteRate = view.getUint32(at + 16, true);
			if (tag(at, "data")) dataBytes += length;
			at += 8 + length + (length % 2);
		}
		return byteRate > 0 && dataBytes > 0 ? dataBytes / byteRate * 1000 : null;
	}
	// MP4 movie headers: only walk bounded boxes, never scan payload for magic bytes.
	const movieDuration = (start: number, end: number): number | null => {
		for (let at = start; at + 8 <= end;) {
			const length = view.getUint32(at);
			if (length < 8 || at + length > end) return null;
			if (tag(at + 4, "moov")) return movieDuration(at + 8, at + length);
			if (tag(at + 4, "mvhd")) {
				const version = view.getUint8(at + 8), base = at + (version === 1 ? 28 : 20);
				if ((version !== 0 && version !== 1) || base + (version === 1 ? 12 : 8) > at + length) return null;
				const rate = view.getUint32(base);
				const duration = version === 1 ? view.getUint32(base + 4) * 4294967296 + view.getUint32(base + 8) : view.getUint32(base + 4);
				return rate > 0 ? duration / rate * 1000 : null;
			}
			at += length;
		}
		return null;
	};
	if (size >= 12 && tag(4, "ftyp")) return movieDuration(0, size);
	// MP3 Layer III: sum complete frames rather than assuming a CBR byte fraction.
	let at = 0;
	if (size >= 10 && tag(0, "ID3")) at = 10 + ((view.getUint8(6) & 127) * 2097152 +
		(view.getUint8(7) & 127) * 16384 + (view.getUint8(8) & 127) * 128 + (view.getUint8(9) & 127)) + (view.getUint8(5) & 16 ? 10 : 0);
	let milliseconds = 0, frameBytes = 0, skipped = 0, frames = 0;
	const rates = [44100, 48000, 32000];
	const v1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
	const v2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
	while (at + 4 <= size && skipped < 8192) {
		const header = view.getUint32(at), version = (header >>> 19) & 3, bitrateIndex = (header >>> 12) & 15, rateIndex = (header >>> 10) & 3;
		if ((header >>> 21) !== 2047 || version === 1 || ((header >>> 17) & 3) !== 1 || bitrateIndex < 1 || bitrateIndex > 14 || rateIndex === 3) { at++; skipped++; continue; }
		const rate = rates[rateIndex] / (version === 3 ? 1 : version === 2 ? 2 : 4);
		const length = Math.floor((version === 3 ? 144000 : 72000) * (version === 3 ? v1 : v2)[bitrateIndex] / rate) + ((header >>> 9) & 1);
		if (at + length > size) break;
		milliseconds += (version === 3 ? 1152 : 576) / rate * 1000;
		at += length; frameBytes += length; frames++;
	}
	return frames >= 3 && frameBytes > (size - skipped) * .8 ? milliseconds : null;
}

/** A compressed suffix has no reliable sample origin. Decode only a complete,
 * bounded resource instead of inferring timing from byte fractions. */
export async function fetchSeamAudio(url: string): Promise<ArrayBuffer | null> {
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), 12000);
	try {
		const response = await fetch(url, { headers: { Range: `bytes=0-${MAX_BYTES - 1}` }, signal: controller.signal });
		if (response.status !== 200 && response.status !== 206) return null;
		const length = response.headers.get("Content-Length");
		if (length && (!Number.isFinite(Number(length)) || Number(length) > MAX_BYTES)) return null;
		let expected: number | null = null;
		if (response.status === 206) {
			const range = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(response.headers.get("Content-Range") ?? "");
			if (!range) return null;
			const [, start, end, total] = range.map(Number);
			if (start !== 0 || total <= 0 || total > MAX_BYTES || end !== total - 1) return null;
			expected = total;
		}
		// Enforce the cap even when the server ignores Range and omits length.
		if (!response.body) return null;
		const reader = response.body.getReader();
		// A full 206 has an exact total; a length-bearing 200 has already
		// promised the exact size under this reader's existing validation.
		// Fill it directly instead of retaining every chunk and copying them
		// again at EOF. Keep the bounded fallback for undeclared lengths.
		const declared = Number(length);
		const exact = expected ?? (Number.isSafeInteger(declared) && declared > 0 ? declared : null);
		let bytes: Uint8Array | undefined;
		const chunks: Uint8Array[] = [];
		let size = 0;
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			const next = size + value.byteLength;
			if (next > MAX_BYTES || (exact !== null && next > exact)) { await reader.cancel(); return null; }
			if (exact === null) chunks.push(value);
			else if (value.byteLength) {
				bytes ??= new Uint8Array(exact);
				bytes.set(value, size);
			}
			size = next;
		}
		if (!size || (expected !== null && size !== expected) || (length && size !== declared)) return null;
		if (bytes) return bytes.buffer as ArrayBuffer;
		const assembled = new Uint8Array(size);
		let offset = 0;
		for (const chunk of chunks) { assembled.set(chunk, offset); offset += chunk.byteLength; }
		return assembled.buffer;
	} catch { return null; }
	finally { clearTimeout(timeout); controller.abort(); }
}

async function buildSig(url: string, bpm: number, durationMs: number): Promise<Signature | null | typeof ANALYSIS_CANCELLED> {
	if (durationMs > MAX_DURATION_MS) return null;
	const scope = typeof window === "undefined" ? null : window;
	const OAC = scope && (scope.OfflineAudioContext ||
		(scope as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext }).webkitOfflineAudioContext);
	if (!OAC) return null;
	const bytes = await fetchSeamAudio(url);
	if (!bytes) return null;
	const containerMs = seamContainerDurationMs(bytes);
	// Unknown duration is acceptable only when a bounded duration was supplied by
	// the native track. Unknown-size audio never gets an unbounded decode attempt.
	if ((containerMs === null && !(durationMs > 0)) || (containerMs !== null && containerMs > MAX_DURATION_MS)) return null;
	await idleTask();
	if (!safeAnalysisWindow()) return ANALYSIS_CANCELLED;
	let audio: AudioBuffer;
	// 8kHz retains all bands used by the 4kHz matcher and bounds decoded PCM.
	// Unsupported low-rate contexts fail conservatively; don't allocate 44.1kHz PCM.
	try { audio = await new OAC(1, 1, 8000).decodeAudioData(bytes); }
	catch { return null; }
	const decodedMs = audio.length / audio.sampleRate * 1000;
	if (!Number.isFinite(decodedMs) || decodedMs < 800 || decodedMs > MAX_DURATION_MS || audio.numberOfChannels > 8) return null;
	// Both ends share decoder sample zero. Metadata never stretches tail timing.
	if (durationMs > 0 && Math.abs(decodedMs - durationMs) > Math.max(150, durationMs * .001)) return null;
	const channels = Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i));
	await idleTask();
	if (!safeAnalysisWindow()) return ANALYSIS_CANCELLED;
	const head = analyzeSeamPcm(channels, audio.sampleRate, 0, "head");
	let tail = head;
	if (audio.length > Math.floor(audio.sampleRate * SEAM_SEARCH_MS / 1000)) {
		await idleTask();
		if (!safeAnalysisWindow()) return ANALYSIS_CANCELLED;
		tail = analyzeSeamPcm(channels, audio.sampleRate, 0, "tail");
	}
	if (!head || !tail) return null;
	const headPulses=edgeOnsets(head), tailPulses=head===tail ? headPulses : edgeOnsets(tail);
	return { generation: ++generation, head, tail, headPulses, tailPulses,
		bpm: Number.isFinite(bpm) && bpm >= 40 && bpm <= 260 ? bpm : 120, durationMs: decodedMs };
}

/** Retry transient failures at most three times; downloads and retained features are bounded. */
export function warmSeam(url: string, bpm = 0, durationMs = 0): void {
	if (!url || pending.has(url) || !safeAnalysisWindow()) return;
	const now = Date.now();
	for (const [key, value] of sigs) if (now - value.updatedAt > CACHE_TTL_MS) sigs.delete(key);
	let cached = sigs.get(url);
	if (cached?.signature) {
		// BPM chooses the matching window; it never requires another decode.
		if (durationMs <= 0 || Math.abs(durationMs - cached.signature.durationMs) <= Math.max(150, durationMs * .001)) {
			if (Number.isFinite(bpm) && bpm >= 40 && bpm <= 260) cached.signature.bpm = bpm;
			return;
		}
		// Later metadata may reveal that the old resource belongs to a different generation.
		sigs.delete(url);
		cached = undefined;
	}
	if (cached && !cached.signature && cached.durationHintMs <= 0 && durationMs > 0) {
		// A later authoritative duration can make a previously unknown format analyzable.
		sigs.delete(url); cached = undefined;
	}
	if (pending.size >= 2 || (cached && (cached.attempts >= 3 || now < cached.retryAt))) return;
	const attempts = (cached?.attempts ?? 0) + 1;
	const promise = buildSig(url, bpm, durationMs).catch(() => null).then(signature => {
		// Yielding to a transition is normal scheduling, not a bad resource. It
		// must not consume the bounded retry budget or cache a failed signature.
		if (signature === ANALYSIS_CANCELLED) return null;
		sigs.delete(url);
		sigs.set(url, { signature, attempts, retryAt: Date.now() + 10000 * attempts, updatedAt: Date.now(), durationHintMs: durationMs });
		while (sigs.size > MAX_CACHE) sigs.delete(sigs.keys().next().value!);
		return signature;
	}).finally(() => pending.delete(url));
	pending.set(url, promise);
}

/** Schedule pair matching in small idle tasks. Abandon it before any active mix. */
export function warmSeamPair(urlA: string, urlB: string): void {
	const a = sigs.get(urlA)?.signature, b = sigs.get(urlB)?.signature;
	if (!a || !b || !safeAnalysisWindow()) return;
	const key = JSON.stringify([urlA, urlB]), cached = matches.get(key);
	if ((cached?.a === a.generation && cached.b === b.generation && cached.bpm === a.bpm) || pairPending.has(key) || pairPending.size >= 2) return;
	const bpm = a.bpm;
	const current = () => safeAnalysisWindow() && sigs.get(urlA)?.signature === a && sigs.get(urlB)?.signature === b && a.bpm === bpm;
	const work = matchSeamFeaturesAsync(a.tail, b.head, bpm, urlA === urlB, current, idleTask).then(match => {
		if (match === undefined || !current()) return;
		matches.set(key, { a: a.generation, b: b.generation, bpm, match });
		while (matches.size > MAX_CACHE) matches.delete(matches.keys().next().value!);
	}).catch(() => { /* temporary analysis failure never enters the playback path */ })
		.finally(() => pairPending.delete(key));
	pairPending.set(key, work);
}

/** Query only the bounded onset indexes already computed for a complete, duration-checked decode. */
export function getMeasuredEdgeBeat(url:string|null,side:"head"|"tail",positionMs:number,durationMs:number,hintBpm:number) {
 const sig=url ? sigs.get(url)?.signature : null;
 if(!sig || !Number.isFinite(durationMs) || durationMs<=0 ||
    Math.abs(sig.durationMs-durationMs)>Math.max(150,durationMs*.001)) return null;
 return measuredNearBeat(side==="tail"?sig.tailPulses:sig.headPulses,hintBpm,positionMs,durationMs);
}

/** Cache-only absolute cues: never decode or search from a playback tick. */
export function getSeamMatch(urlA: string, urlB: string): SeamMatch | null {
	const a = sigs.get(urlA)?.signature, b = sigs.get(urlB)?.signature;
	const cached = matches.get(JSON.stringify([urlA, urlB]));
	return a && b && cached?.a === a.generation && cached.b === b.generation && cached.bpm === a.bpm ? cached.match : null;
}
export function getSeamScore(urlA: string, urlB: string): number | null {
	return getSeamMatch(urlA, urlB)?.score ?? null;
}
if (typeof window !== "undefined") {
	(window as unknown as Record<string, unknown>).__AMS_SEAM__ = { warmSeam, warmSeamPair, getSeamScore, getSeamMatch, cache: sigs, pending, pairPending };
}
