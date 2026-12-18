// 自动过渡（crossfade）
//
// 说明一件事实：本**单流**模块做不到真正的双流交叉淡化——那需要两首歌同时解码并
// 混音，网易云播放通道（audioplayer.*）一次只播一路，没有第二个解码器。
// 真·双轨混音见 dual-crossfade.ts（用隐藏 <audio> 拉第二路）。
//
// 这里做的是单流播放器的通用兜底方案：
//   结束前 N 秒把音量按等功率曲线淡出到 0 → 切歌 → 再在 N 秒内等功率淡入回原音量。
// 听感上接近交叉过渡（上一首渐弱、下一首渐强），且完全可控、可随时取消。
//
// "长度允许才过渡"（用户要求）：
//   · 总时长必须 > 3×淡出时长（短歌/试听片段不做）
//   · 剩余时间必须 > 0 且能读到时长（读不到就正常切）
//   · 用户拖进度条跳走时，立刻取消淡出、恢复音量
import { ncmControls } from "./controls";
import { playback, useNCMStore } from "./store";

const TICK = 100;

export interface CrossfadeOptions {
	enabled: () => boolean;
	fadeMs: () => number;
	/** 双轨模块（dual-crossfade）是否正在接管音量。true 时本单流实现让位，
	 *  避免双轨与单流同时改音量互相打架。 */
	dualActive?: () => boolean;
}

let started = false;

export function startCrossfade(opt: CrossfadeOptions) {
	if (started) return;
	started = true;

	let timer: number | undefined;
	let phase: "idle" | "out" | "in" = "idle";
	let t0 = 0;
	let fromVol = 0;
	/** 用户期望音量（0-1）。淡出期间冻结，避免被自己写入的值带跑。 */
	let targetVol = 1;
	let lastTrackId = "";
	/** 最近一次非零音量：淡出到 0 后必须能恢复（同 dual-crossfade 的安全阀） */
	let lastGoodVol = 1;
	/** 我们自己把音量写成 0 的时刻 */
	let zeroedAt = 0;

	const clamp = (v: number) => Math.max(0, Math.min(1, v));
	const setVol = (v: number) => {
		const c = clamp(v);
		ncmControls.setVolume(c);
		if (c > 0.02) {
			lastGoodVol = c;
			zeroedAt = 0;
		} else if (c <= 0.001) {
			zeroedAt = Date.now();
		}
	};
	/** 装了 LibFrontendPlay 的话，AMLL 插件里那套 1000 行的双轨混音引擎
	 * （节拍对齐 + 变速匹配）会接管；这里必须让位，否则两边同时改音量会打架。 */
	const lfpPresent = () =>
		!!(window as unknown as { loadedPlugins?: Record<string, unknown> })
			.loadedPlugins?.LibFrontendPlay;
	// 等功率（equal-power）交叉曲线，与 Apple 交叉渐入渐出的听感一致：
	//   fadeOutGain(p)=cos(p·π/2)  p: 淡出进度 0→1，增益 1→0
	//   fadeInGain(p) =sin(p·π/2)  p: 淡入进度 0→1，增益 0→1
	// 两者平方和恒为 1，交叉中点总响度不塌陷。旧的平方曲线（k²）中点会掉约 3dB。
	const fadeOutGain = (p: number) => Math.cos((p * Math.PI) / 2);
	const fadeInGain = (p: number) => Math.sin((p * Math.PI) / 2);

	function restore() {
		phase = "idle";
		setVol(targetVol);
	}
	function tick() {
		// 双轨模块正在接管时让位（它自带单流回退逻辑），否则两边同时改音量会打架。
		if (opt.dualActive?.()) {
			if (phase !== "idle") restore();
			return;
		}
		// 有 LFP 就让 AMLL 的真·双轨混音接管，本实现整体停手
		if (lfpPresent()) {
			if (phase !== "idle") restore();
			return;
		}
		const ncm = useNCMStore();
		const track = ncm.track;
		if (!track) return;

		const dur = track.durationMs ?? 0;
		const remain = dur - playback.position;
		const fadeMs = opt.fadeMs();

		// 安全阀：0 是我们写的，超时未恢复就强制拉回
		if (zeroedAt && phase === "idle" && Date.now() - zeroedAt > fadeMs + 1500) {
			setVol(lastGoodVol > 0.02 ? lastGoodVol : 0.8);
		}

		// —— 切歌检测 ——
		if (track.id !== lastTrackId) {
			const wasFading = phase === "out";
			lastTrackId = track.id;
			if (wasFading) {
				// 淡出刚好走完就换歌：从 0 淡入回来
				phase = "in";
				t0 = Date.now();
				fromVol = 0;
				setVol(0);
			}
			return;
		}

		// —— 淡入 ——
		if (phase === "in") {
			const k = Math.min(1, (Date.now() - t0) / fadeMs);
			if (k >= 1) {
				restore();
			} else {
				setVol(fromVol + (targetVol - fromVol) * fadeInGain(k));
			}
			return;
		}

		// 关掉过渡 / 暂停 / 时长不可用 → 若正在淡出则立刻恢复
		if (!opt.enabled() || playback.paused || dur <= 0) {
			if (phase === "out") restore();
			return;
		}

		// 长度不允许：短歌、试听、剩余时间超出范围
		const allowed = dur > fadeMs * 3 && remain > 0 && remain <= fadeMs * 1.05;
		if (!allowed) {
			// 用户拖走了 / 跳到别的段落 → 取消淡出
			if (phase === "out" && remain > fadeMs * 1.2) restore();
			return;
		}

		if (phase !== "out") {
			phase = "out";
			targetVol = playback.volume > 0 ? playback.volume : 1;
		}
		const k = Math.max(0, Math.min(1, remain / fadeMs)); // 剩余占比 1 → 0
		const p = 1 - k; // 淡出进度 0 → 1
		setVol(targetVol * fadeOutGain(p));
	}

	function loop() {
		try {
			tick();
		} catch {
			/* 单帧异常不影响播放 */
		}
	}

	// 平时用低频轮询省 CPU；进入淡出窗口后靠 100ms 心跳才够平滑。
	// 这里统一用 100ms：一次 tick 只是几次属性读 + 最多一次 dispatch，开销可忽略。
	timer = window.setInterval(loop, TICK);
	window.addEventListener("beforeunload", () => {
		if (timer) window.clearInterval(timer);
	});
}
