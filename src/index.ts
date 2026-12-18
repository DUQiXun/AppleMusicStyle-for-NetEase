// 注入入口（ARCHITECTURE §1）：
// 1) 等 store；2) 隐藏 #root（保留 DOM 存活）；3) body 挂 #amshell-root 渲染 Vue 壳；
// 4) ErrorBoundary + 一键恢复原生 UI。恢复函数全局暴露 window.__AMS_RESTORE__。
import { createApp, watch } from "vue";
import ShellApp from "./app/App.vue";
import { router } from "./app/router";
import { getNCMState, history, waitForStore, startMirror, stopMirror, startPlaybackPolling, stopPlaybackPolling, type TrackView } from "./ncm/store";
import { ncmControls, startPlaybackControls, stopPlaybackControls } from "./ncm/controls";
import "./app/styles/tokens.scss";
import "./app/styles/base.scss";
import "./app/styles/rail-material.css";
import "./app/motion.css";
import type { NCMQueueItem } from "./ncm/types";

const ROOT_ID = "amshell-root";

let restoreNative: (() => void) | null = null;
let mountedApp: ReturnType<typeof createApp> | null = null;
let stopLyricQueueBridge: (() => void) | null = null;

// These two plugins share the same trusted local view. History stays in memory;
// no requests, storage or private account fields are added by opening the queue.
function installLyricQueueBridge(): () => void {
	const queuePanel = "#amll-view [data-amll-queue-visible]";
	const publish = () => {
		if (!document.querySelector(queuePanel)) return;
		const rows = history.items.slice(0, 20).map((track: TrackView) => ({
			id: track.id, name: track.name, artists: track.artists,
			cover: track.cover, durationMs: track.durationMs,
		}));
		window.dispatchEvent(new CustomEvent("ams:lyric-queue-history:v1", { detail: { rows } }));
	};
	const play = (evt: Event) => {
		const detail = (evt as CustomEvent<{
			item?: NCMQueueItem; click?: MouseEvent; accepted?: boolean;
		}>).detail;
		const click = detail?.click;
		const button = click?.target instanceof Element &&
			click.target.closest(queuePanel + " button[data-amll-queue-entry]");
		// The queue redisplays host state. A stale or disconnected row, script-fired
		// click, or other plugin's event cannot turn this into a transport command.
		if (!(click instanceof MouseEvent) || !click.isTrusted || !button || !detail?.item) return;
		evt.preventDefault();
		detail.accepted = false;
		const list = getNCMState(true)?.playingList?.curPlayingList;
		if (Array.isArray(list) && list.includes(detail.item)) {
			// Undefined/action/thenable only mean dispatch was not explicitly refused;
			// the view changes track only when the host's actual state changes.
			detail.accepted = ncmControls.playOneTrack(detail.item, { respectExplicitRefusal: true });
		}
	};
	const unwatch = watch(() => history.items.slice(0, 20), publish);
	window.addEventListener("amll:lyric-queue-history-request:v1", publish);
	window.addEventListener("amll:lyric-queue-play:v1", play);
	publish();
	return () => {
		unwatch();
		window.removeEventListener("amll:lyric-queue-history-request:v1", publish);
		window.removeEventListener("amll:lyric-queue-play:v1", play);
		if (document.querySelector(queuePanel)) window.dispatchEvent(new CustomEvent("ams:lyric-queue-history:v1", { detail: null }));
	};
}

function hideNativeUI() {
	// 覆盖式隐藏（v0.3 关键修正）：绝不能对 #root 用 display:none —— 实机 CDP 复盘：
	// 注入早期隐藏会让原生 React 拒绝渲染（#root 空、footer 按钮不存在、dispatch 通道失效）。
	// 正确做法：#root 保持正常渲染（业务/store/footer 按钮全部存活），由 #amshell-root
	// （position:fixed inset:0 不透明背景）全屏遮盖。原生按钮仍可编程 click（播放控制通道）。
	const root = document.getElementById("root");
	if (root) root.dataset.amsHidden = "1";
	// 防止被遮盖的原生页面把 body 撑出滚动条（恢复时移除）
	document.documentElement.style.setProperty("overflow", "hidden", "important");
	document.body.style.setProperty("overflow", "hidden", "important");
}

function unhideNativeUI() {
	const root = document.getElementById("root");
	if (root) delete root.dataset.amsHidden;
	document.documentElement.style.removeProperty("overflow");
	document.body.style.removeProperty("overflow");
}

function showFatal(message: string) {
	// 降级屏：不改原生 DOM，只加一条可见条（ARCHITECTURE §6.1）
	const bar = document.createElement("div");
	bar.id = "amshell-fatal";
	bar.innerHTML = `
		<div class="ams-fatal-card">
			<div class="ams-fatal-title">AppleMusicShell 启动失败</div>
			<div class="ams-fatal-msg">${message}</div>
			<button class="ams-fatal-btn" id="amshell-fatal-restore">恢复原生界面</button>
		</div>`;
	bar.addEventListener("click", (e) => {
		if ((e.target as HTMLElement)?.id === "amshell-fatal-restore") {
			bar.remove();
			restoreNative?.();
		}
	});
	document.body.appendChild(bar);
}

async function boot() {
	try {
		await waitForStore(30000);
	} catch {
		showFatal("未能连接网易云音乐内部状态（store 获取超时）。");
		return;
	}
	startMirror();
	startPlaybackControls();
	startPlaybackPolling();

	hideNativeUI();

	const host = document.createElement("div");
	host.id = ROOT_ID;
	document.body.appendChild(host);

	try {
		const app = createApp(ShellApp);
		app.use(router);
		let errorCount = 0;
		let errorRoute = "";
		app.config.errorHandler = (err, instance, info) => {
			// 降级纪律：渲染异常绝不卸载整壳（卸壳=用户面对"什么都点不进去"）。
			// 只挂顶部黄条提示；错误计数按路由重置（避免累计误杀）。
			console.error("[AMS] 渲染异常", err, info);
			const host = document.getElementById(ROOT_ID);
			if (!host) return;
			const route = location.hash;
			if (route !== errorRoute) {
				errorRoute = route;
				errorCount = 0;
			}
			errorCount += 1;
			host.setAttribute("data-error", "1");
			host.setAttribute(
				"data-error-banner",
				`渲染异常（${errorCount}）· ${String((err as Error)?.message ?? err).slice(0, 80)}`,
			);
		};
		app.mount(host);
		mountedApp = app;
		stopLyricQueueBridge = installLyricQueueBridge();
		// 调试句柄：memory 路由后外部（CDP 排障）需要显式驱动导航
		(window as any).__AMS_ROUTER__ = router;
	} catch (err) {
		console.error("[AMS] 应用挂载失败", err);
		stopMirror();
		stopPlaybackPolling();
		stopPlaybackControls();
		showFatal("应用挂载失败，可恢复原生界面。");
	}
}

restoreNative = () => {
	stopMirror();
	stopPlaybackPolling();
	try {
		stopLyricQueueBridge?.();
		stopLyricQueueBridge = null;
		stopPlaybackControls();
		mountedApp?.unmount();
		mountedApp = null;
		const host = document.getElementById(ROOT_ID);
		host?.remove();
		// 移除本壳注入的样式（热重载/恢复后不留旧规则残留）
		document.getElementById("amshell-styles")?.remove();
	} catch {
		/* 忽略 */
	}
	unhideNativeUI();
	const fatal = document.getElementById("amshell-fatal");
	fatal?.remove();
	console.info("[AMS] 已恢复网易云音乐原生界面");
};

(window as any).__AMS_RESTORE__ = () => {
	restoreNative?.();
	return "AppleMusicShell 已卸载，原生界面已恢复";
};

boot();
