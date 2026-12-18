// 壳内 UI 状态（跨组件共享：队列面板/评论弹层/歌词页）
import { reactive, watch } from "vue";
import { useSettings } from "./theme";
import { isShortcutRecording, resolveSidebarShortcut } from "./shortcuts";

export const shellUi = reactive({
	queueOpen: false,
	commentOpen: false,
	/** Narrow Settings rail parks the queue only while the queue is open. */
	queueSuspendedForSettings: false,
	/** 侧栏显隐（BUGS B12）：窄窗自动收起，工具栏按钮可手动切换 */
	sidebarOpen: true,
});

/** 侧栏自动收起的阈值（macOS：窗口变窄时自动收起侧栏） */
export const SIDEBAR_AUTO_HIDE = 780;
export const SIDEBAR_AUTO_SHOW = 900;

/** Native inert lets CSS/browser remove covered rails from focus and paint. */
export const nativeShellInert =
	typeof HTMLElement !== "undefined" && "inert" in HTMLElement.prototype;

/** 用户手动切换过侧栏吗：null=未干预，true=手动打开，false=手动关闭。
 * 手动干预后，自动逻辑不再覆盖（除非再次跨过阈值且用户未反向干预）。 */
let sidebarManual: boolean | null = null;

export function toggleSidebar() {
	shellUi.sidebarOpen = !shellUi.sidebarOpen;
	sidebarManual = shellUi.sidebarOpen;
}

/** 窗口尺寸变化时调用：窄窗收起、宽窗展开（带滞后，避免在阈值附近抖动） */
export function autoSidebar(width: number) {
	if (width < SIDEBAR_AUTO_HIDE) {
		if (sidebarManual !== false) shellUi.sidebarOpen = false;
	} else if (width >= SIDEBAR_AUTO_SHOW) {
		if (sidebarManual !== true) shellUi.sidebarOpen = true;
	}
}

// AMLL owns the open class and lifecycle events. The shell keeps its surface
// visible under the player until the compositor has finished opening it.
const OPEN = "amll-lyric-page-open";
const SLIDING = "ams-lyric-sliding";
const COVERED = "ams-lyric-covered";
const WARMUP = "ams-lyric-warmup";
const { settings } = useSettings();
const reducedLyricMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

let stopLyricPageWatcher: (() => void) | undefined;
let renderedLyricOpen = document.body.classList.contains(OPEN);
let desiredLyricOpen = renderedLyricOpen;
let openRequest = 0;
let transitionSeq = 0;
let resizeTimer = 0;

function amllView(): HTMLElement | null {
	return document.getElementById("amll-view");
}

// AMLL is injected independently and can mount shortly after the first click.
function waitAmllView(request: number): Promise<HTMLElement | null> {
	return new Promise((resolve) => {
		const deadline = performance.now() + 2000;
		const tick = () => {
			const el = amllView();
			if (el || request !== openRequest || performance.now() >= deadline) {
				resolve(el);
				return;
			}
			window.setTimeout(tick, 100);
		};
		tick();
	});
}

async function presentLyricPage(open: boolean, notify: boolean) {
	const body = document.body;
	const el = amllView();
	const changed = body.classList.contains(OPEN) !== open;
	renderedLyricOpen = desiredLyricOpen = open;
	const seq = ++transitionSeq;
	window.clearTimeout(resizeTimer);

	if (el) body.classList.add(SLIDING);
	body.classList.remove(COVERED, WARMUP);
	body.classList.toggle(OPEN, open);
	if (notify && changed) {
		window.dispatchEvent(new Event(open ? "amll-lyric-page-opened" : "amll-lyric-page-closed"));
	}

	const settle = () => {
		if (seq !== transitionSeq || body.classList.contains(OPEN) !== open) return;
		body.classList.toggle(COVERED, open && !!el?.isConnected);
		body.classList.remove(SLIDING);
		if (!open || !el?.isConnected) return;

		// AMLL measures the lyrics after its page is visible. Retain the follow-up
		// resize for its debounced initial layout and cancel it when leaving.
		window.dispatchEvent(new Event("resize"));
		resizeTimer = window.setTimeout(() => {
			if (seq === transitionSeq && body.classList.contains(OPEN)) {
				window.dispatchEvent(new Event("resize"));
			}
		}, 1100);
	};

	if (!el || settings.reduceMotion || reducedLyricMotion.matches) {
		settle();
		return;
	}

	// Read the actual CSS transitions after the style change. A reversal starts
	// from the current visual state, and cancelled transitions settle immediately.
	await new Promise<void>((resolve) => {
		// The timer also covers background windows where animation frames are suspended.
		const timeout = window.setTimeout(resolve, 540);
		requestAnimationFrame(() => {
			if (seq !== transitionSeq) {
				window.clearTimeout(timeout);
				resolve();
				return;
			}
			const transitions = el.getAnimations().filter((animation) => {
				const property = (animation as CSSTransition).transitionProperty;
				return property === "opacity" || property === "transform";
			});
			void Promise.allSettled(transitions.map((transition) => transition.finished)).then(() => {
				window.clearTimeout(timeout);
				resolve();
			});
		});
	});
	settle();
}

export function startLyricPageTransitionWatcher() {
	if (stopLyricPageWatcher) return stopLyricPageWatcher;
	const stopReducedMotion = watch(() => settings.reduceMotion, (reduce) => {
		document.body.classList.toggle("ams-lyric-reduced", reduce);
	}, { immediate: true, flush: "sync" });

	const body = document.body;
	const observer = new MutationObserver(() => {
		const open = body.classList.contains(OPEN);
		if (open === renderedLyricOpen) return;
		++openRequest;
		void presentLyricPage(open, false);
	});
	observer.observe(body, { attributes: true, attributeFilter: ["class"] });
	const stop = () => {
		if (stopLyricPageWatcher !== stop) return;
		stopLyricPageWatcher = undefined;
		stopReducedMotion();
		observer.disconnect();
		++openRequest;
		++transitionSeq;
		window.clearTimeout(resizeTimer);
		// Shell's wrapper classes, not AMLL's open state.
		body.classList.remove(SLIDING, COVERED, WARMUP, "ams-lyric-reduced");
		renderedLyricOpen = desiredLyricOpen = body.classList.contains(OPEN);
	};
	stopLyricPageWatcher = stop;
	if (body.classList.contains(OPEN)) void presentLyricPage(true, false);
	else renderedLyricOpen = desiredLyricOpen = false;
	return stop;
}

export async function closeAMLlyricPage() {
	desiredLyricOpen = false;
	++openRequest;
	if (renderedLyricOpen || document.body.classList.contains(OPEN)) {
		await presentLyricPage(false, true);
	}
}

export function toggleAMLlyricPage() {
	if (desiredLyricOpen) void closeAMLlyricPage();
	else void openAMLlyricPage();
}

export async function openAMLlyricPage() {
	if (desiredLyricOpen) return;
	desiredLyricOpen = true;
	const request = ++openRequest;
	const el = amllView() ?? await waitAmllView(request);
	if (request !== openRequest || !desiredLyricOpen) return;
	if (!el) {
		desiredLyricOpen = false;
		return;
	}
	if (!document.body.classList.contains(SLIDING)) {
		document.body.classList.remove(WARMUP);
		// Commit the hidden start style even when the player just mounted.
		getComputedStyle(el).opacity;
	}
	await presentLyricPage(true, true);
}

export function warmUpLyricPage(): () => void {
	let stopped = false;
	let idle: number | undefined;
	let timer: number | undefined;
	let frame: number | undefined;
	let warming = false;
	const run = () => {
		const body = document.body;
		if (stopped || !amllView() || desiredLyricOpen || isAMLLyricOpen() || settings.reduceMotion || reducedLyricMotion.matches) return;
		warming = true;
		body.classList.add(WARMUP);
		frame = requestAnimationFrame(() => {
			frame = requestAnimationFrame(() => {
				frame = undefined;
				warming = false;
				body.classList.remove(WARMUP);
			});
		});
	};
	if (typeof window.requestIdleCallback === "function") idle = window.requestIdleCallback(run, { timeout: 15000 });
	else timer = window.setTimeout(run, 12000);
	return () => {
		stopped = true;
		if (idle !== undefined) window.cancelIdleCallback?.(idle);
		if (timer !== undefined) window.clearTimeout(timer);
		if (frame !== undefined) cancelAnimationFrame(frame);
		if (warming) document.body.classList.remove(WARMUP);
	};
}

/**
 * 队列面板下滑跟手进度（Apple Music “下滑看 Up Next”的手感）。
 * progress：1 = 完全展开，0 = 完全收起；拖动过程中由 startLyricSwipeHandler
 * 实时写入手指距离，QueuePanel 读它把面板的位移/透明度绑到手指，松手再吸附。
 * dragging：手指拖动中；为 true 时 QueuePanel 关闭过渡，保证真正跟手不延迟。
 */
export const queueSwipe = reactive({
	progress: 1,
	dragging: false,
});

/**
 * 歌词页 / 普通界面下滑 → 唤出播放队列（Apple Music 的“下滑看队列 / Up Next”）。
 *
 * 为什么用全局监听而不是绑 DOM：歌词页是 AMLL 渲染的，壳没法给它加 Vue 事件。
 * Apple 是**整屏**下滑唤出，所以这里不再限制“只认左半边”，改为：
 *   · 歌词页（OPEN / COVERED）任意位置下滑都算；
 *   · 普通界面也允许，但排除可纵向滚动的容器，避免和列表滚动抢手势；
 *   · 始终排除进度条 / 音量条 / 播放控制 / 按钮 / 滑块等交互控件。
 * 阈值从“松手一次性判定 70px”改成跟手距离：面板随手指从右侧露出，
 * 松手时位移过半或超过 COMMIT_DIST 就吸附打开，否则原路收回。
 */
/** 手指下滑到这个像素时面板完全展开（progress 到 1） */
const OPEN_DIST = 120;
/** 松手时位移超过这个值即判定打开 */
const COMMIT_DIST = 64;
/** 横向漂移上限：超过 60px 且比纵向还大，视为横向手势，不触发 */
const MAX_DRIFT = 60;

let swipeStarted = false;
export function startLyricSwipeHandler() {
	// 用户要求：移除「歌词页下滑唤出播放列表」这个手势——Apple 原版没有该交互。
	// 直接返回，不注册任何指针监听；队列仍可由工具栏按钮正常打开。
	return;
	// eslint-disable-next-line no-unreachable
	if (swipeStarted) return;
	swipeStarted = true;

	let tracking = false;
	let dragging = false;
	let startX = 0;
	let startY = 0;
	let pointerId = -1;

	/** 找起手点最内层的可纵向滚动容器（普通界面用：列表没滚到顶就交给滚动） */
	function findScroller(el: HTMLElement | null): HTMLElement | null {
		let cur: HTMLElement | null = el;
		while (cur && cur !== document.body) {
			const oy = getComputedStyle(cur).overflowY;
			if ((oy === "auto" || oy === "scroll") && cur.scrollHeight > cur.clientHeight + 1)
				return cur;
			cur = cur.parentElement;
		}
		return null;
	}

	const onDown = (e: PointerEvent) => {
		const c = document.body.classList;
		const lyric = c.contains(OPEN) || c.contains(COVERED);
		// 普通界面：列表没滚到顶时下滑交给滚动；已到顶才允许下滑唤出队列（下拉手势）
		if (!lyric) {
			const sc = findScroller(e.target as HTMLElement | null);
			if (sc && sc.scrollTop > 0) return;
		}
		const t = e.target as HTMLElement | null;
		if (
			t?.closest?.(
				"button, input, textarea, [role=slider], .appkit-now-playing-slider, .am-music-progress-control, .am-music-controls, .am-music-volume-controls, .am-music-main-menu, .am-music-like",
			)
		)
			return;
		tracking = true;
		dragging = false;
		pointerId = e.pointerId;
		startX = e.clientX;
		startY = e.clientY;
	};

	const onMove = (e: PointerEvent) => {
		if (!tracking || e.pointerId !== pointerId) return;
		const dy = e.clientY - startY;
		const dx = Math.abs(e.clientX - startX);
		// 小于几像素视为点击抖动，不启动跟手，避免面板闪一下
		if (dy < 6) return;
		// 横向漂移过大：判定为横向手势，取消
		if (dx > MAX_DRIFT && dx > dy) {
			if (dragging) {
				dragging = false;
				queueSwipe.dragging = false;
				shellUi.queueOpen = false;
				queueSwipe.progress = 1;
			}
			tracking = false;
			return;
		}
		// 第一次有效下滑：让面板入场，之后完全由手指距离驱动
		if (!dragging) {
			if (shellUi.queueOpen) {
				tracking = false;
				return;
			}
			dragging = true;
			queueSwipe.dragging = true;
			shellUi.queueOpen = true;
		}
		queueSwipe.progress = Math.max(0, Math.min(1, dy / OPEN_DIST));
	};

	const finish = (e: PointerEvent) => {
		if (!tracking || e.pointerId !== pointerId) return;
		const dy = e.clientY - startY;
		const dx = Math.abs(e.clientX - startX);
		tracking = false;
		if (!dragging) return;
		dragging = false;
		queueSwipe.dragging = false;
		const open = dy >= COMMIT_DIST && dx < MAX_DRIFT;
		if (open) {
			queueSwipe.progress = 1; // 吸附到完全展开
		} else {
			shellUi.queueOpen = false; // 未达阈值：面板走 leave 过渡收回
			queueSwipe.progress = 1; // 复位，下次（含工具栏打开）从右侧正常滑入
		}
	};

	window.addEventListener("pointerdown", onDown, true);
	window.addEventListener("pointermove", onMove, true);
	window.addEventListener("pointerup", finish, true);
	window.addEventListener("pointercancel", finish, true);
}

export function isAMLLyricOpen(): boolean {
	const c = document.body.classList;
	return c.contains(OPEN) || c.contains(SLIDING) || c.contains(COVERED);
}

/**
 * Esc 逐层退出。
 * Apple Music（macOS）的约定：Esc 关掉最上层的临时界面 ——
 * 全屏"正在播放"视图、弹出式面板、模态面板都吃 Esc，一次退一层。
 */
let stopEscHandler: (() => void) | undefined;
export function startShellEscHandler() {
	if (stopEscHandler) return stopEscHandler;
	const onKeydown = (e: KeyboardEvent) => {
		// 【侧栏显隐快捷键】Apple HIG（Sidebars）：除工具栏按钮外，
		// 还必须提供菜单命令和快捷键（Finder/ Music 都是 ⌘B / Ctrl+B）。
		// 侧栏隐藏后，侧栏里的入口（含设置三横线）都点不到了，
		// 必须有一个不依赖鼠标位置的恢复途径。
		const sidebarShortcut = resolveSidebarShortcut(e);
		if (sidebarShortcut) {
			e.preventDefault();
			e.stopPropagation();
			e.stopImmediatePropagation();
			if (sidebarShortcut === "toggle") toggleSidebar();
			return;
		}
		// 录制中的 Esc 只取消录制，不关闭评论、队列或歌词页。
		if (isShortcutRecording()) return;
		if (e.repeat || (e.key !== "Escape" && e.key !== "Esc")) return;
		// An active search suggestion may consume Escape before closing other Shell panes.
		if (e.target instanceof Element && e.target.closest("[data-ams-search-escape]")) return;
		// The full-window player sits above the ordinary Shell queue/comments.
		// Escape must act on the visible layer before those hidden underneath it.
		if (isAMLLyricOpen()) {
			if (e.target instanceof Element && e.target.closest("[data-amll-menu-open], [role=dialog]")) return;
			const closeQueue = new Event("ams:close-lyric-queue", { cancelable: true });
			if (window.dispatchEvent(closeQueue)) void closeAMLlyricPage();
		} else if (shellUi.commentOpen) {
			shellUi.commentOpen = false;
		} else if (shellUi.queueOpen) {
			shellUi.queueOpen = false;
		} else {
			return;
		}
		e.preventDefault();
		e.stopPropagation();
	};
	window.addEventListener("keydown", onKeydown, true);
	const stop = () => {
		if (stopEscHandler !== stop) return;
		stopEscHandler = undefined;
		window.removeEventListener("keydown", onKeydown, true);
	};
	stopEscHandler = stop;
	return stop;
}

/** Windows 窗口控制（实机取证：CEF 桥 window.channel.call 存在；
 * 命令取自客户端 bundle：winhelper.showWindow 的
 * "minimize"/"maximize"/"restore"/"hide"（close() 即 hide，隐藏到托盘，与原生一致）。 */
export type WinAction = "minimize" | "maximize" | "restore" | "hide";

// 隐藏到托盘后 CEF 页面不会卸载，启动延迟和 resize 轮询仍会执行。
// 用应用级门闩拦住这些过期回调，只有窗口真实获得焦点（例如从托盘恢复）才解除。
let windowHidden = false;
export function isWindowHidden(): boolean {
	return windowHidden;
}
export function noteWindowFocused(): void {
	windowHidden = false;
}

export function winControl(action: WinAction): boolean {
	let hiding = false;
	try {
		const ch = (window as any).channel;
		if (!ch?.call) return false;
		hiding = action === "hide";
		if (hiding) windowHidden = true;
		// 原生 RPC 签名是 call(name, callback, argsArray)。
		// 旧写法 call(name, action) 少了 callback 参数，等于从未生效（BUGS A6）。
		ch.call("winhelper.showWindow", () => {}, [action]);
		return true;
	} catch {
		if (hiding) windowHidden = false;
		return false;
	}
}

/**
 * 把主窗口带到最前并激活。
 * showWindow("restore") 只恢复窗口状态，不会抢前台；启动时窗口被其它窗口压住时，
 * CEF 页面看起来正常但鼠标全落在别的窗口上，用户感知就是“打开后啥都动不了”。
 * 原生 winhelper 提供 bringWindowToTop，必须走它。
 */
export function winBringToTop(): boolean {
	if (windowHidden) return false;
	try {
		const ch = (window as any).channel;
		if (!ch?.call) return false;
		ch.call("winhelper.bringWindowToTop", () => {}, []);
		return true;
	} catch {
		return false;
	}
}

/** 原生窗口拖动（winhelper.dragWindow，无参数，交给原生接管） */
export function winDrag(): void {
	try {
		const ch = (window as any).channel;
		ch?.call?.("winhelper.dragWindow", () => {}, []);
	} catch {
		/* 拖动失败不影响其它功能 */
	}
}

/** 原生交互式缩放。pos 取自客户端 bundle：topleft/topright/bottomleft/bottomright/right */
let lastResyncAt = 0;
/**
 * 【窗口变大后右边一大块黑】
 * 现象：拖动窗口边缘把窗口拉大后，CEF 的视图没有跟着窗口改大小，
 *      页面视口还是旧尺寸，右边多出来的区域是原生窗口底色（黑）。
 * 实测：`showWindow('maximize'/'restore')` 会正确同步视图，
 *      但 `winhelper.setWindowPosition` 在本版客户端里完全无效（连移动都不行），
 *      说明这是原生 `sizeWindow` 交互缩放路径没通知 CEF。
 * 兜底：检测到视口和窗口尺寸脱节时，让原生重发一次窗口矩形。
 * 阈值要容下最大化时的边框差（实测窗口 1936×1048 vs 视口 1920×1032，差 16px）。
 */
export async function resyncViewportIfNeeded(): Promise<void> {
	if (windowHidden || Date.now() - lastResyncAt < 1500) return;
	const p = await winGetPosition();
	// hide 可能在 getWindowPosition 的异步回调返回前发生，这里必须复查。
	if (windowHidden || !p) return;
	if (p.x <= -30000 || p.width <= 0) return; // 最小化
	const dw = Math.abs(p.width - window.innerWidth);
	const dh = Math.abs(p.height - window.innerHeight);
	if (dw <= 32 && dh <= 48) return; // 正常（含边框差）
	lastResyncAt = Date.now();
	try {
		const ch = (window as any).channel;
		// restore 对普通窗口是重发当前矩形，不会改变最大化状态，
		// 但会让原生重新走一遍 resize 通知链。
		ch?.call?.("winhelper.showWindow", () => {}, ["restore"]);
	} catch {
		/* 忽略 */
	}
}

/** 设置最小窗口尺寸（BUGS B12）：窄于这个尺寸布局会崩，直接从原生层卡住。 */
export function winSetMinSize(w: number, h: number): void {
	try {
		const ch = (window as any).channel;
		ch?.call?.("winhelper.setWindowSizeLimit", () => {}, [w, h]);
	} catch {
		/* 失败就靠 CSS 自适应兜底 */
	}
}

export type WinResizePos =
	| "topleft"
	| "topright"
	| "bottomleft"
	| "bottomright"
	| "left"
	| "right"
	| "top"
	| "bottom";
export function winResize(pos: WinResizePos): void {
	try {
		const ch = (window as any).channel;
		ch?.call?.("winhelper.sizeWindow", () => {}, [pos]);
	} catch {
		/* 缩放失败不影响其它功能 */
	}
}

export interface WinPosition {
	x: number;
	y: number;
	width: number;
	height: number;
	topmost?: boolean;
}

/** 读窗口位置/尺寸。最小化时 x/y = -32000，最大化判定用这个而不是本地猜。 */
export function winGetPosition(): Promise<WinPosition | null> {
	return new Promise((resolve) => {
		try {
			const ch = (window as any).channel;
			if (!ch?.call) return resolve(null);
			let done = false;
			const timer = window.setTimeout(() => {
				if (done) return;
				done = true;
				resolve(null);
			}, 800);
			ch.call(
				"winhelper.getWindowPosition",
				(r: WinPosition) => {
					if (done) return;
					done = true;
					window.clearTimeout(timer);
					resolve(r ?? null);
				},
				[],
			);
		} catch {
			resolve(null);
		}
	});
}

/** 订阅窗口状态变化（最大化/还原时原生主动推） */
export function winSubscribeStatus(
	cb: (s: { status?: string; width?: number; height?: number }) => void,
): void {
	try {
		const ch = (window as any).channel;
		ch?.call?.("winhelper.subscribeWindowStatus", (s: unknown) => cb((s ?? {}) as any), []);
	} catch {
		/* 订阅失败就退回轮询 */
	}
}
