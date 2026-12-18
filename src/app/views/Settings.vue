<script setup lang="ts">
// 设置中心（用户指令 2026-10-28）：侧栏顶部三横线点进来就是这里。
// 版式遵循 macOS 系统设置的 inset grouped 结构（HIG Lists and tables）：
//   · 一个分组 = 一个圆角容器，组内行用 1px 分割线分隔，行本身不铺背景色；
//   · 组标题放在容器**外部**上方，小号次级文字；
//   · 行高统一，标签左对齐、控件右对齐，行内留白靠 padding 而不是行间距。
// 原则：只放"真的会生效"的项——每项直接改根节点上的设计令牌，不做假的本地开关。
import { computed, onBeforeUnmount, onDeactivated, onMounted, reactive, ref } from "vue";
import { useSettings, detectPerfLevel, type ThemeMode, type SidebarWidth, type CrossfadeMode, type PerfMode } from "../theme";
import Glass from "../components/Glass.vue";
import { amllGet, amllSet } from "../amllConfig";
import { closeAMLlyricPage, isAMLLyricOpen } from "../ui";
import {
	findShortcutConflict,
	formatShortcut,
	keyboardEventToShortcut,
	setShortcutRecording,
	type ShortcutAction,
} from "../shortcuts";

const shortcutRows: { action: ShortcutAction; label: string }[] = [
	{ action: "togglePlayback", label: "播放 / 暂停" },
	{ action: "previousTrack", label: "上一首" },
	{ action: "nextTrack", label: "下一首" },
];
const SHORTCUT_LABELS: Record<ShortcutAction, string> = {
	togglePlayback: "播放 / 暂停",
	previousTrack: "上一首",
	nextTrack: "下一首",
};
const {
	settings,
	setTheme,
	setGlass,
	setSidebar,
	setContentTint,
	setShowVolume,
	setReduceMotion,
	setPerfMode,
	setCrossfadeMode,
	setCrossfadeSec,
	setAutoMixExtendedTempo,
	setBeatMotion,
	setBeatGlow,
	setBeatMaskGlow,
	setBeatStrength,
	setShortcut,
	resetShortcuts,
} = useSettings();

// 性能档：自动按显卡判定；省电档专为核显 / 3 代 i5 等弱机
const perfModes: { v: PerfMode; label: string }[] = [
	{ v: "auto", label: "自动" },
	{ v: "low", label: "省电" },
	{ v: "mid", label: "均衡" },
	{ v: "high", label: "高质量" },
];
const detectedLevel = detectPerfLevel();
const PERF_LABEL: Record<string, string> = { low: "省电", mid: "均衡", high: "高质量" };
const perfHint = computed(() => {
	if (settings.perfMode === "auto")
		return `自动选择：${PERF_LABEL[detectedLevel]}`;
	if (settings.perfMode === "low")
		return "关闭实时模糊，使用静态歌词背景";
	if (settings.perfMode === "mid") return "减少模糊与常驻动画";
	return "保留全部效果";
});

// Apple「歌曲过渡」三态：关闭 / 自动过渡 / 交叉渐入渐出
const crossfadeModes: { v: CrossfadeMode; label: string }[] = [
	{ v: "off", label: "关闭" },
	{ v: "automix", label: "自动过渡" },
	{ v: "crossfade", label: "交叉渐入渐出" },
];

function onCrossfadeSec(e: Event) {
	setCrossfadeSec(Number((e.target as HTMLInputElement).value));
}
function onBeatStrength(e: Event) {
	setBeatStrength(Number((e.target as HTMLInputElement).value));
}

const modes: { v: ThemeMode; label: string }[] = [
	{ v: "auto", label: "跟随网易云" },
	{ v: "light", label: "浅色" },
	{ v: "dark", label: "深色" },
];

const sidebarOpts: { v: SidebarWidth; label: string }[] = [
	{ v: "narrow", label: "窄" },
	{ v: "default", label: "标准" },
	{ v: "wide", label: "宽" },
];

const glassLabel = computed(() => {
	const v = settings.glass;
	if (v <= 15) return "极透";
	if (v <= 35) return "通透";
	if (v <= 60) return "标准";
	if (v <= 80) return "偏实";
	return "很实";
});

function onGlass(e: Event) {
	setGlass(Number((e.target as HTMLInputElement).value));
}

// ---- 歌词背景（流体效果）与歌词动效：真实读写 AMLL 的配置 ----
// 这些值存在 AMLL 插件（bncm）的 amll-data/amll-settings.json，通过 window 事件桥
// 直接写进 AMLL 的 jotai globalStore，改动即时作用于歌词页背景/歌词行。
type BgType = "liquid-eplor" | "mesh-liquid" | "new-liquid-eplor" | "custom-solid-color";
const bgTypes: { v: BgType; label: string }[] = [
	{ v: "liquid-eplor", label: "流体" },
	{ v: "mesh-liquid", label: "网格" },
	{ v: "new-liquid-eplor", label: "新流体" },
	{ v: "custom-solid-color", label: "纯色" },
];
const amll = reactive({
	enableBackground: true,
	backgroundType: "liquid-eplor" as BgType,
	flowSpeed: 2,
	maxFps: 30,
	renderScale: 0.5,
	staticMode: false,
	lyricBlur: true,
	lyricScale: true,
	lyricSpring: true,
});
const AMLL_KEYS: Record<keyof typeof amll, string> = {
	enableBackground: "enable-background",
	backgroundType: "background-type",
	flowSpeed: "background-flow-speed",
	maxFps: "background-max-fps",
	renderScale: "background-render-scale",
	staticMode: "background-static-mode",
	lyricBlur: "lyric-blur-effect",
	lyricScale: "lyric-scale-effect",
	lyricSpring: "lyric-spring-effect",
};
onMounted(async () => {
	// 从歌词页进入设置时，AMLL 全屏画布仍在最上层，设置页被壳的
	// `body.ams-lyric-covered` 规则隐藏，用户看到的就是“点设置没反应”。
	// 先完整关闭歌词页，再挂载设置内容。
	if (isAMLLyricOpen()) await closeAMLlyricPage();
	for (const k of Object.keys(AMLL_KEYS) as (keyof typeof amll)[]) {
		const v = await amllGet(AMLL_KEYS[k]);
		if (v !== undefined && v !== null) (amll as any)[k] = v;
	}
});
const shortcutRecording = ref<ShortcutAction | null>(null);
const shortcutNotice = ref("");

function finishShortcutRecording() {
	shortcutRecording.value = null;
	setShortcutRecording(null);
}

function startShortcutRecording(action: ShortcutAction) {
	shortcutNotice.value = "";
	if (shortcutRecording.value === action) {
		finishShortcutRecording();
		return;
	}
	shortcutRecording.value = action;
	setShortcutRecording(action);
}

function onShortcutRecorderKeyDown(event: KeyboardEvent) {
	const action = shortcutRecording.value;
	if (!action) return;
	event.preventDefault();
	event.stopPropagation();
	event.stopImmediatePropagation();
	if (event.key === "Escape") {
		finishShortcutRecording();
		shortcutNotice.value = "已取消快捷键录制";
		return;
	}
	const binding = keyboardEventToShortcut(event);
	if (!binding) return;
	const conflict = findShortcutConflict(settings.shortcuts, action, binding);
	if (conflict) {
		shortcutNotice.value = `与「${SHORTCUT_LABELS[conflict]}」冲突，请按另一组按键`;
		return;
	}
	if (!setShortcut(action, binding)) {
		shortcutNotice.value = "快捷键未保存，请重试";
		return;
	}
	shortcutNotice.value = `已更新「${SHORTCUT_LABELS[action]}」快捷键`;
	finishShortcutRecording();
}

function resetShortcutSettings() {
	finishShortcutRecording();
	resetShortcuts();
	shortcutNotice.value = "已恢复默认快捷键";
}

onMounted(() => {
	window.addEventListener("keydown", onShortcutRecorderKeyDown, true);
	window.addEventListener("blur", finishShortcutRecording);
});
onDeactivated(finishShortcutRecording);
onBeforeUnmount(() => {
	window.removeEventListener("keydown", onShortcutRecorderKeyDown, true);
	window.removeEventListener("blur", finishShortcutRecording);
	finishShortcutRecording();
});

function setAmll<K extends keyof typeof amll>(k: K, v: (typeof amll)[K]) {
	(amll as any)[k] = v;
	amllSet(AMLL_KEYS[k], v);
}
function onAmllNum(k: "flowSpeed" | "maxFps" | "renderScale", e: Event) {
	setAmll(k, Number((e.target as HTMLInputElement).value) as any);
}

function restoreNative() {
	if (confirm("恢复网易云音乐原生界面并卸载 AppleMusicShell？")) {
		(window as any).__AMS_RESTORE__?.();
	}
}
</script>

<template>
	<div class="am-view am-settings">
		<header class="am-view-head"><h1>设置</h1></header>

		<section class="am-set-section">
			<h2 class="am-set-title">外观</h2>
			<Glass class="am-set-card" variant="panel">
				<div class="am-set-row">
					<div class="lbl">
						<span>主题</span>
					</div>
					<div class="am-seg">
						<button
							v-for="m in modes"
							:key="m.v"
							:class="{ on: settings.themeMode === m.v }"
							@click="setTheme(m.v)"
						>
							{{ m.label }}
						</button>
					</div>
				</div>

				<div class="am-set-row">
					<div class="lbl">
						<span>毛玻璃强度</span>
					</div>
					<div class="am-slider">
						<input
							type="range"
							min="0"
							max="100"
							step="1"
							:value="settings.glass"
							@input="onGlass"
						/>
						<em>{{ glassLabel }}</em>
					</div>
				</div>

				<div class="am-set-row">
					<div class="lbl">
						<span>内容区跟随专辑色</span>
					</div>
					<button
						class="am-switch"
						:class="{ on: settings.contentTint }"
						:aria-pressed="settings.contentTint"
						@click="setContentTint(!settings.contentTint)"
					>
						<i></i>
					</button>
				</div>

				<div class="am-set-row">
					<div class="lbl">
						<span>侧栏宽度</span>
					</div>
					<div class="am-seg">
						<button
							v-for="s in sidebarOpts"
							:key="s.v"
							:class="{ on: settings.sidebar === s.v }"
							@click="setSidebar(s.v)"
						>
							{{ s.label }}
						</button>
					</div>
				</div>
				<div class="am-set-row">
					<div class="lbl">
						<span>显示音量条</span>
					</div>
					<button
						class="am-switch"
						:class="{ on: settings.showVolume }"
						:aria-pressed="settings.showVolume"
						@click="setShowVolume(!settings.showVolume)"
					>
						<i></i>
					</button>
				</div>
			</Glass>
		</section>

		<section class="am-set-section">
			<h2 class="am-set-title">播放与歌词</h2>
			<Glass class="am-set-card" variant="panel">
				<div class="am-set-row">
					<div class="lbl">
						<span>歌曲过渡</span>
					</div>
					<div class="am-seg">
						<button
							v-for="m in crossfadeModes"
							:key="m.v"
							:class="{ on: settings.crossfadeMode === m.v }"
							@click="setCrossfadeMode(m.v)"
						>
							{{ m.label }}
						</button>
					</div>
				</div>
				<div v-if="settings.crossfadeMode === 'automix'" class="am-set-row">
					<div class="lbl">
						<span>扩展变速范围（试验）</span>
						<small>0.75–1.25× · 需可靠对拍和保留音高</small>
					</div>
					<button type="button" class="am-switch" :class="{ on: settings.automixExtendedTempo }"
						:aria-pressed="settings.automixExtendedTempo" aria-label="扩展变速范围"
						@click="setAutoMixExtendedTempo(!settings.automixExtendedTempo)">
						<i></i>
					</button>
				</div>
				<div v-if="settings.crossfadeMode === 'crossfade'" class="am-set-row">
					<div class="lbl">
						<span>过渡时长</span>
					</div>
					<div class="am-slider sec">
						<input
							type="range"
							min="1"
							max="12"
							step="1"
							:value="settings.crossfadeSec"
							@input="onCrossfadeSec"
						/>
						<em>{{ settings.crossfadeSec }}秒</em>
					</div>
				</div>
				<div class="am-set-row">
					<div class="lbl">
						<span>减少动画</span>
					</div>
					<button
						class="am-switch"
						:class="{ on: settings.reduceMotion }"
						:aria-pressed="settings.reduceMotion"
						@click="setReduceMotion(!settings.reduceMotion)"
					>
						<i></i>
					</button>
				</div>
			</Glass>
		</section>


		<section class="am-set-section">
			<h2 class="am-set-title">歌词背景</h2>
			<Glass class="am-set-card" variant="panel">
				<div class="am-set-row">
					<div class="lbl">
						<span>动态背景</span>
					</div>
					<button
						class="am-switch"
						:class="{ on: amll.enableBackground }"
						:aria-pressed="amll.enableBackground"
						@click="setAmll('enableBackground', !amll.enableBackground)"
					><i></i></button>
				</div>
				<div class="am-set-row">
					<div class="lbl"><span>背景类型</span></div>
					<div class="am-seg">
						<button
							v-for="b in bgTypes"
							:key="b.v"
							:class="{ on: amll.backgroundType === b.v }"
							@click="setAmll('backgroundType', b.v)"
						>{{ b.label }}</button>
					</div>
				</div>
				<div class="am-set-row">
					<div class="lbl"><span>流动速度</span></div>
					<div class="am-slider">
						<input type="range" min="0.2" max="6" step="0.1" :value="amll.flowSpeed" @input="onAmllNum('flowSpeed', $event)" />
						<em>{{ amll.flowSpeed.toFixed(1) }}</em>
					</div>
				</div>
				<div class="am-set-row">
					<div class="lbl"><span>最大帧率</span></div>
					<div class="am-slider">
						<input type="range" min="15" max="60" step="5" :value="amll.maxFps" @input="onAmllNum('maxFps', $event)" />
						<em>{{ amll.maxFps }} fps</em>
					</div>
				</div>
				<div class="am-set-row">
					<div class="lbl"><span>渲染精度</span><small>降低精度会使画面变模糊</small></div>
					<div class="am-slider">
						<input type="range" min="0.25" max="1" step="0.05" :value="amll.renderScale" @input="onAmllNum('renderScale', $event)" />
						<em>{{ Math.round(amll.renderScale * 100) }}%</em>
					</div>
				</div>
				<div class="am-set-row">
					<div class="lbl"><span>静态背景</span><small>保留配色，停止流动</small></div>
					<button
						class="am-switch"
						:class="{ on: amll.staticMode }"
						:aria-pressed="amll.staticMode"
						@click="setAmll('staticMode', !amll.staticMode)"
					><i></i></button>
				</div>
			</Glass>
		</section>

		<section class="am-set-section">
			<h2 class="am-set-title">背景鼓点</h2>
			<Glass class="am-set-card" variant="panel">
				<div class="am-set-row">
					<div class="lbl"><span>背景跳动</span></div>
					<button
						class="am-switch"
						:class="{ on: settings.beatMotion }"
						:aria-pressed="settings.beatMotion"
						@click="setBeatMotion(!settings.beatMotion)"
					><i></i></button>
				</div>
				<div class="am-set-row">
					<div class="lbl"><span>背景发光</span><small>背景自身发光</small></div>
					<button
						class="am-switch"
						:class="{ on: settings.beatGlow }"
						:aria-pressed="settings.beatGlow"
						@click="setBeatGlow(!settings.beatGlow)"
					><i></i></button>
				</div>
				<div class="am-set-row">
					<div class="lbl"><span>白色光晕</span><small>叠加白色光晕</small></div>
					<button
						class="am-switch"
						:class="{ on: settings.beatMaskGlow }"
						:aria-pressed="settings.beatMaskGlow"
						@click="setBeatMaskGlow(!settings.beatMaskGlow)"
					><i></i></button>
				</div>
				<div class="am-set-row">
					<div class="lbl"><span>鼓点强度</span></div>
					<div class="am-slider">
						<input
							type="range"
							min="0"
							max="100"
							step="1"
							:value="settings.beatStrength"
							@input="onBeatStrength"
						/>
						<em>{{ settings.beatStrength }}%</em>
					</div>
				</div>
			</Glass>
		</section>

		<section class="am-set-section">
			<h2 class="am-set-title">歌词动效</h2>
			<Glass class="am-set-card" variant="panel">
				<div class="am-set-row">
					<div class="lbl"><span>模糊非当前歌词</span></div>
					<button
						class="am-switch"
						:class="{ on: amll.lyricBlur }"
						:aria-pressed="amll.lyricBlur"
						@click="setAmll('lyricBlur', !amll.lyricBlur)"
					><i></i></button>
				</div>
				<div class="am-set-row">
					<div class="lbl"><span>放大当前歌词</span></div>
					<button
						class="am-switch"
						:class="{ on: amll.lyricScale }"
						:aria-pressed="amll.lyricScale"
						aria-label="放大当前歌词"
						@click="setAmll('lyricScale', !amll.lyricScale)"
					><i></i></button>
				</div>
				<div class="am-set-row">
					<div class="lbl"><span>弹簧动画</span></div>
					<button
						class="am-switch"
						:class="{ on: amll.lyricSpring }"
						:aria-pressed="amll.lyricSpring"
						@click="setAmll('lyricSpring', !amll.lyricSpring)"
					><i></i></button>
				</div>
			</Glass>
		</section>

		<section class="am-set-section">
			<h2 class="am-set-title">快捷键</h2>
			<Glass class="am-set-card" variant="panel">
				<div v-for="row in shortcutRows" :key="row.action" class="am-set-row">
					<div class="lbl">
						<span>{{ row.label }}</span>
					</div>
					<button
						class="am-shortcut-capture"
						:class="{ recording: shortcutRecording === row.action }"
						:aria-pressed="shortcutRecording === row.action"
						@click="startShortcutRecording(row.action)"
					>
						{{ shortcutRecording === row.action ? "请按新快捷键…" : formatShortcut(settings.shortcuts[row.action]) }}
					</button>
				</div>
				<div class="am-shortcut-note" aria-live="polite">
					<span>{{ shortcutNotice || (shortcutRecording ? "按 Esc 取消" : "") }}</span>
					<button class="am-shortcut-reset" @click="resetShortcutSettings">恢复默认</button>
				</div>
			</Glass>
		</section>

		<section class="am-set-section">
			<h2 class="am-set-title">性能</h2>
			<Glass class="am-set-card" variant="panel">
				<div class="am-set-row">
					<div class="lbl">
						<span>性能模式</span>
						<small v-if="settings.perfMode !== 'high'">{{ perfHint }}</small>
					</div>
					<div class="am-seg">
						<button
							v-for="p in perfModes"
							:key="p.v"
							:class="{ on: settings.perfMode === p.v }"
							@click="setPerfMode(p.v)"
						>{{ p.label }}</button>
					</div>
				</div>
			</Glass>
		</section>

		<section class="am-set-section">
			<h2 class="am-set-title">恢复</h2>
			<Glass class="am-set-card" variant="panel">
				<div class="am-set-row">
					<div class="lbl">
						<span>恢复网易云音乐原生界面</span>
						<small>将卸载 AppleMusicShell</small>
					</div>
					<button class="am-danger" @click="restoreNative">恢复原生</button>
				</div>
			</Glass>
		</section>

		<section class="am-set-section">
			<h2 class="am-set-title">关于</h2>
			<Glass class="am-set-card" variant="panel">
				<div class="am-set-row about">
					<p class="am-about"><strong>AppleMusicShell v0.2.0</strong></p>
					<ul class="am-about-list">
						<li>
							<span>作者 GitHub</span>
							<a href="https://github.com/DUQiXun" target="_blank" rel="noreferrer">github.com/DUQiXun</a>
						</li>
						<li>
							<span>插件框架</span>
							<a href="https://github.com/BetterNCM/BetterNCM" target="_blank" rel="noreferrer">BetterNCM</a>
						</li>
						<li>
							<span>歌词页</span>
							<a href="https://github.com/Steve-xmh/applemusic-like-lyrics" target="_blank" rel="noreferrer">Apple Music-like lyrics</a>
						</li>
						<li>
							<span>界面参考</span>
							<a href="https://github.com/qier222/YesPlayMusic" target="_blank" rel="noreferrer">YesPlayMusic</a>
						</li>
					</ul>
				</div>
			</Glass>
		</section>

	</div>
</template>

<style lang="scss" scoped>
// 设置页整体收窄到 macOS 系统设置窗口的阅读宽度（HIG Settings / Lists and tables）
.am-settings {
	max-width: 680px;
}
.am-set-section {
	margin: 0 0 var(--am-space-6);
}
// 组标题在容器外（macOS 系统设置 / inset grouped 的做法），不塞进卡片里
.am-set-title {
	font-size: var(--am-fs-body);
	font-weight: var(--am-fw-semibold);
	color: var(--am-label-2);
	letter-spacing: var(--am-track-body);
	margin: 0 0 7px 4px;
}
.am-set-card {
	display: block; // Glass content 继承 display
	border-radius: var(--am-radius-settings);
	overflow: hidden;
}
.am-set-row {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: var(--am-space-4);
	min-height: 46px;
	padding: 10px 14px;
	font-size: var(--am-fs-body);
	// 行本身不铺背景：分组靠容器 + 分割线表达，这是 Apple 的分组列表做法。
	// 每行一个色块会把界面切成碎片（视觉噪音），也是"看起来像 AI 生成"的主因。
	& + .am-set-row {
		border-top: 1px solid var(--am-sep);
	}
	&.about {
		display: block;
		padding: 12px 14px;
	}
}
.lbl {
	display: flex;
	flex-direction: column;
	gap: 2px;
	min-width: 0;
	span {
		font-size: var(--am-fs-body);
		font-weight: var(--am-fw-regular);
		line-height: var(--am-lh-body);
		letter-spacing: var(--am-track-body);
	}
	small {
		font-size: var(--am-fs-subheadline);
		color: var(--am-label-2);
		line-height: 1.4;
	}
}
.am-value {
	flex: 0 0 auto;
	font-size: var(--am-fs-callout);
	color: var(--am-label-3);
}
// 分段控件：容器用中性 fill，选中段为浮起白胶囊 + 细阴影（macOS segmented control 观感）
.am-seg {
	display: flex;
	gap: 2px;
	background: var(--am-fill-1);
	border-radius: var(--am-radius-seg);
	padding: 2px;
	flex: 0 0 auto;
	box-shadow: inset 0 0 0 0.5px rgba(0, 0, 0, 0.04);
	button {
		padding: 4px 12px;
		border-radius: var(--am-radius-seg-inner);
		font-size: var(--am-fs-callout);
		font-weight: var(--am-fw-medium);
		color: var(--am-label);
		white-space: nowrap;
		transition: background 150ms var(--am-ease-hover), color 150ms var(--am-ease-hover),
			box-shadow 150ms var(--am-ease-hover);
		&:hover {
			background: var(--am-hover);
		}
		&.on {
			background: var(--am-control-bg);
			box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12), 0 0 0 0.5px rgba(0, 0, 0, 0.06);
			font-weight: var(--am-fw-semibold);
			&:hover {
				background: var(--am-control-bg);
			}
		}
		&:focus-visible {
			outline: none;
			box-shadow: var(--am-focus-ring);
		}
	}
}
// 滑块：macOS 细轨 + 白圆钮，数值右对齐等宽数字
.am-slider {
	display: flex;
	align-items: center;
	gap: 10px;
	flex: 0 0 auto;
	width: 200px;
	input[type="range"] {
		flex: 1;
		height: 4px;
		appearance: none;
		border-radius: 2px;
		background: var(--am-fill-2);
		outline: none;
		&::-webkit-slider-thumb {
			appearance: none;
			width: 14px;
			height: 14px;
			border-radius: 50%;
			background: #fff;
			box-shadow: 0 1px 3px rgba(0, 0, 0, 0.28), 0 0 0 0.5px rgba(0, 0, 0, 0.06);
			cursor: pointer;
			transition: transform 120ms var(--am-ease-hover);
		}
		&:hover::-webkit-slider-thumb {
			transform: scale(1.08);
		}
		&:focus-visible::-webkit-slider-thumb {
			box-shadow: var(--am-focus-ring);
		}
	}
	em {
		font-style: normal;
		font-size: var(--am-fs-subheadline);
		color: var(--am-label-2);
		font-variant-numeric: tabular-nums;
		width: 30px;
		text-align: right;
	}
}
// 「秒钟」滑块右侧显示“N秒”，比玻璃强度那行的两字标签略宽
.am-slider.sec em {
	width: auto;
	min-width: 34px;
}
// Apple 风格开关：38×22 胶囊 + 18px 白色圆钮，打开态用强调色（controlAccentColor 语义）
.am-switch {
	width: 38px;
	height: 22px;
	border-radius: var(--am-pill-radius);
	background: var(--am-switch-off);
	box-shadow: inset 0 0 0 0.5px rgba(0, 0, 0, 0.06);
	position: relative;
	flex: 0 0 auto;
	transition: background 200ms var(--am-ease-hover);
	i {
		position: absolute;
		top: 2px;
		left: 2px;
		width: 18px;
		height: 18px;
		border-radius: 50%;
		background: #fff;
		box-shadow: 0 1px 3px rgba(0, 0, 0, 0.28);
		transition: transform 220ms var(--am-ease-page);
	}
	&.on {
		background: var(--am-switch-on);
		box-shadow: none;
		i {
			transform: translateX(16px);
		}
	}
	&:focus-visible {
		outline: none;
		box-shadow: var(--am-focus-ring);
	}
}
.am-shortcut-capture {
	min-width: 118px;
	padding: 5px 10px;
	border-radius: var(--am-radius-control);
	background: var(--am-fill-1);
	color: var(--am-label);
	font-size: var(--am-fs-callout);
	font-weight: var(--am-fw-medium);
	white-space: nowrap;
	transition: background 150ms var(--am-ease-hover), color 150ms var(--am-ease-hover), box-shadow 150ms var(--am-ease-hover);
	&:hover {
		background: var(--am-hover);
	}
	&.recording {
		color: var(--am-accent);
		background: var(--am-accent-soft);
		box-shadow: var(--am-focus-ring);
	}
	&:focus-visible {
		outline: none;
		box-shadow: var(--am-focus-ring);
	}
}
.am-shortcut-note {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: var(--am-space-4);
	padding: 9px 14px;
	border-top: 1px solid var(--am-sep);
	font-size: var(--am-fs-subheadline);
	color: var(--am-label-3);
}
.am-shortcut-reset {
	flex: 0 0 auto;
	padding: 4px 9px;
	border-radius: var(--am-radius-control);
	color: var(--am-accent);
	font-size: var(--am-fs-callout);
	font-weight: var(--am-fw-medium);
	&:hover {
		background: var(--am-accent-soft);
	}
	&:focus-visible {
		outline: none;
		box-shadow: var(--am-focus-ring);
	}
}
// 破坏性操作：红字 + hover 轻红底（macOS 破坏性按钮观感）
.am-danger {
	color: var(--am-accent);
	font-weight: var(--am-fw-medium);
	font-size: var(--am-fs-body);
	flex: 0 0 auto;
	padding: 4px 10px;
	border-radius: var(--am-radius-control);
	transition: background 150ms var(--am-ease-hover);
	&:hover {
		background: var(--am-accent-soft);
	}
	&:focus-visible {
		outline: none;
		box-shadow: var(--am-focus-ring);
	}
}
.am-about {
	font-size: var(--am-fs-callout);
	color: var(--am-label-2);
	line-height: 1.6;
	margin: 0;
	a {
		color: var(--am-accent);
		&:hover {
			text-decoration: underline;
		}
	}
}
.am-about-list {
	display: flex;
	flex-direction: column;
	gap: 8px;
	margin: 12px 0 0;
	padding: 0;
	list-style: none;
	font-size: var(--am-fs-callout);
	color: var(--am-label-2);
	line-height: 1.5;
	li {
		display: flex;
		flex-wrap: wrap;
		gap: 6px;
	}
	span {
		flex: 0 0 auto;
		min-width: 62px;
		color: var(--am-label-3);
	}
	a {
		color: var(--am-accent);
		&:hover {
			text-decoration: underline;
		}
	}
}
.am-donate {
	display: flex;
	align-items: center;
	gap: 22px;
	padding: 4px 2px;
}
.am-donate-qr {
	width: 154px;
	height: 154px;
	object-fit: cover;
	border-radius: 12px;
	flex: 0 0 auto;
	background: #fff;
}
.am-donate-copy {
	min-width: 0;
}
.am-donate-hint {
	margin: 8px 0 0;
	font-size: var(--am-fs-caption);
	color: var(--am-label-3);
}
// 关于页底部单独的文字按钮，不铺卡片、不显示二维码。
.am-support-link {
	margin: 10px 0 0 4px;
	padding: 0;
	font-size: var(--am-fs-callout);
	color: var(--am-accent);
	background: transparent;
	&:hover {
		text-decoration: underline;
	}
}
</style>
