export type ShortcutAction = "togglePlayback" | "previousTrack" | "nextTrack";
export type ShortcutModifier = "primary" | "alt" | "shift";

export interface ShortcutBinding {
	/** KeyboardEvent.code 优先，避免字母键受键盘布局影响。 */
	code: string;
	/** code 缺失时的后备值，同时用于低层 WebView 的兼容匹配。 */
	key: string;
	modifiers: ShortcutModifier[];
}

export type ShortcutSettings = Record<ShortcutAction, ShortcutBinding>;

export const SHORTCUT_ACTIONS: ShortcutAction[] = [
	"togglePlayback",
	"previousTrack",
	"nextTrack",
];

const MODIFIERS: ShortcutModifier[] = ["primary", "alt", "shift"];
const MODIFIER_CODES = new Set([
	"AltLeft",
	"AltRight",
	"ControlLeft",
	"ControlRight",
	"MetaLeft",
	"MetaRight",
	"ShiftLeft",
	"ShiftRight",
]);
const RESERVED_CODES = new Set([
	"Backspace",
	"Delete",
	"CapsLock",
	"ContextMenu",
	"Escape",
	"Tab",
]);

export interface ShortcutKeyboardEvent {
	code?: string;
	key?: string;
	ctrlKey?: boolean;
	metaKey?: boolean;
	altKey?: boolean;
	shiftKey?: boolean;
	repeat?: boolean;
	isComposing?: boolean;
	keyCode?: number;
	target?: unknown;
	preventDefault?: () => void;
	stopPropagation?: () => void;
	stopImmediatePropagation?: () => void;
}

interface ShortcutTargetLike {
	tagName?: string;
	isContentEditable?: boolean;
	closest?: (selector: string) => unknown;
}

export interface ShortcutDispatchContext {
	recording?: boolean;
}

let shortcutRecording = false;

/** Settings 录制控件与全局播放监听共享这一个状态，防止录制时误触播放。 */
export function setShortcutRecording(active: ShortcutAction | null): void {
	shortcutRecording = active !== null;
}

export function isShortcutRecording(): boolean {
	return shortcutRecording;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function normalizeModifiers(value: unknown): ShortcutModifier[] {
	if (!Array.isArray(value)) return [];
	const present = new Set(value.filter((v): v is ShortcutModifier =>
		typeof v === "string" && MODIFIERS.includes(v as ShortcutModifier),
	));
	return MODIFIERS.filter((modifier) => present.has(modifier));
}

export function normalizeShortcutBinding(value: unknown): ShortcutBinding | null {
	if (!isRecord(value)) return null;
	const code = typeof value.code === "string" ? value.code.trim() : "";
	if (!code) return null;
	const key = typeof value.key === "string" && value.key ? value.key : code;
	return { code, key, modifiers: normalizeModifiers(value.modifiers) };
}

export function createDefaultShortcuts(): ShortcutSettings {
	return {
		togglePlayback: { code: "Space", key: " ", modifiers: [] },
		previousTrack: {
			code: "ArrowLeft",
			key: "ArrowLeft",
			modifiers: ["primary"],
		},
		nextTrack: {
			code: "ArrowRight",
			key: "ArrowRight",
			modifiers: ["primary"],
		},
	};
}

/** 旧版 ams-settings 没有 shortcuts 字段时逐项补默认值，不丢其余设置。 */
export function loadShortcutSettings(value: unknown): ShortcutSettings {
	const defaults = createDefaultShortcuts();
	if (!isRecord(value)) return defaults;
	return {
		togglePlayback:
			normalizeShortcutBinding(value.togglePlayback) ?? defaults.togglePlayback,
		previousTrack:
			normalizeShortcutBinding(value.previousTrack) ?? defaults.previousTrack,
		nextTrack: normalizeShortcutBinding(value.nextTrack) ?? defaults.nextTrack,
	};
}

export function shortcutsEqual(
	a: ShortcutBinding | null,
	b: ShortcutBinding | null,
): boolean {
	if (!a || !b || a.code !== b.code) return false;
	return (
		a.modifiers.length === b.modifiers.length &&
		a.modifiers.every((modifier, index) => modifier === b.modifiers[index])
	);
}

export function findShortcutConflict(
	shortcuts: ShortcutSettings,
	action: ShortcutAction,
	binding: ShortcutBinding,
): ShortcutAction | null {
	for (const candidate of SHORTCUT_ACTIONS) {
		if (candidate !== action && shortcutsEqual(shortcuts[candidate], binding)) {
			return candidate;
		}
	}
	return null;
}

function eventMatchesBinding(
	event: ShortcutKeyboardEvent,
	binding: ShortcutBinding,
): boolean {
	const primary = Boolean(event.ctrlKey || event.metaKey);
	const hasPrimary = binding.modifiers.includes("primary");
	if (primary !== hasPrimary) return false;
	if (Boolean(event.altKey) !== binding.modifiers.includes("alt")) return false;
	if (Boolean(event.shiftKey) !== binding.modifiers.includes("shift")) return false;
	if (event.code && event.code === binding.code) return true;
	// 老 CEF/合成事件可能没有 code，退回到 key 匹配。
	return !event.code && typeof event.key === "string" && event.key === binding.key;
}

export function matchShortcutAction(
	event: ShortcutKeyboardEvent,
	shortcuts: ShortcutSettings,
): ShortcutAction | null {
	for (const action of SHORTCUT_ACTIONS) {
		if (eventMatchesBinding(event, shortcuts[action])) return action;
	}
	return null;
}

/** 侧栏快捷键与录制态、repeat 的统一判定，避免宿主长按造成侧栏连闪。 */
export type SidebarShortcutResolution = "toggle" | "consume" | null;

export function resolveSidebarShortcut(
	event: ShortcutKeyboardEvent,
	recording = shortcutRecording,
): SidebarShortcutResolution {
	if (recording) return null;
	const primary = Boolean(event.ctrlKey || event.metaKey);
	const matchesCode = event.code
		? event.code === "KeyB"
		: typeof event.key === "string" && event.key.toLowerCase() === "b";
	if (!primary || event.altKey || event.shiftKey || !matchesCode) return null;
	return event.repeat ? "consume" : "toggle";
}

export function keyboardEventToShortcut(
	event: ShortcutKeyboardEvent,
): ShortcutBinding | null {
	if (event.repeat || event.isComposing || event.keyCode === 229) return null;
	const code = typeof event.code === "string" ? event.code : "";
	if (!code || MODIFIER_CODES.has(code) || RESERVED_CODES.has(code)) return null;
	const modifiers: ShortcutModifier[] = [];
	if (event.ctrlKey || event.metaKey) modifiers.push("primary");
	if (event.altKey) modifiers.push("alt");
	if (event.shiftKey) modifiers.push("shift");
	return {
		code,
		key: typeof event.key === "string" && event.key ? event.key : code,
		modifiers,
	};
}

function isMacPlatform(options?: { mac?: boolean }): boolean {
	if (typeof options?.mac === "boolean") return options.mac;
	try {
		return /Mac|iPhone|iPad|iPod/i.test(navigator.userAgent);
	} catch {
		return false;
	}
}

export function formatShortcut(
	binding: ShortcutBinding,
	options?: { mac?: boolean },
): string {
	const mac = isMacPlatform(options);
	const labels: string[] = [];
	if (binding.modifiers.includes("primary")) labels.push(mac ? "⌘" : "Ctrl");
	if (binding.modifiers.includes("alt")) labels.push(mac ? "⌥" : "Alt");
	if (binding.modifiers.includes("shift")) labels.push(mac ? "⇧" : "Shift");
	if (binding.code === "Space") labels.push("空格");
	else labels.push(binding.key || binding.code);
	return mac ? labels.join("") : labels.join("+");
}

/** 输入、编辑、菜单和富文本控件不抢快捷键。按钮仍由全局播放快捷键处理。 */
export function isEditableShortcutTarget(target: unknown): boolean {
	if (!isRecord(target)) return false;
	const element = target as ShortcutTargetLike;
	if (element.isContentEditable) return true;
	const tag = typeof element.tagName === "string" ? element.tagName.toUpperCase() : "";
	if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
	if (typeof element.closest !== "function") return false;
	try {
		return Boolean(
			element.closest(
				"input, textarea, select, [contenteditable]:not([contenteditable='false']), [role='textbox']",
			),
		);
	} catch {
		return false;
	}
}

// These marked Library/queue buttons and the two lyric action buttons own
// unmodified Space as native activation. The capture listener must not pause
// instead; other controls and normal global shortcuts are unchanged.
function isExplicitButtonSpace(event: ShortcutKeyboardEvent, code: string): boolean {
	if ((code !== "Space" && code !== " ") || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
	const target = event.target;
	return typeof HTMLButtonElement !== "undefined" && target instanceof HTMLButtonElement &&
		target.ownerDocument.activeElement === target &&
		(target.matches("#amll-view [data-amll-queue-space]:not(:disabled)") ||
		target.matches(
			"#amshell-root .ams-winchrome .ams-winctl > button.wc:enabled, " +
			"#amshell-root .ams-toolbar button.ams-sidebar-toggle[aria-pressed]:enabled, " +
			"#amshell-root .am-radio-title-line > button.am-radio-compact-play:enabled, " +
			"body.amll-lyric-page-open #amll-view button.am-music-main-menu[aria-controls='amll-lyric-options']:enabled",
		) ||
		target.matches(
			"body.amll-lyric-page-open #amll-view .amll-control-thumb > button:enabled, " +
			"body.amll-lyric-page-open #amll-view button.am-music-like[data-amll-favorite]:enabled",
		) ||
		target.matches(
			"#amshell-root .am-album-intro > button.am-album-intro-disclosure:enabled, " +
			"#amshell-root .am-album-actions .am-playall > button:is(.play, .shuffle):enabled, " +
			"#amshell-root .am-library > nav.am-library-categories > button[data-ams-library-category]:enabled, " +
			"#amshell-root .am-library > section.am-library-owned > .am-owned-heading > button[data-ams-library-owned]:enabled, " +
			"#amshell-root .am-library > section.am-library-owned > .am-owned-list > li > button[data-ams-library-owned]:enabled",
		));
}

/**
 * 一次物理按键最多触发一次。repeat 事件和宿主重复派发的 keydown 都被屏蔽，
 * keyup 后才允许下一次触发。窗口失焦时调用 reset 可清除残留锁存。
 */
export class ShortcutDispatcher {
	private latched = new Map<string, ShortcutAction>();

	private swallow(event: ShortcutKeyboardEvent): void {
		event.preventDefault?.();
		event.stopPropagation?.();
		event.stopImmediatePropagation?.();
	}

	private physicalCode(event: ShortcutKeyboardEvent): string | null {
		if (typeof event.code === "string" && event.code) return event.code;
		return typeof event.key === "string" && event.key ? event.key : null;
	}

	handleKeyDown(
		event: ShortcutKeyboardEvent,
		shortcuts: ShortcutSettings,
		context: ShortcutDispatchContext = {},
	): ShortcutAction | null {
		if (
			context.recording ||
			shortcutRecording ||
			event.isComposing ||
			event.keyCode === 229 ||
			isEditableShortcutTarget(event.target)
		) {
			return null;
		}
		const code = this.physicalCode(event);
		if (!code) return null;
		// 已接管物理键的 repeat 或宿主重复 keydown 仍要吞掉默认行为，但不再触发动作。
		if (this.latched.has(code)) {
			this.swallow(event);
			return null;
		}
		if (event.repeat || isExplicitButtonSpace(event, code)) return null;
		const action = matchShortcutAction(event, shortcuts);
		if (!action) return null;
		this.latched.set(code, action);
		this.swallow(event);
		return action;
	}

	handleKeyUp(
		event: ShortcutKeyboardEvent,
		_shortcuts?: ShortcutSettings,
	): void {
		// keyup 不再重匹配修饰键。Ctrl 先松时仍按方向键的物理 code 解锁。
		const code = this.physicalCode(event);
		if (code) this.latched.delete(code);
	}

	reset(): void {
		this.latched.clear();
	}
}
