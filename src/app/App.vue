<script setup lang="ts">
// 壳布局：Sidebar | (Toolbar + RouterView) | QueuePanel；评论 sheet 全局挂载
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import Glass from "./components/Glass.vue";
import Sidebar from "./components/Sidebar.vue";
import Toolbar from "./components/Toolbar.vue";
import QueuePanel from "./components/QueuePanel.vue";
import CommentSheet from "./components/CommentSheet.vue";
import WindowControls from "./components/WindowControls.vue";
import { applyTheme, useSettings } from "./theme";
import { ShortcutDispatcher, isShortcutRecording } from "./shortcuts";
import { startMirror, playback } from "../ncm/store";
import { installPublicLyricsBridge } from "../ncm/public-lyrics-bridge";
import { ncmControls } from "../ncm/controls";
import { startDualCrossfade } from "../ncm/dual-crossfade";
import { createStrictAutoMix } from "../ncm/strict-automix";
import { startAudioSourceCapture } from "../ncm/audio-source";
import { startLyricPageTransitionWatcher, startShellEscHandler, startLyricSwipeHandler, winResize, winSetMinSize, winBringToTop, resyncViewportIfNeeded, noteWindowFocused, autoSidebar, warmUpLyricPage, nativeShellInert, shellUi, type WinResizePos } from "./ui";

const hostEl = ref<HTMLElement | null>(null);
const mainEl = ref<HTMLElement | null>(null);
const mainWidth = ref(0);
const contentEl = ref<HTMLElement | null>(null);
const route = useRoute();
const shellRouter = useRouter();
// Settings card (680) + leading gutter (40) + existing queue (320).
const narrowSettings = computed(() => route.name === "settings" && mainWidth.value > 0 && mainWidth.value < 1040);
const settingsCoveredByQueue = computed(() => narrowSettings.value && shellUi.queueOpen && !shellUi.queueSuspendedForSettings);
const queueButton = '.ams-toolbar button[aria-label="播放队列"]';
function moveFocusBeforeHiding(region: string, candidates: string[]) {
	const host = hostEl.value;
	if (!host?.querySelector(region)?.contains(document.activeElement)) return;
	for (const selector of candidates) {
		const target = host.querySelector<HTMLElement>(selector);
		if (!target || target.closest("[inert]")) continue;
		const rect = target.getBoundingClientRect();
		if (!rect.width || !rect.height || !target.contains(document.elementFromPoint(
			rect.x + rect.width / 2, rect.y + rect.height / 2,
		))) continue;
		target.focus({ preventScroll: true });
		if (document.activeElement === target) return;
	}
}
watch(narrowSettings, (narrow) => {
	if (narrow && shellUi.queueOpen) moveFocusBeforeHiding(".ams-queue", [".ams-burger", queueButton]);
	shellUi.queueSuspendedForSettings = narrow && shellUi.queueOpen;
}, { flush: "sync" });
watch([() => shellUi.queueOpen, () => shellUi.queueSuspendedForSettings], () => {
	if (settingsCoveredByQueue.value) moveFocusBeforeHiding(".ams-content", [queueButton]);
}, { flush: "sync" });
let restoreLegacyScroll = 0;
if (!nativeShellInert) {
	let coveredPosition: { entry: typeof shellRouter.currentRoute.value; top: number; left: number } | undefined;
	watch(settingsCoveredByQueue, (covered) => {
		if (restoreLegacyScroll) cancelAnimationFrame(restoreLegacyScroll);
		restoreLegacyScroll = 0;
		const rail = contentEl.value;
		if (covered && rail) {
			coveredPosition = { entry: shellRouter.currentRoute.value, top: rail.scrollTop, left: rail.scrollLeft };
			return;
		}
		const saved = coveredPosition;
		coveredPosition = undefined;
		if (!rail || !saved || saved.entry !== shellRouter.currentRoute.value) return;
		// Re-showing the legacy rail can recalculate its browser scroll anchor.
		// Restore the recorded position only in the same still-open Settings entry.
		restoreLegacyScroll = requestAnimationFrame(() => {
			restoreLegacyScroll = 0;
			if (settingsCoveredByQueue.value || saved.entry !== shellRouter.currentRoute.value || rail !== contentEl.value) return;
			rail.scrollTo({ top: saved.top, left: saved.left, behavior: "instant" });
		});
	});
}
let measureMain: ResizeObserver | undefined;
const { settings } = useSettings();
const shortcutDispatcher = new ShortcutDispatcher();

// 窗口缩放后布局必须重排（BUGS B12）：
// 1) 窄窗自动收起侧栏，宽窗自动展开（带滞后，避免在阈值附近抖动）；
// 2) 写 data-window-active，让 CSS 在窗口失焦时去掉 vibrancy（macOS key/inactive 规则）。
let resizeRaf = 0;
let resyncTimer = 0;
let viewportInterval = 0;
const stopShellUI: Array<() => void> = [];
let stopTheme: (() => void) | undefined;
let stopDualCrossfade: (() => void) | undefined;
const startupTimers = new Set<number>();
function scheduleStartup(work: () => void, wait: number) {
	const timer = window.setTimeout(() => { startupTimers.delete(timer); work(); }, wait);
	startupTimers.add(timer);
}
function onWindowResize() {
	if (resizeRaf) return;
	resizeRaf = requestAnimationFrame(() => {
		resizeRaf = 0;
		autoSidebar(window.innerWidth);
		// 尺寸稳定后再校对一次（避免拖动过程中频繁触发）
		window.clearTimeout(resyncTimer);
		resyncTimer = window.setTimeout(() => void resyncViewportIfNeeded(), 400);
	});
}

function onWindowFocus() {
	noteWindowFocused();
	document.getElementById("amshell-root")?.setAttribute("data-window-active", "1");
	// 注意：这里绝对不能自动 resume。用户点暂停时窗口也可能短暂失焦/聚焦，
	// 任何“失焦前在播放”的判断都会把用户主动暂停重新拉起来。
}
function onWindowBlur() {
	document.getElementById("amshell-root")?.setAttribute("data-window-active", "0");
	shortcutDispatcher.reset();
}

// 窗口缩放命中区（BUGS A6）：四角 + 右缘，交给原生 winhelper.sizeWindow 接管交互式缩放。
// CDP 合成事件无法完整验证原生模态缩放循环，必须真人拖一次。
function onResize(pos: WinResizePos, e: MouseEvent) {
	if (e.button !== 0) return;
	// 【与原生保持一致】网易云自己的缩放手柄是 onMouseDown 直接调 sizeWindow，
	// 不 preventDefault。我们之前用 pointerdown + preventDefault，
	// 会阻止兼容性 mousedown 事件，原生交互缩放拿不到它期望的按下消息，
	// 结果是窗口被拉大了但 CEF 视图没跟着改 → 右边一块黑。
	winResize(pos);
}

// 全局播放快捷键在 window 捕获阶段处理，避免宿主或工具栏先消费按键。
// Dispatcher 保证一次物理按键只触发一次，并放行输入、编辑和快捷键录制控件。
function onGlobalKeyDown(e: KeyboardEvent) {
	const action = shortcutDispatcher.handleKeyDown(e, settings.shortcuts, {
		recording: isShortcutRecording(),
	});
	if (action === "togglePlayback") {
		ncmControls.toggle(playback.paused);
	} else if (action === "previousTrack") {
		ncmControls.prev();
	} else if (action === "nextTrack") {
		ncmControls.next();
	}
}

function onGlobalKeyUp(e: KeyboardEvent) {
	shortcutDispatcher.handleKeyUp(e, settings.shortcuts);
}

onMounted(() => {
	if (mainEl.value) {
		mainWidth.value = mainEl.value.clientWidth;
		if (typeof ResizeObserver !== "undefined") {
			measureMain = new ResizeObserver(([entry]) => { if (entry) mainWidth.value = entry.contentRect.width; });
			measureMain.observe(mainEl.value);
		}
	}
	if (hostEl.value) stopTheme = applyTheme(hostEl.value);
	// 原生 loadingMask 在插件冷启动时可能永远停在 flex（用户反馈“每次打开卡半天”）。
	// 壳已经挂载就不再需要它，短暂淡出后移除，避免它盖住整个壳。
	const dismissLoadingMask = () => {
		const mask = document.getElementById("loadingMask");
		if (!mask || mask.style.display === "none") return;
		mask.style.transition = "opacity .2s ease";
		mask.style.opacity = "0";
		scheduleStartup(() => { mask.style.display = "none"; }, 220);
	};
	scheduleStartup(dismissLoadingMask, 300);
	scheduleStartup(dismissLoadingMask, 1200);
	// 赞赏入口只放在设置页，不再启动时弹窗（用户明确反感）。
	// 侧栏自适应 + 窗口焦点态（BUGS B12）
	winSetMinSize(860, 560);
	// 开机后空闲时预热一次歌词页，避免第一次打开时首帧卡顿
	stopShellUI.push(warmUpLyricPage());
	autoSidebar(window.innerWidth);
	// 启动后如果窗口不在前台（例如上次隐藏到托盘/被其它窗口压住），主动把窗口带到最前。
	// 注意：绝对不要在这里调 showWindow("restore") —— 它会把最大化的窗口恢复成普通尺寸，
	// 而且不会给 CEF 视图焦点。只调原生 bringWindowToTop，并在 2s 后补一次。
	scheduleStartup(() => {
		// 只有真正调入前台后才聚焦。隐藏后的过期回调不能靠 focus 副作用解除门闩。
		if (!winBringToTop()) return;
		try {
			window.focus();
		} catch {
			/* 忽略 */
		}
	}, 800);
	scheduleStartup(() => winBringToTop(), 2000);
	window.addEventListener("resize", onWindowResize);
	// 视图/窗口脱节时 resize 事件根本不会触发（视口没变），
	// 所以必须有一个低频轮询兜底。
	viewportInterval = window.setInterval(() => void resyncViewportIfNeeded(), 2000);
	window.addEventListener("focus", onWindowFocus);
	window.addEventListener("blur", onWindowBlur);
	window.addEventListener("keydown", onGlobalKeyDown, true);
	window.addEventListener("keyup", onGlobalKeyUp, true);
	if (document.hasFocus()) onWindowFocus();
	startMirror();
	stopShellUI.push(installPublicLyricsBridge());
	// 捕获音频直链（当前曲 + 预加载的下一曲），真双轨混音靠它拿流
	startAudioSourceCapture();
	// 监听 body class：任何来源的"关闭歌词页"都补上过渡
	stopShellUI.push(startLyricPageTransitionWatcher());
	// Esc 逐层退出：评论弹层 > 队列面板 > 歌词页（Apple 的键盘约定）
	stopShellUI.push(startShellEscHandler());
	// 歌词页左半边下滑 → 唤出播放队列
	startLyricSwipeHandler();
	// 歌曲过渡按 Apple 三态（crossfadeMode）驱动双轨引擎：
	//   off       → 两个引擎都关（硬切）
	//   automix   → 双轨 + 节拍对齐 + 变速匹配 + 同专辑跳过（像 DJ 一样无缝）
	//   crossfade → 双轨纯等功率交叉（不变速、不对拍），时长 = crossfadeSec
	// 双轨引擎统一接管混音与其单流回退。不再启动永久禁用的旧轮询器。
	stopDualCrossfade = startDualCrossfade({
		strictAutoMix: (owner, cancel, ready) => createStrictAutoMix(owner, cancel, ready, 250),
		enabled: () => settings.crossfadeMode !== "off",
		fadeMs: () => {
			// 非 AutoMix 的普通交叉：固定 2~3 秒（用户设置只在 AutoMix 里当“强度”用）
			const sec = settings.crossfadeMode === "automix"
				? settings.crossfadeSec
				: Math.min(3, Math.max(2, settings.crossfadeSec));
			return sec * 1000;
		},
		beatMatch: () => settings.crossfadeMode === "automix",
		speedMatch: () => settings.crossfadeMode === "automix",
		wideTempo: () => settings.automixExtendedTempo,
		// 专辑内无缝续接：automix / crossfade 两种过渡模式都生效（Apple：专辑内无过渡）；off 已 disabled
		skipSameAlbum: () => false,
	});
});

onBeforeUnmount(() => {
	for (const stop of stopShellUI.splice(0)) stop();
	stopTheme?.();
	stopTheme = undefined;
	measureMain?.disconnect();
	if (restoreLegacyScroll) cancelAnimationFrame(restoreLegacyScroll);
	shellUi.queueSuspendedForSettings = false;
	stopDualCrossfade?.();
	stopDualCrossfade = undefined;
	for (const timer of startupTimers) window.clearTimeout(timer);
	startupTimers.clear();
	window.clearInterval(viewportInterval);
	window.clearTimeout(resyncTimer);
	if (resizeRaf) cancelAnimationFrame(resizeRaf);
	window.removeEventListener("resize", onWindowResize);
	window.removeEventListener("focus", onWindowFocus);
	window.removeEventListener("blur", onWindowBlur);
	window.removeEventListener("keydown", onGlobalKeyDown, true);
	window.removeEventListener("keyup", onGlobalKeyUp, true);
	shortcutDispatcher.reset();
});
</script>

<template>
	<div ref="hostEl" class="ams-shell">
		<!--
			背景层铺满整个窗口，侧栏/工具栏浮在它上面（HIG Sidebars：
			"Extend visually rich content beneath the sidebar"）。
			这样侧栏的 backdrop-filter 模糊到的是有专辑色的背景层，
			才会真的呈现"毛玻璃"；之前背景只在内容区里，侧栏背后是纯色，
			模糊完还是纯色，看起来就像一块死板的色块。
		-->
		<Glass variant="content" class="ams-shell-bg" />
		<Sidebar />
		<div ref="mainEl" class="ams-main">
			<Toolbar />
			<div ref="contentEl" class="ams-content" :inert="settingsCoveredByQueue"
				:class="{ 'ams-content-parked-legacy': settingsCoveredByQueue && !nativeShellInert }">
				<router-view v-slot="{ Component }">
					<!-- keep-alive 只缓存最近 2 个页面；页面入场动画由 .am-view 的 CSS 动画负责。
					     不要在这里套 <transition>：keep-alive 的 max 淘汰会和 leave 过渡互相打断，
					     留下 am-page-leave-active + opacity:0 的幽灵节点，表现为整页黑屏。 -->
					<keep-alive :max="2">
						<component :is="Component" :key="$route.fullPath" />
					</keep-alive>
				</router-view>
			</div>
		</div>
		<CommentSheet />
		<QueuePanel />
		<!--
			窗口控制条独立成层，常驻窗口右上角。
			原来它长在 Toolbar 里，而歌词页打开时整壳 display:none，
			于是最小化/最大化/关闭一起消失 —— 用户在歌词页里根本点不到
			（原生标题栏也被歌词页盖住）。现在这一层比歌词页的
			2147483600 更高，两个界面里都能点。
		-->
		<!-- 窗口缩放命中区（BUGS A6）：四角 + 右缘，8px 命中，视觉不可见 -->
		<div class="ams-rz rz-left" @mousedown="onResize('left', $event)"></div>
		<div class="ams-rz rz-right" @mousedown="onResize('right', $event)"></div>
		<div class="ams-rz rz-top" @mousedown="onResize('top', $event)"></div>
		<div class="ams-rz rz-bottom" @mousedown="onResize('bottom', $event)"></div>
		<div class="ams-rz rz-topleft" @mousedown="onResize('topleft', $event)"></div>
		<div class="ams-rz rz-topright" @mousedown="onResize('topright', $event)"></div>
		<div class="ams-rz rz-bottomleft" @mousedown="onResize('bottomleft', $event)"></div>
		<div class="ams-rz rz-bottomright" @mousedown="onResize('bottomright', $event)"></div>
		<div class="ams-winchrome">
			<WindowControls />
		</div>
	</div>
</template>

<style lang="scss" scoped>
.ams-shell {
	display: flex;
	width: 100%;
	height: 100%;
	position: relative;
}
.ams-shell-bg {
	position: absolute !important;
	inset: 0;
	width: 100%;
	height: 100%;
	z-index: 0;
	pointer-events: none;
}
.ams-main {
	flex: 1;
	min-width: 0;
	display: flex;
	flex-direction: column;
	position: relative;
	z-index: 1;
}
.ams-content {
	flex: 1;
	min-height: 0;
	overflow-y: auto;
	position: relative;
	padding: 0 40px 60px;
	// 内容区不再自铺底色：颜色由全窗 .ams-shell-bg 提供，
	// 侧栏/工具栏的毛玻璃才能模糊到同一层内容
	background: transparent;
	// 单格 grid：切页时旧页（leave）和新页（enter）会同时存在，
	// 用同一个格子让它们**重叠**做交叉淡化。块布局下两者会上下堆叠，
	// 表现为「新页面下面又闪出一遍旧页面」。
	display: grid;
	grid-template-columns: minmax(0, 1fr);
	align-content: start;
	> * {
		grid-area: 1 / 1;
	}
}
// Fallback keeps the familiar neutral content shade before any cover has
// decoded; with a validated image the common artwork material owns this tone.
#amshell-root[data-theme="dark"] .ams-content {
  background-color: rgba(82, 80, 84, .34);
}
#amshell-root[data-theme="dark"][data-art-tint="ready"][data-content-tint="on"]:not([data-transparency="reduced"]):not([data-perf="low"]) .ams-content {
  background-color: transparent;
}
#amshell-root[data-theme="dark"][data-content-tint="off"] .ams-content,
#amshell-root[data-theme="dark"][data-transparency="reduced"] .ams-content {
  background-color: #2c2c30;
}
@media (prefers-reduced-transparency: reduce) {
  #amshell-root[data-theme="dark"] .ams-content { background-color: #2c2c30 !important; }
}
@media (forced-colors: active) {
  #amshell-root[data-theme="dark"] .ams-content { background-color: Canvas !important; }
}
// A hidden, still laid-out rail preserves scroll and physically leaves the
// keyboard/paint tree on hosts without the native inert capability.
.ams-content-parked-legacy,
.ams-content-parked-legacy :deep(*) {
	visibility: hidden;
}
// 窗口控制层：fixed 贴右上角，层级高于歌词页，歌词页打开时也不消失
.ams-winchrome {
	position: fixed;
	top: 0;
	right: 0;
	height: var(--am-toolbar-h);
	z-index: 2147483646;
	display: flex;
	pointer-events: auto;
}
// 窗口缩放命中区：贴边 8px，光标随方向变化。
// 仅外侧 8px 保留为缩放区，窗口按钮主体仍可点击。
.ams-rz {
	position: fixed;
	z-index: 2147483647;
	touch-action: none;
}
.rz-left {
	top: 8px;
	left: 0;
	bottom: 8px;
	width: 8px;
	cursor: w-resize;
}
.rz-right {
	top: 8px;
	right: 0;
	bottom: 8px;
	width: 8px;
	cursor: e-resize;
}
.rz-top {
	top: 0;
	left: 8px;
	right: 8px;
	height: 8px;
	cursor: n-resize;
}
.rz-bottom {
	bottom: 0;
	left: 8px;
	right: 8px;
	height: 8px;
	cursor: s-resize;
}
.rz-topleft {
	top: 0;
	left: 0;
	width: 8px;
	height: 8px;
	cursor: nwse-resize;
}
.rz-topright {
	top: 0;
	right: 0;
	width: 8px;
	height: 8px;
	cursor: nesw-resize;
}
.rz-bottomleft {
	bottom: 0;
	left: 0;
	width: 8px;
	height: 8px;
	cursor: nesw-resize;
}
.rz-bottomright {
	bottom: 0;
	right: 0;
	width: 8px;
	height: 8px;
	cursor: nwse-resize;
}
</style>
