<script setup lang="ts">
// 侧栏（REFERENCE §1.1 + 2026 Liquid Glass 化）：
// - 无 macOS 红绿灯（Windows 窗口钮在顶栏右上角，WindowControls）
// - 播放列表分组动态渲染用户真实歌单（store["async:hostResource"].createPlaylist/favPlaylist）
// - 底部账户 = store.host（uid/nickName/avatarUrl，实机取证）
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import Icon from "./Icon.vue";
import Glass from "./Glass.vue";
import { useNCMStore } from "../../ncm/store";
import { canSuggestSearch, ncmApi, type SearchSuggestion } from "../../ncm/api";
import { clampSidebarPx, useSettings } from "../theme";
import { closeAMLlyricPage, nativeShellInert, shellUi } from "../ui";

const route = useRoute();
const router = useRouter();
const ncm = useNCMStore();

const sidebarRail = ref<InstanceType<typeof Glass> | null>(null);
const searchInput = ref<HTMLInputElement | null>(null);
const searchText = ref("");
const suggestions = ref<SearchSuggestion[]>([]);
const searchPending = ref(false);
const searchLoadingHint = ref(false);
const searchComposing = ref(false);
const searchActive = ref(-1);
const searchOpen = computed(() => suggestions.value.length > 0);
const searchCapturesEscape = computed(() => searchOpen.value || searchPending.value || searchComposing.value);
const suggestionKinds = { keyword: "", artist: "艺人", song: "歌曲", album: "专辑" };
const SUGGEST_DEBOUNCE_MS = 240;
const SUGGEST_HINT_MS = 280;
let searchTimer: number | undefined;
let searchHintTimer: number | undefined;
let searchRequest: AbortController | undefined;
let searchGeneration = 0;
let searchTrustedCompositionValue: string | undefined;

function dismissSearchHint() {
	if (searchHintTimer !== undefined) window.clearTimeout(searchHintTimer);
	searchHintTimer = undefined;
	searchLoadingHint.value = false;
}

function clearSearchSuggestions() {
	searchGeneration++;
	if (searchTimer !== undefined) window.clearTimeout(searchTimer);
	searchTimer = undefined;
	dismissSearchHint();
	searchRequest?.abort();
	searchRequest = undefined;
	searchPending.value = false;
	searchActive.value = -1;
	suggestions.value = [];
}
function scheduleSearchSuggestions() {
	clearSearchSuggestions();
	const prefix = searchText.value.trim();
	if (!canSuggestSearch(searchText.value) || searchComposing.value || document.hidden ||
		document.activeElement !== searchInput.value || !shellUi.sidebarOpen) return;
	const generation = searchGeneration;
	searchPending.value = true;
	searchTimer = window.setTimeout(async () => {
		searchTimer = undefined;
		if (generation !== searchGeneration || document.hidden ||
			document.activeElement !== searchInput.value || !shellUi.sidebarOpen) {
			if (generation === searchGeneration) searchPending.value = false;
			return;
		}
		const request = new AbortController();
		searchRequest = request;
		searchHintTimer = window.setTimeout(() => {
			searchHintTimer = undefined;
			if (searchRequest === request && !request.signal.aborted && searchGeneration === generation &&
				!document.hidden && document.activeElement === searchInput.value) searchLoadingHint.value = true;
		}, SUGGEST_HINT_MS);
		try {
			const rows = await ncmApi.searchSidebarSuggest(prefix, request.signal);
			if (request.signal.aborted || searchGeneration !== generation || searchComposing.value || document.hidden ||
				document.activeElement !== searchInput.value || searchText.value.trim() !== prefix || !shellUi.sidebarOpen) return;
			suggestions.value = rows;
		} finally {
			if (searchRequest === request) {
				searchRequest = undefined;
				searchPending.value = false;
				dismissSearchHint();
			}
		}
	}, SUGGEST_DEBOUNCE_MS);
}
function onSearchInput(event: Event) {
	if (!event.isTrusted || !(event.currentTarget instanceof HTMLInputElement)) return;
	searchText.value = event.currentTarget.value;
	if ((event as InputEvent).isComposing === true) {
		if (searchComposing.value) searchTrustedCompositionValue = searchText.value;
		return;
	}
	// A trusted non-composing input also ends a composition on older WebViews.
	if (searchComposing.value && (event as InputEvent).isComposing !== false) return;
	searchComposing.value = false;
	searchTrustedCompositionValue = undefined;
	scheduleSearchSuggestions();
}
function onSearchCompositionStart(event: CompositionEvent) {
	if (!event.isTrusted) return;
	searchComposing.value = true;
	searchTrustedCompositionValue = undefined;
	clearSearchSuggestions();
}
function onSearchCompositionEnd(event: CompositionEvent) {
	if (!(event.currentTarget instanceof HTMLInputElement)) return;
	const value = event.currentTarget.value;
	// Some embedded IMEs relay compositionend. Only rely on such an event
	// when a focused, trusted composition already produced the same text.
	if (!event.isTrusted && (!searchComposing.value || searchTrustedCompositionValue !== value ||
		document.activeElement !== event.currentTarget)) return;
	searchComposing.value = false;
	searchTrustedCompositionValue = undefined;
	searchText.value = value;
	scheduleSearchSuggestions();
}
function onSearchBlur() {
	searchTrustedCompositionValue = undefined;
	searchComposing.value = false;
	clearSearchSuggestions();
}
function searchVisibilityChanged() {
	if (document.hidden) onSearchBlur();
}
function selectSearchTerm(raw: string) {
	const query = raw.trim();
	if (!query) return;
	searchText.value = query;
	clearSearchSuggestions();
	void router.push("/search/" + encodeURIComponent(query));
}
function onSearchKeyDown(event: KeyboardEvent) {
	if (searchComposing.value || event.isComposing || event.keyCode === 229 ||
		event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
	if (event.key === "Escape" && searchCapturesEscape.value) {
		event.preventDefault();
		event.stopPropagation();
		clearSearchSuggestions();
		return;
	}
	if ((event.key === "ArrowDown" || event.key === "ArrowUp") && searchOpen.value) {
		event.preventDefault();
		event.stopPropagation();
		const count = suggestions.value.length;
		searchActive.value = event.key === "ArrowDown"
			? (searchActive.value + 1) % count
			: (searchActive.value < 0 ? count - 1 : (searchActive.value + count - 1) % count);
		void nextTick(() => {
			if (searchActive.value >= 0) document.getElementById("ams-search-option-" + searchActive.value)
				?.scrollIntoView({ block: "nearest" });
		});
		return;
	}
	if (event.key !== "Enter" || event.repeat || !(event.currentTarget instanceof HTMLInputElement)) return;
	const query = suggestions.value[searchActive.value]?.label ?? event.currentTarget.value;
	if (query.trim()) {
		event.preventDefault();
		event.stopPropagation();
		selectSearchTerm(query);
	}
}
watch(() => route.fullPath, onSearchBlur);
watch(() => shellUi.sidebarOpen, (open) => {
	if (open) return;
	onSearchBlur();
	const rail = sidebarRail.value?.$el;
	if (!(rail instanceof HTMLElement) || !rail.contains(document.activeElement)) return;
	rail.closest("#amshell-root")?.querySelector<HTMLButtonElement>(".ams-toolbar .ams-sidebar-toggle:enabled")
		?.focus({ preventScroll: true });
});
onMounted(() => {
	document.addEventListener("visibilitychange", searchVisibilityChanged);
	window.addEventListener("blur", onSearchBlur);
});
onBeforeUnmount(() => {
	document.removeEventListener("visibilitychange", searchVisibilityChanged);
	window.removeEventListener("blur", onSearchBlur);
	onSearchBlur();
});

// 用户 m01720：去掉侧栏折叠（disclosure）选项——没用，改回常显平铺；同时不显示 "Apple Music" 分组标题。

// 汉堡按钮 toggle（BUGS A1）：
// 旧实现无条件 router.push({name:'settings'})，Vue Router 4 对同路由导航直接 abort，
// 所以第二次点击是空操作。这里记住进入设置前的完整路径（含 query，例如
// /library?tab=3），再点时原路返回。
const lastNonSettings = ref<string>("/");
function onBurger() {
	// 歌词页打开时壳内容被 display:none，直接切设置会只剩歌词页，
	// 看起来像“点设置卡死”。先退回歌词页再进入设置。
	if (document.body.classList.contains("amll-lyric-page-open") || document.body.classList.contains("ams-lyric-covered")) {
		void closeAMLlyricPage();
	}
	if (route.name === "settings") {
		router.push(lastNonSettings.value || "/");
	} else {
		lastNonSettings.value = route.fullPath;
		router.push({ name: "settings" });
	}
}

// 侧栏拖宽（BUGS A5）：右缘 7px 命中区，实时写 --am-sidebar-w，松手持久化。
// 双击复位 232px。歌词页打开时壳隐藏，禁用。
const { settings, setSidebarPx } = useSettings();
const resizing = ref(false);
function onResizeDown(e: PointerEvent) {
	if (document.body.classList.contains("amll-lyric-page-open")) return;
	if (e.button !== 0) return;
	e.preventDefault();
	const startX = e.clientX;
	const startW = settings.sidebarPx;
	const root = document.getElementById("amshell-root");
	resizing.value = true;
	const move = (ev: PointerEvent) => {
		const w = clampSidebarPx(startW + (ev.clientX - startX));
		settings.sidebarPx = w;
		root?.style.setProperty("--am-sidebar-w", `${w}px`);
	};
	const up = () => {
		resizing.value = false;
		window.removeEventListener("pointermove", move);
		window.removeEventListener("pointerup", up);
		window.removeEventListener("pointercancel", up);
		window.removeEventListener("blur", up);
		setSidebarPx(settings.sidebarPx);
	};
	window.addEventListener("pointermove", move);
	window.addEventListener("pointerup", up);
	// 拖到窗口外松手 / 窗口失焦时 pointerup 收不到，.dragging 会卡住 →
	// 红线一直挂在侧栏边缘。补上 cancel/blur 清理。
	window.addEventListener("pointercancel", up);
	window.addEventListener("blur", up);
}
function onResizeReset() {
	setSidebarPx(232);
}

const mainNav = [
	{ name: "home", label: "主页", icon: "home" },
	{ name: "browse", label: "新内容", icon: "new" },
	{ name: "radio", label: "广播", icon: "radio" },
];

const libraryNav = [
	{ tab: 0, label: "最近播放", icon: "recently" },
	{ tab: 1, label: "艺人", icon: "artists" },
	{ tab: 2, label: "专辑", icon: "albums" },
	{ tab: 3, label: "歌曲", icon: "songs" },
	{ tab: 4, label: "我喜欢的音乐", icon: "star" }, // Apple 逻辑：Favorite Songs 是资料库成员（★），不混入播放列表
];

const likedId = computed(() => {
	// 我喜欢的音乐 = 用户创建歌单里名为「xx喜欢的音乐」的第一张（网易云固定首张）
	const first = ncm.createPlaylists[0];
	return first && /喜欢的音乐$/.test(first.name) ? first.id : null;
});

const libraryTab = computed(() =>
	route.name === "library" ? Number(route.query.tab ?? 0) : -1,
);

// 底部折叠组已删除（用户指令 2026-10-28）：左下角头像/账号整体去掉，
// 所有设置项统一收进顶部三横线打开的设置页，不在此处保留任何入口。
</script>

<template>
	<!-- 预烘焙毛玻璃（Glass）：blur 源=当前封面，backdrop-filter 已废弃 -->
	<Glass
		ref="sidebarRail"
		class="ams-sidebar"
		:inert="!shellUi.sidebarOpen && nativeShellInert ? true : undefined"
		:aria-hidden="shellUi.sidebarOpen ? undefined : true"
		rail-beat
		:class="{ collapsed: !shellUi.sidebarOpen, 'is-resizing': resizing }"
	>
		<!-- 侧栏宽度拖拽把手（BUGS A5）：贴在右缘，视觉 1px，hover 变强调色 -->
		<div
			class="ams-sidebar-resize"
			:class="{ dragging: resizing }"
			title="拖动调整侧栏宽度，双击复位"
			@pointerdown="onResizeDown"
			@dblclick.stop="onResizeReset"
		></div>
		<!-- 顶部三横线：设置总入口（用户指定位置：搜索框之上、侧栏最顶部） -->
		<div class="ams-side-head">
			<button class="ams-burger" title="设置" :tabindex="shellUi.sidebarOpen ? undefined : -1" @click="onBurger">
				<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
					<rect x="2" y="3.5" width="12" height="1.6" rx="0.8" fill="currentColor" />
					<rect x="2" y="7.2" width="12" height="1.6" rx="0.8" fill="currentColor" />
					<rect x="2" y="10.9" width="12" height="1.6" rx="0.8" fill="currentColor" />
				</svg>
			</button>
		</div>
		<div class="ams-search">
			<Icon name="search" :size="13" />
			<input
				ref="searchInput"
				:tabindex="shellUi.sidebarOpen ? undefined : -1"
				:value="searchText"
				type="text"
				placeholder="搜索"
				autocomplete="off"
				spellcheck="false"
				role="combobox"
				aria-label="搜索"
				aria-autocomplete="list"
				:aria-expanded="searchOpen"
				:aria-controls="searchOpen ? 'ams-search-suggestion-list' : undefined"
				:aria-busy="searchPending || undefined"
				:aria-activedescendant="searchOpen && searchActive >= 0 ? 'ams-search-option-' + searchActive : undefined"
				:data-ams-search-escape="searchCapturesEscape ? '' : undefined"
				@input="onSearchInput"
				@compositionstart="onSearchCompositionStart"
				@compositionend="onSearchCompositionEnd"
				@keydown="onSearchKeyDown"
				@blur="onSearchBlur"
			/>
			<Transition name="ams-suggest">
				<div v-if="searchOpen || searchLoadingHint" class="ams-search-popup">
					<ul v-if="searchOpen" id="ams-search-suggestion-list" role="listbox" aria-label="艺人建议" class="ams-search-suggestions">
						<li
							v-for="(suggestion, index) in suggestions"
							:id="'ams-search-option-' + index"
							:key="suggestion.label"
							:aria-selected="searchActive === index"
							role="option"
							@mousedown.prevent
							@click="($event.isTrusted && selectSearchTerm(suggestion.label))"
						>
							<span>{{ suggestion.label }}</span>
							<small v-if="suggestionKinds[suggestion.kind]">{{ suggestionKinds[suggestion.kind] }}</small>
						</li>
					</ul>
					<div v-else role="status" class="ams-search-hint">正在查找艺人…</div>
				</div>
			</Transition>
		</div>
		<nav class="ams-nav">
			<div class="ams-group-body">
				<button
					v-for="item in mainNav"
					:key="item.name"
					class="ams-nav-row"
					:tabindex="shellUi.sidebarOpen ? undefined : -1"
					:class="{ selected: route.name === item.name }"
					@click="router.push({ name: item.name })"
				>
					<Icon :name="item.icon" :size="17" />
					<span>{{ item.label }}</span>
				</button>
			</div>

			<div class="ams-group-label">资料库</div>
			<div class="ams-group-body">
				<button
					v-for="item in libraryNav"
					:key="item.tab"
					class="ams-nav-row"
					:tabindex="shellUi.sidebarOpen ? undefined : -1"
					:class="{ selected: libraryTab === item.tab }"
					@click="router.push({ name: 'library', query: { tab: item.tab } })"
				>
					<Icon :name="item.icon" :size="17" />
					<span>{{ item.label }}</span>
				</button>
			</div>

			<div v-if="ncm.createPlaylists.length || ncm.favPlaylists.length" class="ams-group-label">播放列表</div>
			<div class="ams-pl-scroll">
				<button
					v-for="p in ncm.createPlaylists"
					:key="'c' + p.id"
					class="ams-nav-row pl"
					:tabindex="shellUi.sidebarOpen ? undefined : -1"
					:class="{ selected: route.name === 'playlist' && route.params.id === p.id }"
					:title="p.name"
					@click="router.push(`/playlist/${p.id}`)"
				>
					<img v-if="p.cover" class="pl-cover" :src="p.cover + '?param=36y36'" alt="" loading="lazy" />
					<span v-else class="pl-cover fallback"><Icon name="playlist" :size="12" /></span>
					<span class="pl-name">{{ p.name }}</span>
				</button>
				<button
					v-for="p in ncm.favPlaylists"
					:key="'f' + p.id"
					class="ams-nav-row pl"
					:tabindex="shellUi.sidebarOpen ? undefined : -1"
					:class="{ selected: route.name === 'playlist' && route.params.id === p.id }"
					:title="p.name"
					@click="router.push(`/playlist/${p.id}`)"
				>
					<img v-if="p.cover" class="pl-cover" :src="p.cover + '?param=36y36'" alt="" loading="lazy" />
					<span v-else class="pl-cover fallback"><Icon name="playlist" :size="12" /></span>
					<span class="pl-name">{{ p.name }}</span>
				</button>
			</div>
		</nav>
	</Glass>
</template>

<style lang="scss" scoped>
.ams-sidebar {
	width: var(--am-sidebar-w);
	min-width: var(--am-sidebar-w); // 防横向溢出：flex 子项默认 min-width:auto 会撑破容器
	flex: 0 0 auto;
	display: flex;
	flex-direction: column;
	// 【侧栏红线位置不对】
	// 原来这里有一条常驻 `border-right`，而拖拽把手又在 right:-3px 处画一条 1px 线，
	// 两条线叠在一起且被 Glass 的圆角/overflow 裁切，hover 时红线会跑到错误的位置。
	// Apple Music 的侧栏和内容之间本来就没有硬分割线 —— 靠材质差区分。
	// 所以：去掉常驻边框，只保留 hover 时贴边的那一条。
	padding: 12px 10px 10px;
	overflow: hidden;
	position: relative;
	visibility: visible;
	// 【BUGS B12】侧栏收起：宽度归零 + 不参与布局，并保留过渡
	transition:
		width 220ms var(--am-ease-page),
		min-width 220ms var(--am-ease-page),
		padding-left 220ms var(--am-ease-page),
		padding-right 220ms var(--am-ease-page),
		opacity 160ms var(--am-ease-hover),
		visibility 0s linear;
	// 【拖动不跟手】这条 220ms 的 width 过渡在拖动时也生效，
	// 鼠标已经移了 50px，宽度要 220ms 才追上 —— 手感就是“粘”。
	// 拖动期间直接关掉过渡，松手后再恢复（收起/展开的动画不受影响）。
	&.is-resizing {
		transition: none;
	}
	// 【拖动线不贴边】拖拽把手的定位基准是 .am-glass-content，
	// 而它是 position:relative 且被侧栏 padding(10px) 内缩了，
	// 导致把手整体往里偏 10px（实测边界 200、把手 183~190）。
	// 让它不建立定位上下文，把手就改成相对 .ams-sidebar 定位，贴住外缘。
	:deep(.am-glass-content) {
		position: static;
	}
	&.collapsed {
		width: 0;
		min-width: 0;
		padding-left: 0;
		padding-right: 0;
		opacity: 0;
		visibility: hidden;
		// Paint the closing tail, but drop interaction as soon as it begins.
		transition-delay: 0s, 0s, 0s, 0s, 0s, 220ms;
		pointer-events: none;
		.ams-sidebar-resize {
			display: none;
		}
	}
}
// 拖拽把手：7px 命中区，视觉上只有 hover 时 1px 高亮线
.ams-sidebar-resize {
	position: absolute;
	top: 0;
	// 贴住侧栏外边缘（不留偏移，避免“红线位置不对”）
	right: 0;
	bottom: 0;
	width: 7px;
	cursor: col-resize;
	z-index: 5;
	touch-action: none;
	&::after {
		content: "";
		position: absolute;
		// 线的中心落在侧栏边界上
		right: 0;
		top: 0;
		bottom: 0;
		width: 1px;
		background: transparent;
		transition: background-color 140ms var(--am-ease-hover);
	}
	&:hover::after,
	&.dragging::after {
		// 【红线位置不对】之前用的是 accent 红。Apple 的侧栏拖拽只有光标变化，
		// 不画彩色线；而且拖到窗口外松手时 .dragging 会卡住，红线就一直挂在边上。
		// 改成中性细线（弱对比），只在拖拽时略强一点。
		background: rgba(255, 255, 255, 0.16);
	}
	&.dragging::after {
		background: rgba(255, 255, 255, 0.3);
	}
}
// 顶部三横线入口（用户指令 2026-10-28）：放在搜索框之上，点击进入设置页
.ams-side-head {
	display: flex;
	align-items: center;
	height: 26px;
	margin: 0 0 6px;
	flex: 0 0 auto;
}
.ams-burger {
	width: 26px;
	height: 26px;
	display: flex;
	align-items: center;
	justify-content: center;
	border-radius: 7px;
	color: var(--am-label-2);
	transition: background 150ms var(--am-ease-hover), color 150ms var(--am-ease-hover);
	&:hover {
		background: var(--am-hover);
		color: var(--am-label);
	}
	&:active { transform: scale(0.94); }
	svg { display: block; }
}
.ams-search {
	display: flex;
	align-items: center;
	gap: 6px;
	height: 30px;
	border-radius: 8px;
	background: var(--am-selected-pill);
	padding: 0 9px;
	color: var(--am-label-2);
	margin-bottom: 8px;
	flex: 0 0 auto;
	&:focus-within {
		outline: none !important;
		box-shadow: none !important;
	}
	input {
		flex: 1;
		border: 0;
		background: none;
		outline: none !important;
		box-shadow: none !important;
		font-size: 13px;
		color: var(--am-label);
		&:focus,
		&:focus-visible {
			outline: none !important;
			box-shadow: none !important;
		}
	}
}
/* The list overlays only the existing rail; opening it never reflows navigation. */
.ams-search {
	position: relative;
	z-index: 4;
	input { min-width: 0; }
}
.ams-search-popup {
	position: absolute;
	top: calc(100% + 4px);
	left: 0;
	right: 0;
	margin: 0;
	overflow: hidden;
	padding: 4px;
	border-radius: 10px;
	border: 1px solid rgba(255,255,255,.10);
	background: rgba(37,37,39,.96);
	box-shadow: 0 5px 14px rgba(0,0,0,.24), 0 1px 3px rgba(0,0,0,.10);
	-webkit-backdrop-filter: blur(13px) saturate(115%);
	backdrop-filter: blur(13px) saturate(115%);
	color: var(--am-label);
}
.ams-search-suggestions {
	margin: 0;
	padding: 0;
	list-style: none;
	max-height: min(174px, calc(100vh - 101px));
	overflow: auto;
	overscroll-behavior: contain;
	li {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
		min-height: 29px;
		border-radius: 6px;
		padding: 0 8px;
		font-size: 12px;
		line-height: 16px;
		cursor: pointer;
		&:hover, &[aria-selected="true"] { background: var(--am-hover); }
		span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
		small { color: var(--am-label-2); font-size: 10px; flex: 0 0 auto; }
	}
}
.ams-search-hint {
	min-height: 29px;
	display: flex;
	align-items: center;
	padding: 0 8px;
	font-size: 12px;
	color: var(--am-label-2);
	pointer-events: none;
}
#amshell-root[data-theme="light"] .ams-search-popup {
	background: rgba(250,250,251,.97);
	border-color: rgba(0,0,0,.10);
	box-shadow: 0 5px 14px rgba(0,0,0,.14), 0 1px 3px rgba(0,0,0,.06);
}
#amshell-root[data-transparency="reduced"] .ams-search-popup {
	background: rgb(37,37,39);
	-webkit-backdrop-filter: none;
	backdrop-filter: none;
}
#amshell-root[data-theme="light"][data-transparency="reduced"] .ams-search-popup { background: rgb(250,250,251); }
.ams-suggest-enter-active { transition: opacity 135ms var(--am-ease-page), transform 135ms var(--am-ease-page); }
.ams-suggest-enter-from { opacity: 0; transform: translateY(-2px); }
.ams-suggest-leave-active { pointer-events: none; transition: opacity 90ms ease-out; }
.ams-suggest-leave-to { opacity: 0; }
#amshell-root[data-motion="reduced"] .ams-suggest-enter-active,
#amshell-root[data-motion="reduced"] .ams-suggest-leave-active { transition: none; }
@media (prefers-reduced-motion: reduce) {
	.ams-suggest-enter-active, .ams-suggest-leave-active { transition: none; }
}
@media (forced-colors: active) {
	.ams-search-popup {
		background: Canvas;
		border-color: ButtonText;
		color: CanvasText;
		box-shadow: none;
		-webkit-backdrop-filter: none;
		backdrop-filter: none;
	}
	.ams-search-suggestions li[aria-selected="true"] { background: Highlight; color: HighlightText; }
}

.ams-nav {
	flex: 1 1 0;
	min-width: 0; // 允许行收缩触发 ellipsis，而不是把容器撑破
	min-height: 0;
	overflow-y: auto;
	scrollbar-width: none;
	&::-webkit-scrollbar { display: none; }
	// 用户明确要求删除底部渐隐遮罩（头像上方的白色渐变），不再保留
}
.ams-group-toggle {
	display: flex;
	align-items: center;
	gap: 4px;
	width: 100%;
	height: 24px;
	padding: 0 10px;
	margin-top: 10px;
	font-size: 11px;
	font-weight: 600;
	letter-spacing: 0.01em;
	color: var(--am-label-3);
	border-radius: 6px;
	transition: color 150ms var(--am-ease-hover);
	&:hover {
		color: var(--am-label-2);
	}
	.chev {
		flex: 0 0 auto;
		color: var(--am-label-3);
		transform: rotate(90deg);
		transition: transform 180ms var(--am-ease-page);
	}
	&.collapsed .chev {
		transform: rotate(0deg);
	}
	span {
		flex: 1;
		text-align: left;
		white-space: nowrap;
	}
}
.ams-group-label {
	display: flex;
	align-items: center;
	height: 24px;
	padding: 0 10px;
	margin-top: 10px;
	font-size: 11px;
	font-weight: 600;
	letter-spacing: 0.01em;
	color: var(--am-label-3);
	white-space: nowrap;
}
.ams-group-body {
	display: block;
}
.ams-nav-row {
	display: flex;
	align-items: center;
	gap: 8px;
	width: 100%;
	height: 30px;
	padding: 0 10px;
	border-radius: 8px;
	font-size: 13px;
	color: var(--am-label);
	transition: background 150ms var(--am-ease-hover);
	svg { color: var(--am-accent); flex: 0 0 auto; }
	&:hover { background: var(--am-hover); }
	&.selected { background: var(--am-selected-pill); }
	&.selected span { color: var(--am-accent); }
	&.disabled { opacity: 0.4; }
	.pl-cover {
		width: 20px;
		height: 20px;
		border-radius: 5px;
		object-fit: cover;
		flex: 0 0 auto;
	}
	.pl-cover.fallback {
		display: flex;
		align-items: center;
		justify-content: center;
		background: var(--am-accent-soft);
		color: var(--am-accent);
	}
		// 行右内边距：歌名永不贴侧栏右缘（实机：.pl-name right=211=容器右缘，贴边像硬切）
		&.pl {
			padding-right: 12px;
			flex: 0 0 auto; // 行高固定，滚动区不为难最后一行
		}
	.pl-name {
		flex: 1 1 auto;
		min-width: 0; // flex 省略号链关键位：允许收缩到 0 才触发 ellipsis
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		color: var(--am-label);
		text-align: left;
	}
	// 右侧固定留白：hover 操作位，避免长歌名顶死容器边缘
	&::after {
		content: "";
		flex: 0 0 2px;
	}
}
.ams-pl-scroll {
	min-width: 0;
	padding-right: 6px; // 预留滚动条宽度
	// 不再设 max-height/overflow（嵌套滚动把最后一行拦腰切——实机截图实锤），
	// 播放列表随整栏 .ams-nav 滚动，flex 布局占满剩余高度
}
</style>
