// 主题三档：浅/深/跟随网易云（ARCHITECTURE §7）。
// 跟随键：localStorage.currentTheme（amui/REFERENCE-V2.md §3 实证），兼容 NM_SETTING_THEME。
import { reactive, watch } from "vue";
import { amllSet } from "./amllConfig";
import {
	createDefaultShortcuts,
	findShortcutConflict,
	loadShortcutSettings,
	type ShortcutAction,
	type ShortcutBinding,
	type ShortcutSettings,
} from "./shortcuts";

const KEY = "ams-settings";

export type ThemeMode = "light" | "dark" | "auto";
export type SidebarWidth = "narrow" | "default" | "wide";
/** 性能档：auto=按显卡能力自动选；low=省电（核显/3 代 i5 等）；mid=均衡；high=高质量 */
export type PerfMode = "auto" | "low" | "mid" | "high";
export type PerfLevel = "low" | "mid" | "high";
/** 歌曲过渡三态（对齐 Apple Music「音乐 > 设置 > 播放 > 歌曲过渡」）：
 *  off = 关闭（不过渡）；automix = 自动过渡（像 DJ 一样无缝切换）；crossfade = 交叉渐入渐出 */
export type CrossfadeMode = "off" | "automix" | "crossfade";

export interface Settings {
	themeMode: ThemeMode;
	/** 毛玻璃强度 0-100：映射到玻璃 tint 的 alpha（越大越实、越小越透） */
	glass: number;
	sidebar: SidebarWidth;
	/** 侧栏宽度（像素，BUGS A5）：拖拽与三档按钮共用这一个字段 */
	sidebarPx: number;
	/** 内容区是否跟随当前专辑色（关掉=纯色内容区） */
	contentTint: boolean;
	/** 工具栏是否显示音量条 */
	showVolume: boolean;
	/** 减少动画（低配机 / 追求极致低占用时打开） */
	reduceMotion: boolean;
	/** 性能档（auto 按显卡自动；low 专为核显/3 代 i5 等弱机） */
	perfMode: PerfMode;
	/** 歌曲过渡模式（Apple 三态：关闭 / 自动过渡 / 交叉渐入渐出） */
	crossfadeMode: CrossfadeMode;
	/** 交叉渐入渐出时长（秒，Apple「秒钟」滑块范围 1-12） */
	crossfadeSec: number;
	automixExtendedTempo: boolean;
	/** 背景随鼓点跳动（缩放） */
	beatMotion: boolean;
	/** 背景自身发光（由背景自身生成的柔光层，不是整体提亮） */
	beatGlow: boolean;
	/** 背景遮罩发光（白色径向光晕层） */
	beatMaskGlow: boolean;
	/** 鼓点强度 0-100，统一控制上述三种效果幅度 */
	beatStrength: number;
	/** 可自定义的全局播放快捷键 */
	shortcuts: ShortcutSettings;
}

const DEFAULTS: Settings = {
	themeMode: "auto",
	glass: 45,
	sidebar: "default",
	sidebarPx: 232,
	contentTint: true,
	showVolume: true,
	reduceMotion: false,
	perfMode: "auto",
	// Apple 默认「自动过渡」打开（见支持页：自动过渡默认打开，可在队列中点按按钮关闭）
	crossfadeMode: "automix",
	crossfadeSec: 3,
	automixExtendedTempo: false,
	beatMotion: true,
	beatGlow: true,
	beatMaskGlow: true,
	beatStrength: 50,
	shortcuts: createDefaultShortcuts(),
};

/** 设置 schema 版本：用于把老安装的旧字段一次性迁移到新结构（见 load()）。
 *  v4：crossfade + dualCrossfade 两个布尔 → 三态 crossfadeMode（off/automix/crossfade）。
 *  v5：新增 perfMode 性能档（auto/low/mid/high）。
 *  v6：新增可自定义的全局播放快捷键。
 *  v7：保留已有配置兼容性。 */
const SCHEMA = 7;

const SIDEBAR_W: Record<SidebarWidth, string> = {
	narrow: "200px",
	default: "232px",
	wide: "272px",
};

/** 侧栏宽度夹取范围（BUGS A5）：太窄挤掉文字，太宽吃掉内容区 */
export const SIDEBAR_MIN = 200;
export const SIDEBAR_MAX = 360;
export function clampSidebarPx(v: number): number {
	return Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, Math.round(v)));
}

const settings = reactive<Settings>(load());

function load(): Settings {
	try {
		const raw = JSON.parse(localStorage.getItem(KEY) ?? "{}");
		return {
			themeMode:
				raw.themeMode === "dark" || raw.themeMode === "light"
					? raw.themeMode
					: "auto",
			glass:
				typeof raw.glass === "number" && raw.glass >= 0 && raw.glass <= 100
					? raw.glass
					: DEFAULTS.glass,
			sidebar:
				raw.sidebar === "narrow" || raw.sidebar === "wide"
					? raw.sidebar
					: "default",
			sidebarPx: (() => {
				if (typeof raw.sidebarPx === "number" && Number.isFinite(raw.sidebarPx)) {
					return clampSidebarPx(raw.sidebarPx);
				}
				// 老安装只有三档预设 → 折算成像素
				const preset =
					raw.sidebar === "narrow" || raw.sidebar === "wide" ? raw.sidebar : "default";
				return parseInt(SIDEBAR_W[preset as SidebarWidth], 10);
			})(),
			contentTint:
				typeof raw.contentTint === "boolean"
					? raw.contentTint
					: DEFAULTS.contentTint,
			showVolume:
				typeof raw.showVolume === "boolean"
					? raw.showVolume
					: DEFAULTS.showVolume,
			reduceMotion:
				typeof raw.reduceMotion === "boolean"
					? raw.reduceMotion
					: DEFAULTS.reduceMotion,
			perfMode:
				raw.perfMode === "low" ||
				raw.perfMode === "mid" ||
				raw.perfMode === "high"
					? raw.perfMode
					: "auto",
			// 三态迁移：新数据直接读 crossfadeMode；老数据（只有 crossfade/dualCrossfade
			// 两个布尔）按 Apple 语义折算：
			//   crossfade===false                     → off
			//   crossfade===true && dualCrossfade===true  → automix
			//   crossfade===true && dualCrossfade===false → crossfade
			//   两个字段都没有                        → automix（Apple 默认自动过渡开）
			crossfadeMode: (() => {
				const m = raw.crossfadeMode;
				if (m === "off" || m === "automix" || m === "crossfade") return m;
				if (raw.crossfade === false) return "off";
				if (raw.crossfade === true) {
					return raw.dualCrossfade === false ? "crossfade" : "automix";
				}
				return "automix";
			})(),
			// 秒钟滑块范围 1-12（Apple 规格）。老数据 2-8 落在范围内直接沿用。
			crossfadeSec: (() => {
				if (typeof raw.crossfadeSec === "number" && Number.isFinite(raw.crossfadeSec)) {
					return Math.max(1, Math.min(12, Math.round(raw.crossfadeSec)));
				}
				return DEFAULTS.crossfadeSec;
			})(),
			automixExtendedTempo: raw.automixExtendedTempo === true,
			beatMotion:
				typeof raw.beatMotion === "boolean" ? raw.beatMotion : DEFAULTS.beatMotion,
			beatGlow:
				typeof raw.beatGlow === "boolean" ? raw.beatGlow : DEFAULTS.beatGlow,
			beatMaskGlow:
				typeof raw.beatMaskGlow === "boolean"
					? raw.beatMaskGlow
					: DEFAULTS.beatMaskGlow,
			beatStrength:
				typeof raw.beatStrength === "number" && Number.isFinite(raw.beatStrength)
					? Math.max(0, Math.min(100, Math.round(raw.beatStrength)))
					: DEFAULTS.beatStrength,
			shortcuts: loadShortcutSettings(raw.shortcuts),
		};
	} catch {
		return { ...DEFAULTS, shortcuts: createDefaultShortcuts() };
	}
}

function save() {
	// schemaVersion 一起写回：之后用户自己改 crossfadeMode 就不会再被迁移逻辑覆盖
	localStorage.setItem(KEY, JSON.stringify({ ...settings, schemaVersion: SCHEMA }));
}

export function ncmNativeTheme(): "light" | "dark" {
	try {
		const t = localStorage.getItem("currentTheme") ?? localStorage.getItem("NM_SETTING_THEME") ?? "";
		return t.includes("dark") ? "dark" : "light";
	} catch {
		return "light";
	}
}

export function effectiveTheme(): "light" | "dark" {
	return settings.themeMode === "auto" ? ncmNativeTheme() : settings.themeMode;
}

/** 玻璃 tint 不透明度。
 * 参考 Apple 官网材质取值（深色 rgba(29,29,31,0.72) / 浅色 rgba(255,255,255,0.15)）：
 * 浅色下玻璃要"透"，深色下要多压一点才保得住文字对比。
 * 设置页滑块 0-100 映射：深色 0.20→0.70，浅色 0.15→0.60。 */
function glassAlpha(theme: "light" | "dark"): string {
	const t = settings.glass / 100;
	return (theme === "dark" ? 0.2 + t * 0.5 : 0.15 + t * 0.45).toFixed(3);
}

// ---- 性能档：按机器能力自动判断 ----
// 判定依据：WebGL 渲染器字符串（核显/软件渲染 → 省电；独显 → 高质量）+ 逻辑核心数。
// 3 代 i5（Ivy Bridge，HD 4000 核显）会命中 "intel/hd graphics" → low 省电档。
let cachedDetected: PerfLevel | null = null;
export function detectPerfLevel(): PerfLevel {
	if (cachedDetected) return cachedDetected;
	let level: PerfLevel = "mid";
	try {
		const canvas = document.createElement("canvas");
		const gl = (canvas.getContext("webgl") ||
			canvas.getContext("experimental-webgl")) as WebGLRenderingContext | null;
		let renderer = "";
		if (gl) {
			const ext = gl.getExtension("WEBGL_debug_renderer_info");
			if (ext) renderer = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || "");
		}
		const cores = navigator.hardwareConcurrency || 4;
		const s = renderer.toLowerCase();
		if (/intel|hd graphics|uhd graphics|iris|mesa|swiftshader|microsoft basic|llvmpipe/.test(s)) {
			level = "low";
		} else if (/rtx|radeon rx|geforce|apple m|radeon pro/.test(s)) {
			level = "high";
		} else if (cores <= 4) {
			level = "low";
		} else {
			level = "mid";
		}
	} catch {
		level = "mid";
	}
	cachedDetected = level;
	return level;
}

let lastAppliedPerf: PerfLevel | null = null;
/** 把性能档联动到 AMLL 歌词页背景：省电档关动态流体+降帧+降精度，均衡/高质量放开。 */
function applyPerfToAmll(level: PerfLevel) {
	try {
		if (level === "low") {
			// 静态渐变（不再每帧重绘 WebGL 流体）+ 低帧 + 低渲染精度
			amllSet("background-static-mode", true);
			amllSet("background-max-fps", 15);
			amllSet("background-render-scale", 0.35);
		} else if (level === "mid") {
			amllSet("background-static-mode", false);
			amllSet("background-max-fps", 30);
			amllSet("background-render-scale", 0.5);
		} else {
			amllSet("background-max-fps", 60);
			amllSet("background-render-scale", 1);
		}
	} catch {
		/* 忽略 */
	}
}

/** 在宿主元素上应用并持续同步主题（App.vue mounted 时调用） */
export function applyTheme(host: HTMLElement) {
	// 令牌选择器是 #amshell-root[data-theme=dark]（tokens.scss），
	// host 是壳内部子元素，属性必须写到 #amshell-root 上才能命中。
	const target = host.closest<HTMLElement>("#amshell-root") ?? host;
	let disposed = false;
	const setAttr = (name: string, value: string) => {
		if (target.getAttribute(name) !== value) target.setAttribute(name, value);
	};
	const setCSS = (name: string, value: string) => {
		if (target.style.getPropertyValue(name) !== value) target.style.setProperty(name, value);
	};
	const apply = () => {
		if (disposed) return;
		const theme = effectiveTheme();
		setAttr("data-theme", theme);
		// color-scheme：让浏览器原生控件（滚动条/输入框/range 轨道/选择菜单）
		// 跟随当前主题明暗，避免深色界面里冒出系统浅色控件（HIG Dark Mode）。
		setCSS("color-scheme", theme === "dark" ? "dark" : "light");
		// 这三个都是真·生效的设置：直接改根节点上的设计令牌，
		// 所有玻璃/侧栏/内容区都读同一份变量，不需要重挂组件。
		setCSS("--am-glass-alpha", glassAlpha(theme));
		setCSS("--am-sidebar-w", `${clampSidebarPx(settings.sidebarPx)}px`);
		// 音量条显隐：工具栏读这个变量，不需要重挂组件
		setCSS(
			"--am-vol-display",
			settings.showVolume ? "flex" : "none",
		);
		// 减少动画：根节点打标记，base.scss 里统一把动画/过渡压到 0.001ms
		setAttr(
			"data-motion",
			settings.reduceMotion ? "reduced" : "full",
		);
		setAttr("data-content-tint", settings.contentTint ? "on" : "off");
		// 性能档：根节点打标记，base.scss 按 [data-perf=low/mid] 降级实时模糊与常驻动画
		const level: PerfLevel =
			settings.perfMode === "auto" ? detectPerfLevel() : settings.perfMode;
		setAttr("data-perf", level);
		if (level !== lastAppliedPerf) {
			lastAppliedPerf = level;
			applyPerfToAmll(level);
		}
		setCSS(
			"--am-content-tint",
			settings.contentTint
				? theme === "dark"
					? // 0.55：让封面色真的透出来。原来 0.87 几乎纯黑，
						// 侧栏再模糊这层黑也还是黑，毛玻璃完全看不出来。
						"rgba(18, 18, 20, 0.55)"
					: "rgba(250, 250, 252, 0.9)"
				: theme === "dark"
					? "rgba(20, 20, 22, 0.98)"
					: "rgba(252, 252, 254, 0.98)",
		);
	};
	apply();
	const stopWatch = watch(
		() => [
			settings.themeMode,
			settings.glass,
			settings.sidebar,
			settings.sidebarPx,
			settings.contentTint,
			settings.showVolume,
			settings.reduceMotion,
			settings.perfMode,
		],
		apply,
	);
	// 跟随网易云主题键变化
	let obs: MutationObserver | undefined;
	let poll: number | undefined;
	try {
		obs = new MutationObserver(apply);
		obs.observe(document.documentElement, {
			attributes: true,
			attributeFilter: ["class", "style"],
		});
		window.addEventListener("storage", apply);
		poll = window.setInterval(apply, 3000);
	} catch {
		/* 忽略 */
	}
	return () => {
		if (disposed) return;
		disposed = true;
		stopWatch();
		obs?.disconnect();
		window.removeEventListener("storage", apply);
		if (poll !== undefined) window.clearInterval(poll);
	};
}

export function useSettings() {
	return {
		settings,
		setTheme(mode: ThemeMode) {
			settings.themeMode = mode;
			save();
		},
		setGlass(v: number) {
			settings.glass = Math.max(0, Math.min(100, Math.round(v)));
			save();
		},
		setSidebar(v: SidebarWidth) {
			settings.sidebar = v;
			settings.sidebarPx = parseInt(SIDEBAR_W[v], 10);
			save();
		},
		/** 拖拽用：实时写像素，同时把三档预设标记为「自定义」以外的默认档 */
		setSidebarPx(v: number) {
			settings.sidebarPx = clampSidebarPx(v);
			save();
		},
		setContentTint(v: boolean) {
			settings.contentTint = v;
			save();
		},
		setShowVolume(v: boolean) {
			settings.showVolume = v;
			save();
		},
		setReduceMotion(v: boolean) {
			settings.reduceMotion = v;
			save();
		},
		/** 性能档：auto/low/mid/high */
		setPerfMode(v: PerfMode) {
			settings.perfMode = v;
			save();
		},
		/** 歌曲过渡三态（关闭 / 自动过渡 / 交叉渐入渐出） */
		setCrossfadeMode(v: CrossfadeMode) {
			settings.crossfadeMode = v;
			save();
		},
		/** 交叉渐入渐出时长（秒）：Apple「秒钟」滑块范围 1-12 */
		setCrossfadeSec(v: number) {
			settings.crossfadeSec = Math.max(1, Math.min(12, Math.round(v)));
			save();
		},
		setAutoMixExtendedTempo(v: boolean) {
			settings.automixExtendedTempo = v;
			save();
		},
		setBeatMotion(v: boolean) {
			settings.beatMotion = v;
			save();
		},
		setBeatGlow(v: boolean) {
			settings.beatGlow = v;
			save();
		},
		setBeatMaskGlow(v: boolean) {
			settings.beatMaskGlow = v;
			save();
		},
		setBeatStrength(v: number) {
			settings.beatStrength = Math.max(0, Math.min(100, Math.round(v)));
			save();
		},
		/** 返回 false 表示与另一个动作冲突，设置保持不变。 */
		setShortcut(action: ShortcutAction, binding: ShortcutBinding): boolean {
			if (findShortcutConflict(settings.shortcuts, action, binding)) return false;
			settings.shortcuts[action] = binding;
			save();
			return true;
		},
		resetShortcuts() {
			settings.shortcuts = createDefaultShortcuts();
			save();
		},
	};
}
