// 音频直链捕获（为真·双轨混音做地基）
//
// 背景：LibFrontendPlay 只适配网易云 2.x，3.1.42 上装不进去（实测：BetterNCM
// 直接不解包，它的劫持目标 `vendors~app~checkdata~download~login~mp~...chunk`
// 在 3.1.42 不存在）。所以 LFP 那条路是死的。
//
// 但是直链并没有藏起来 —— 它走的是**出站**的 channel.call，而不是入站回调：
//   channel.call("audioplayer.load", cb, [audioId, { musicurl, bitrate, songId, ... }])
//   channel.call("audioplayer.setFetchPreloadInfoResult", cb, [null, [{ params:{preloadIndex:1}, info:{ musicurl, songId } }]])
// 第二条就是**下一首的预加载直链**，切歌前就能拿到 —— 正好是做交叉淡化需要的。
//
// 这里只做"捕获 + 对外暴露"，不接管播放。接管音频输出（双 <audio> 混音、
// 变速、节拍对齐、交还原生时 seek 对齐）是下一步，且必须做成默认关闭的开关，
// 否则一旦有时序问题用户就没音乐听了。
export interface AudioSourceInfo {
	audioId: string;
	url: string;
	songId: string;
	bitrate: number;
	fileSize: number;
	at: number;
	/** 预加载序号（BUGS A4）：0 = 当前曲，>=1 = 下一首/下下一首 */
	preloadIndex: number;
	/** 预加载上下文里的当前曲 id（用于排除“自己和自己交叉”） */
	curPlayId: string;
}

const current: AudioSourceInfo[] = [];
const preloaded: AudioSourceInfo[] = [];

// Display observers receive no source URL and cannot affect native playback.
const qualityListeners = new Set<() => void>();
export function observeCapturedAudioQuality(listener: () => void) {
	qualityListeners.add(listener);
	return () => { qualityListeners.delete(listener); };
}
export function readCapturedAudioBitrate(songId: string, audioId: string): number | undefined {
	for (let i = current.length - 1; i >= 0; i--) {
		const row = current[i];
		if (String(row.audioId) !== audioId) continue;
		return row.songId === songId ? row.bitrate : undefined;
	}
	return undefined;
}

function push(list: AudioSourceInfo[], v: AudioSourceInfo, cap = 6) {
	list.push(v);
	if (list.length > cap) list.shift();
}

let hooked = false;

export function startAudioSourceCapture() {
	if (hooked) return;
	const ch = (window as unknown as { channel?: { call?: Function } }).channel;
	if (!ch || typeof ch.call !== "function") return;
	hooked = true;

	const orig = ch.call.bind(ch);
	ch.call = function (name: string, ...rest: unknown[]) {
		let capturedLoad = false;
		try {
			// 参数布局：call(name, callback, [args...])
			const args = rest[1] as unknown[] | undefined;
			if (Array.isArray(args)) {
				if (name === "audioplayer.load") {
					const [audioId, info] = args as [string, Record<string, unknown>];
					if (info && typeof info.musicurl === "string") {
						push(current, {
							audioId,
							url: info.musicurl,
							songId: String(info.songId ?? ""),
							bitrate: Number(info.bitrate ?? 0),
							fileSize: Number(info.fileSize ?? 0),
							at: Date.now(),
							preloadIndex: 0,
							curPlayId: String(info.songId ?? ""),
						});
						capturedLoad = true;
					}
				} else if (name === "audioplayer.setFetchPreloadInfoResult") {
					// 实测结构：call("audioplayer.setFetchPreloadInfoResult", null, [{ params:{...}, info:{ musicurl, songId } }])
					// 注意这里没有回调，rest[1] 本身就是条目数组（和 audioplayer.load 的
					// [audioId, info] 布局不同，之前按 args[1] 取导致一条都捕获不到）。
					const flat: unknown[] = [];
					for (const a of args) {
						if (Array.isArray(a)) flat.push(...a);
						else flat.push(a);
					}
					for (const it of flat) {
						const info = (it as { info?: Record<string, unknown> })?.info;
						const params = (it as { params?: Record<string, unknown> })?.params;
						if (info && typeof info.musicurl === "string") {
							push(preloaded, {
								audioId: "",
								url: info.musicurl,
								songId: String(info.songId ?? ""),
								bitrate: 0,
								fileSize: 0,
								at: Date.now(),
								// 实测：params.preloadIndex 与 params.curPlayId 才是“这是哪一首”的真相。
								// 旧代码只看 info.songId，结果拿到的是当前曲 → 自己和自己交叉。
								preloadIndex: Number(params?.preloadIndex ?? -1),
								curPlayId: String(params?.curPlayId ?? ""),
							});
						}
					}
				}
			}
		} catch {
			/* 捕获失败绝不影响播放 */
		}
		const result = orig(name, ...rest);
		if (capturedLoad && qualityListeners.size) queueMicrotask(() => {
			for (const listener of qualityListeners) {
				try { listener(); } catch { /* a display observer must not affect playback */ }
			}
		});
		return result;
	};

	// 调试/后续混音引擎读这里
	(window as unknown as Record<string, unknown>).__AMS_AUDIO_SRC__ = {
		current,
		preloaded,
		latest: () => current[current.length - 1] ?? null,
		/**
		 * 取“下一首”的预加载直链（BUGS A4）。
		 * 旧实现直接拿 preloaded 最后一条 —— 实测那条的 songId 是**当前曲**、
		 * preloadIndex 恒为 0，等于自己和自己交叉。
		 * 现在只接受：preloadIndex >= 1 且 songId 不等于当前曲，取最小 preloadIndex。
		 */
		next: (currentSongId?: string) => {
			const cur = String(currentSongId ?? "");
			// BUG 修复：实测 setFetchPreloadInfoResult 的 params.preloadIndex 并不可靠
			// （常见恒为 0 / 缺省）。旧实现用 `preloadIndex >= 1` 过滤，会把真正的
			// 下一首预加载也一起滤掉 → next() 恒为 null → 双轨永远走不到，只剩
			// "单流淡出"→ 用户听感就是"自动过渡跟没效果一样"。
			// 改为：从最新往回找 songId ≠ 当前曲的预加载条目（preloaded 里本就只可能
			// 是下一首/下下一首），并排除 5 分钟前的陈旧条目。
			const now = Date.now();
			for (let i = preloaded.length - 1; i >= 0; i--) {
				const p = preloaded[i];
				if (!p || !p.songId) continue;
				if (cur && p.songId === cur) continue; // 跳过“当前曲自己”
				if (now - p.at > 5 * 60 * 1000) continue; // 陈旧无用
				return p;
			}
			return null;
		},
	};
}
