// 从音频信号本身估 BPM 与节拍相位（不看网易云给的任何元数据）
//
// 为什么改用离线解码（OfflineAudioContext）而不是实时 analyser：
// 实测在该 Electron/网易云壳里，隐藏 <audio> + MediaElementSource + AnalyserNode
// 这条路拿不到有效样本：直链跨域 CORS 让 analyser 恒为 0，且 AudioContext 常因
// 没有真实用户手势一直 suspended（CDP 程序点击不算 userActivation）→ 分析永不产出，
// rate 恒＝1。OfflineAudioContext 不需要用户手势，decodeAudioData 直接解出 PCM，可靠。
//
// 关键：绝不 decodeAudioData 整首——20MB 的 FLAC 整解会把渲染进程打爆。
// 先用 HTTP Range 只取前 ~1.2MB（约 20-40s 的 mp3/flac 帧），只解这一小段；
// 截断的压缩流 Chrome 会解到最后一个完整帧为止，够算包络。
//
// 只用前段（不是结尾）：这样 beatOffset 相对"曲首 0s"，与 native 的 playback.position
// 同一基准，交叉时把 B.currentTime 设为 beatOffset 才能真对齐拍点。

export interface TempoResult {
	bpm: number;
	/** 第一个强拍相对曲首（分析窗口起点 0s）的时间（秒），用于把两首歌的拍子对齐 */
	beatOffset: number;
	confidence: number;
}

const FRAME_MS = 20;
const MIN_BPM = 60;
const MAX_BPM = 200;
/** 只取前 ~1.2MB 解码，足以覆盖 20-40s，避免整首解码 OOM */
const SLICE_BYTES = 1_200_000;
/** 整段兜底解码的硬上限：超过就不解，宁可没 BPM 也不崩渲染进程 */
const MAX_FULL_BYTES = 8_000_000;

const cache = new Map<string, TempoResult>();
const running = new Set<string>();
const failed = new Map<string, {url: string; until: number}>();
// Both roles analyze the same intro. Carry a warmed B result into A.
const trackKey = (key: string) => key.replace(/^(cur|nxt):/, "track:");
export function getCachedTempo(key: string): TempoResult | null {
	return cache.get(trackKey(key)) ?? null;
}
export function tempoUnavailable(key: string, url: string): boolean {
	const miss = failed.get(trackKey(key));
	return !!miss && miss.url === url && performance.now() < miss.until;
}

/** 自相关找主周期，再定相位（输入是 20ms 一帧的 RMS 包络） */
function estimate(energy: Float32Array, frameMs: number): TempoResult | null {
	const n = energy.length;
	if (n < 100) return null;

	// 一阶差分 → 起音强度（beat 处能量上升最猛）
	const onset = new Float32Array(n);
	for (let i = 1; i < n; i++) {
		const d = energy[i] - energy[i - 1];
		onset[i] = d > 0 ? d : 0;
	}
	// 去均值，避免直流分量把自相关拉平
	let mean = 0;
	for (let i = 0; i < n; i++) mean += onset[i];
	mean /= n;
	for (let i = 0; i < n; i++) onset[i] -= mean;

	const framesPerSec = 1000 / frameMs;
	const minLag = Math.round((60 / MAX_BPM) * framesPerSec);
	const maxLag = Math.round((60 / MIN_BPM) * framesPerSec);

	let bestLag = 0;
	let bestScore = -Infinity;
	const scores: number[] = [];
	for (let lag = minLag; lag <= maxLag; lag++) {
		let s = 0;
		for (let i = 0; i + lag < n; i++) s += onset[i] * onset[i + lag];
		s /= n - lag;
		scores[lag] = s;
		if (s > bestScore) {
			bestScore = s;
			bestLag = lag;
		}
	}
	if (!bestLag || bestScore <= 0) return null;

	// 置信度：主峰相对"背景中位数"的突出度（prominence）。
	// 旧做法 bestScore/(avg*3) 在真实音乐上系统性偏低（avg 被主峰自身抬高），
	// 导致 confidence 常年 <0.2 被信任门槛挡掉 → 永不变速。改用中位数做背景基线。
	const bg: number[] = [];
	for (let lag = minLag; lag <= maxLag; lag++) bg.push(scores[lag] ?? 0);
	bg.sort((a, b) => a - b);
	const median = bg[Math.floor(bg.length / 2)] ?? 0;
	const confidence =
		bestScore > 0 ? Math.min(1, Math.max(0, (bestScore - median) / bestScore)) : 0;

	const bpm = 60 / (bestLag / framesPerSec);

	// 相位：在周期内找让起音总和最大的偏移
	let bestPhase = 0;
	let bestPhaseScore = -Infinity;
	for (let p = 0; p < bestLag; p++) {
		let s = 0;
		for (let i = p; i < n; i += bestLag) s += Math.max(0, onset[i]);
		if (s > bestPhaseScore) {
			bestPhaseScore = s;
			bestPhase = p;
		}
	}
	const beatOffset = bestPhase / framesPerSec;

	return {
		bpm: Math.round(bpm * 10) / 10,
		beatOffset,
		confidence: Math.round(confidence * 100) / 100,
	};
}

// Bound the response before allocating a decode buffer, including when
// the server ignores Range or streams without a declared length.
async function fetchTempo(url: string, slice: boolean): Promise<ArrayBuffer | null> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 10000);
	try {
		const r = await fetch(url, {signal: controller.signal, headers: slice ? {Range: `bytes=0-${SLICE_BYTES - 1}`} : {}});
		if (!r.ok || !r.body || Number(r.headers.get("Content-Length")) > MAX_FULL_BYTES) {
			controller.abort();
			return null;
		}
		const reader = r.body.getReader();
		const chunks: Uint8Array[] = [];
		let size = 0;
		for (;;) {
			const {value, done} = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > MAX_FULL_BYTES) { await reader.cancel(); return null; }
			chunks.push(value);
		}
		if (size < 1024) return null;
		const bytes = new Uint8Array(size);
		let at = 0;
		for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.length; }
		return bytes.buffer;
	} catch { return null; }
	finally { clearTimeout(timer); }
}

/** OfflineAudioContext 离线解码，不需要任何用户手势 */
async function decodeAudio(ab: ArrayBuffer): Promise<AudioBuffer | null> {
	try {
		const OAC =
			window.OfflineAudioContext ||
			(window as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext })
				.webkitOfflineAudioContext;
		if (!OAC) return null;
		// 构造参数里的 length 只占位，decodeAudioData 输出长度由音频本身决定
		const oc = new OAC(1, 1, 44100);
		return await oc.decodeAudioData(ab);
	} catch {
		return null;
	}
}

/** PCM → 20ms 一帧的 RMS 包络 */
function rmsEnvelope(buf: AudioBuffer): Float32Array {
	const sr = buf.sampleRate;
	const ch = buf.getChannelData(0);
	const frame = Math.max(1, Math.round((FRAME_MS / 1000) * sr));
	const nFrames = Math.floor(ch.length / frame);
	const env = new Float32Array(nFrames);
	for (let f = 0; f < nFrames; f++) {
		const off = f * frame;
		let sum = 0;
		for (let i = 0; i < frame; i++) {
			const v = ch[off + i];
			sum += v * v;
		}
		env[f] = Math.sqrt(sum / frame);
	}
	return env;
}

/** 离线取 BPM：Range 取前段 → 解码 → 20ms RMS 包络 → 自相关。全程不抛，失败返回 null */
async function analyzeOffline(url: string): Promise<TempoResult | null> {
	let ab = await fetchTempo(url, true);
	// 有的 CDN 忽略 Range 直接回整段：体积过大就丢弃，避免整首解码
	if (ab && ab.byteLength > MAX_FULL_BYTES) ab = null;
	let decoded = ab ? await decodeAudio(ab) : null;
	// Range 失败或解码失败 → 整段兜底（同样有体积上限）
	if (!decoded) {
		const full = await fetchTempo(url, false);
		decoded = full ? await decodeAudio(full) : null;
	}
	// 至少解出 4 秒才够算拍子
	if (!decoded || decoded.length < decoded.sampleRate * 4) return null;
	return estimate(rmsEnvelope(decoded), FRAME_MS);
}

/**
 * 分析一首歌的 BPM（离线解码，不需要用户手势）。
 * @param _fromEnd 兼容旧签名保留；离线方案统一取前段（beatOffset 相对曲首 0s）
 */
export async function analyzeTempo(
	key: string,
	url: string,
	_fromEnd: boolean,
): Promise<TempoResult | null> {
	key = trackKey(key);
	if (cache.has(key)) return cache.get(key) ?? null;
	if (tempoUnavailable(key, url)) return null;
	if (running.has(key)) return null;
	running.add(key);
	try {
		const res = await analyzeOffline(url);
		if (res) {
			failed.delete(key);
			if (cache.size >= 128) cache.delete(cache.keys().next().value!);
			cache.set(key, res);
			// 诊断：CDP 控制台可见每次分析结果（BPM / 拍点 / 置信度）
			console.info("[AMS tempo]", key, res);
		} else {
			console.info("[AMS tempo]", key, "null");
		}
		return res;
	} catch (e) {
		// 任何异常只记录、不抛：绝不能因为 BPM 分析把播放/渲染进程带崩
		console.info("[AMS tempo]", key, "err", e);
		return null;
	} finally {
		running.delete(key);
		if (!cache.has(key)) {
			if (failed.size >= 64) failed.delete(failed.keys().next().value!);
			failed.set(key, {url, until: performance.now() + 120000});
		}
	}
}

/** 后台预热，不阻塞任何流程；失败静默 */
export function warmTempo(key: string, url: string, fromEnd: boolean) {
	key = trackKey(key);
	if (!key || !url || cache.has(key) || running.has(key) || tempoUnavailable(key, url)) return;
	void analyzeTempo(key, url, fromEnd).catch(() => {});
}

// 调试用：把 BPM 缓存挂到 window，方便用 CDP 直接看分析结果
const dbg = window as unknown as Record<string, unknown>;
dbg.__AMS_TEMPO_CACHE__ = cache;
dbg.__AMS_TEMPO__ = { analyzeTempo, getCachedTempo, warmTempo };
