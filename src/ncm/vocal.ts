// 人声段落识别（通用，不针对某首歌）：
// 用网易云歌词接口的时间轴找“第一句人声开始”和“最后一句人声结束”。
// AutoMix 只在有人声结构时才用这两个点；纯音乐/纯伴奏没有歌词时自动退回节拍对齐。
// 歌词只取时间，不依赖歌词内容或歌名，因此对所有歌一致。
export interface VocalCue {
	startMs: number;
	endMs: number;
	lineCount: number;
}

const cache = new Map<string, VocalCue | null>();
const pending = new Map<string, Promise<VocalCue | null>>();

function parseTime(min: string, sec: string, frac?: string): number {
	const f = frac ? Number(`0.${frac}`) : 0;
	return Number(min) * 60_000 + Number(sec) * 1000 + f * 1000;
}

function parseLrc(raw: string): VocalCue | null {
	const lines: { t: number; text: string }[] = [];
	const re = /^\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]\s*(.*)$/;
	for (const line of raw.split(/\r?\n/)) {
		const m = line.match(re);
		if (!m) continue;
		const text = (m[4] || "").trim();
		if (!text) continue;
		// 过滤制作人员/版权信息，这些不是人声。
		if (/^(作词|作曲|编曲|制作人|监制|出品|录音|混音|母带|和声|OP|SP|词|曲)\s*[:：]/.test(text)) continue;
		const t = parseTime(m[1], m[2], m[3]);
		if (Number.isFinite(t)) lines.push({ t, text });
	}
	if (!lines.length) return null;
	lines.sort((a, b) => a.t - b.t);
	const startMs = lines[0].t;
	const last = lines[lines.length - 1];
	const endMs = last.t + 4000; // 最后一句通常持续 3~5s，没有下一句时间时取 4s
	return { startMs, endMs, lineCount: lines.length };
}

/** 异步取歌词时间轴；同 id 只请求一次。 */
export function warmVocal(id: string) {
	if (!id || cache.has(id) || pending.has(id)) return;
	const domain = (window as unknown as { APP_CONF?: { domain?: string } }).APP_CONF?.domain ?? "https://music.163.com";
	const url = `${domain}/api/song/lyric/v1?tv=0&lv=0&rv=0&kv=0&yv=0&ytv=0&yrv=0&cp=false&id=${encodeURIComponent(id)}`;
	const p = fetch(url)
		.then((r) => (r.ok ? r.json() : null))
		.then((j: { lrc?: { lyric?: string } } | null) => parseLrc(j?.lrc?.lyric || ""))
		.catch(() => null)
		.then((cue) => {
			cache.set(id, cue);
			return cue;
		})
		.finally(() => pending.delete(id));
	pending.set(id, p);
}

export function getVocalCue(id: string): VocalCue | null {
	return cache.get(id) ?? null;
}

/** 等歌词时间轴就绪（首次会触发请求）。AutoMix 计划必须等人声首尾，不能用 null 抢先算一次。 */
export function loadVocal(id: string): Promise<VocalCue | null> {
	warmVocal(id);
	const p = pending.get(id);
	if (p) return p;
	return Promise.resolve(cache.get(id) ?? null);
}

const dbg = window as unknown as Record<string, unknown>;
dbg.__AMS_VOCAL__ = { warmVocal, getVocalCue, cache };
