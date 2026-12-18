<script setup lang="ts">
// 资料库（数据源已实机打通）：
// tab0 最近播放：登录接口必失败（凭据实证）→ 当前播放队列兜底（诚实标注）
// tab4 我喜欢的音乐：store.createPlaylist 首张「xx喜欢的音乐」→ 匿名 /api/v6/playlist/detail
//     拿 trackIds → /api/song/detail 批量补全（均实证可用）
// tab5 全部播放列表：store.createPlaylist + favPlaylist（真实数据）
// tab1-3 艺人/专辑/歌曲：网易云无对应视图，不造假数据
import { ref, watch, computed, reactive, nextTick, onActivated, onDeactivated, onBeforeUnmount } from "vue";
import { useRoute, useRouter } from "vue-router";
import CoverRow from "../components/CoverRow.vue";
import Icon from "../components/Icon.vue";
import TrackList from "../components/TrackList.vue";
import Skeleton from "../components/Skeleton.vue";
import PlayAllButton from "../components/PlayAllButton.vue";
import { ncmApi, type SongView } from "../../ncm/api";
import { useNCMStore } from "../../ncm/store";
import { ncmControls } from "../../ncm/controls";

const route = useRoute();
const router = useRouter();
const ncm = useNCMStore();

const tab = computed(() => Number(route.query.tab ?? 0));
const favoriteView = computed(() => tab.value === 4);
const recent = ref<SongView[] | null>(null);
const recentFromQueue = ref(false);
const liked = ref<SongView[]>([]);
const loading = ref(false);
const libraryRoot = ref<HTMLElement | null>(null);
const libraryWidth = ref<"regular" | "compact" | "tiny">("regular");
let sizeObserver: ResizeObserver | undefined;
const ownedColumns = ref(1);

// TrackList is shared. Give the library's song names space based on the actual
// content column, not the window width (the sidebar can be open or closed).
function sizeLibrary(width: number) {
	if (width <= 0) return;
	libraryWidth.value = width < 310 ? "tiny" : width < 450 ? "compact" : "regular";
	ownedColumns.value = width >= 690 ? 4 : width >= 525 ? 3 : width >= 335 ? 2 : 1;
}
function stopSizing() {
	sizeObserver?.disconnect();
	sizeObserver = undefined;
}
onActivated(() => {
	const root = libraryRoot.value;
	if (!root) return;
	sizeLibrary(root.clientWidth);
	if (typeof ResizeObserver === "function") {
		stopSizing();
		sizeObserver = new ResizeObserver(([entry]) => { if (entry) sizeLibrary(entry.contentRect.width); });
		sizeObserver.observe(root);
	}
});
onDeactivated(stopSizing);
onBeforeUnmount(stopSizing);

async function changeCategory(index: number, event: MouseEvent) {
	if (tab.value === index) return;
	const source = event.currentTarget as HTMLButtonElement;
	const host = source.closest("#amshell-root");
	const restoreFocus = event.detail === 0;
	const failure = await router.push({ name: "library", query: { tab: index } });
	if (!restoreFocus || failure || !host?.isConnected) return;
	// The App's keep-alive key is the full path, so the focused button belongs
	// to the cached outgoing page. On keyboard selection only, move focus to
	// its equivalent in the newly activated page; never steal another focus.
	await nextTick();
	if (route.name !== "library" || Number(route.query.tab ?? 0) !== index) return;
	if (document.activeElement !== document.body && document.activeElement !== source) return;
	host.querySelector<HTMLButtonElement>('.am-library-category[aria-current="page"]')?.focus({ preventScroll: true });
}

const favoriteSummary = computed(() => `${liked.value.length} 首歌曲 · ${fmtTotal(liked.value)}`);

const tabs = ["最近播放", "艺人", "专辑", "歌曲", "我喜欢的音乐", "全部播放列表"];

// 【BUGS B8】只显示“真的有数据源”的视图。
// 之前 6 个 tab 全量渲染，其中有些在网易云没有对应数据源，点进去只能是空壳/
// “无对应数据源”占位——用户明确要求：没数据源就不要显示。
// 索引保持不变（侧栏用 /library?tab=N 跳转，不能改），只把不可用的隐藏。
const tabAvail = computed<boolean[]>(() => {
	const avail = [true, true, true, true, !!likedId.value, allPlaylists.value.length > 0];
	// 派生池加载完且为空 → 艺人/专辑/歌曲 三个视图都没有数据源
	if (poolLoaded.value && pool.value.length === 0) {
		avail[1] = false;
		avail[2] = false;
		avail[3] = false;
	}
	return avail;
});

const visibleTabs = computed(() =>
	tabs.map((label, i) => ({ label, i })).filter((t) => tabAvail.value[t.i]),
);

// 艺人/专辑/歌曲：从已实证数据源派生（每日推荐 34 首匿名可用 + 当前队列 + 喜欢歌单），
// 不再置灰——用户明确要求无死入口（六批补充）
const pool = ref<SongView[]>([]); // 派生源歌曲池
const poolLoaded = ref(false);

let poolPromise: Promise<void> | null = null;
async function ensurePool() {
	if (poolPromise) return poolPromise;
	poolPromise = (async () => {
		const daily = (await ncmApi.dailyRecommend()) ?? [];
		const merged: SongView[] = [];
		const seen = new Set<string>();
		for (const s of [...daily, ...queueSongs.value]) {
			if (s.id && !seen.has(s.id)) {
				seen.add(s.id);
				merged.push(s);
			}
		}
		pool.value = merged;
		// 【BUG】poolLoaded 必须在**加载完成之后**才置 true。
		// 原来它在 await 之前就置 true，加载期间 pool 还是空的 →
		// tabAvail[1..3] 被判成“无数据源” → 下面那个 immediate watcher
		// 立刻把用户从「艺人/专辑/歌曲」弹回「最近播放」。
		poolLoaded.value = true;
	})();
	return poolPromise;
}

const albumItems = computed(() => {
	const seen = new Set<string>();
	const out: { id: string; name: string; cover: string; sub?: string }[] = [];
	for (const s of pool.value) {
		if (!s.albumId || seen.has(String(s.albumId))) continue;
		seen.add(String(s.albumId));
		out.push({ id: String(s.albumId), name: s.albumName || "未知专辑", cover: s.cover, sub: s.artistLine });
		if (out.length >= 30) return out; // 同上封顶
	}
	return out;
});

// 艺人头像表（id → 头像 URL）。必须声明在这里：下面的 watch 带 immediate:true，
// 点「艺人」进来时会在 setup 阶段**同步**回调 → enrichArtistCovers() → 读这张表。
// 它原来声明在 watch 之后，那一刻还在 TDZ 里，抛 ReferenceError；而 Vue 的 watch
// 回调由 callWithAsyncErrorHandling 包裹，异常只 warn 不冒泡 ——
// 表现就是「一条请求都没发、30 个艺人全是首字占位、控制台还不报错」。
const artistCoverMap = reactive<Record<string, string>>({});
const artistCoverCache = new Map<string, string>();

const artistItems = computed(() => {
	const seen = new Set<string>();
	const out: { id: string; name: string; cover: string; sub?: string }[] = [];
	for (const s of pool.value) {
		for (const a of s.artists) {
			if (!a.id || seen.has(String(a.id))) continue;
			seen.add(String(a.id));
			out.push({ id: String(a.id), name: a.name, cover: artistCoverMap[a.id] ?? "", sub: "艺人" });
			if (out.length >= 30) return out; // 派生聚合封顶，防大队列全量渲染
		}
	}
	return out;
});

const songItems = computed(() => pool.value);

const likedId = computed(() => {
	const first = ncm.createPlaylists[0];
	return first && /喜欢的音乐$/.test(first.name) ? first.id : null;
});


// Only the host's created-playlist slice can feed this panel. We keep the
// separate Favorites category out of the panel and cross-check owner IDs when
// the host provides them; followed playlists never establish ownership.
const ownPlaylists = computed(() => {
	const owner = ncm.profile;
	if (!owner?.uid || owner.isAnonymous) return [];
	const seen = new Set<string>();
	return ncm.createPlaylists.filter((p) => {
		if (!p.id || p.id === likedId.value || seen.has(p.id)) return false;
		const creator = String(p.creatorUid ?? "").trim();
		if (creator && creator !== "0" && creator !== owner.uid) return false;
		seen.add(p.id);
		return true;
	});
});
const ownedExpanded = ref(false);
const failedOwnedArt = reactive(new Map<string, string>());
const visibleOwnPlaylists = computed(() =>
	ownedExpanded.value ? ownPlaylists.value : ownPlaylists.value.slice(0, ownedColumns.value),
);
watch(() => ncm.profile?.uid, () => {
	ownedExpanded.value = false;
	failedOwnedArt.clear();
});

const allPlaylists = computed(() =>
	[...ncm.createPlaylists, ...ncm.favPlaylists].map((p) => ({
		id: p.id,
		name: p.name,
		cover: p.cover,
		sub: p.trackCount ? `${p.trackCount} 首` : undefined,
	})),
);

const queueSongs = computed<SongView[]>(() =>
	ncm.queue
		.filter((q) => q?.track)
		.map((q) => ({
			id: String(q.track!.id),
			name: String(q.track!.name ?? ""),
			artists: (q.track!.artists ?? []).map((a) => ({ id: a.id, name: a.name })),
			artistLine: (q.track!.artists ?? []).map((a) => a?.name).filter(Boolean).join(" / "),
			albumName: String(q.track!.album?.name ?? ""),
			albumId: q.track!.album?.id,
			cover: String(q.track!.album?.picUrl ?? ""),
			durationMs: Number(q.track!.duration ?? 0),
		})),
);

// 当前 tab 变得不可用（数据源为空）时，自动跳到第一个可用视图，
// 避免用户停在“空壳页”上。
// 当前 tab 不可用时自动跳走。但必须防抖：tabAvail 依赖异步加载的数据，
// 加载中的瞬时状态不该把用户弹走（那正是“点艺人却跳到最近播放”的原因）。
let tabFixTimer = 0;
watch(
	tabAvail,
	(a) => {
		window.clearTimeout(tabFixTimer);
		tabFixTimer = window.setTimeout(() => {
			if (a[tab.value]) return;
			const first = a.findIndex(Boolean);
			if (first >= 0) router.replace({ name: "library", query: { tab: first } });
		}, 400);
	},
	{ immediate: true },
);

watch(
	tab,
	async (t) => {
		if (t >= 1 && t <= 3) await ensurePool();
		if (t === 0 && recent.value === null) {
			loading.value = true;
			const r = await ncmApi.recentSongs(100);
			if (r) {
				recent.value = r;
				recentFromQueue.value = false;
			} else {
				recent.value = queueSongs.value;
				recentFromQueue.value = true;
			}
			loading.value = false;
		}
		if (t === 4 && liked.value.length === 0 && likedId.value) {
			loading.value = true;
			const pl = await ncmApi.playlist(likedId.value);
			liked.value = pl?.songs ?? [];
			loading.value = false;
		}
		// tabs = [最近播放, 艺人, 专辑, 歌曲, 我喜欢的音乐, 全部播放列表]
		// 艺人 是索引 **1**，不是 2。原来写成 t === 2（那是"专辑"），
		// 于是艺人页一次头像请求都不发，30 个艺人全退回首字占位。
		if (t === 1) enrichArtistCovers();
	},
	{ immediate: true },
);

// 艺人头像充实：派生数据只有 id/name（无图），逐个调轻量头像端点，结果全局缓存防重复请求
function enrichArtistCovers() {
	let delay = 0;
	for (const a of artistItems.value) {
		if (artistCoverCache.has(a.id)) {
			artistCoverMap[a.id] = artistCoverCache.get(a.id)!;
			continue;
		}
		const timer = window.setTimeout(async () => {
			// 只请求头像本身（轻量 + 自带重试）。之前借完整 artist()，
			// 它还会拉专辑列表，第二个请求一失败连头像一起没 —— 头像就空着。
			const url = await ncmApi.artistAvatar(a.id).catch(() => "");
			if (url) {
				artistCoverCache.set(a.id, url);
				artistCoverMap[a.id] = url;
			}
		}, delay);
		delay += 120; // 错峰，避免 30 个并发请求挤爆渲染进程
		void timer;
	}
}

// 统计：共 N 首 · 总时长（Apple Music 资料库各分类页在标题下显示数量/时长）
function fmtTotal(list: SongView[]): string {
	const total = list.reduce((a, s) => a + Number(s.durationMs ?? 0), 0);
	const min = Math.round(total / 60000);
	const h = Math.floor(min / 60);
	const m = min % 60;
	return h > 0 ? `${h} 小时 ${m} 分钟` : `${m} 分钟`;
}

function playFirst(list: SongView[]) {
	if (!list.length) return;
	ncmControls.playSong(list[0], { list });
}
</script>

<template>
	<div ref="libraryRoot" class="am-view am-library" :data-library-width="libraryWidth">
		<header class="am-library-header">
			<h1 class="am-library-title">{{ favoriteView ? "我喜欢的音乐" : "资料库" }}</h1>
		</header>
		<nav class="am-library-categories" aria-label="资料库">
			<button
				v-for="t in visibleTabs"
				:key="t.i"
				type="button"
				class="am-library-category"
				data-ams-library-category
				:aria-current="tab === t.i ? 'page' : undefined"
				@click="changeCategory(t.i, $event)"
			>
				<span>{{ t.label }}</span>
			</button>
		</nav>
		<section v-if="tab === 0 && ownPlaylists.length" class="am-library-owned" aria-labelledby="ams-library-owned-title">
			<header class="am-owned-heading">
				<h2 id="ams-library-owned-title">我创建的歌单</h2>
				<button
					v-if="ownPlaylists.length > ownedColumns"
					type="button"
					class="am-owned-toggle"
					data-ams-library-owned
					:aria-expanded="ownedExpanded"
					aria-controls="ams-library-owned-list"
					@click="ownedExpanded = !ownedExpanded"
				>
					{{ ownedExpanded ? "收起" : "展开全部" }}
				</button>
			</header>
			<ul id="ams-library-owned-list" class="am-owned-list" :style="{ '--am-owned-columns': ownedColumns }">
				<li v-for="playlist in visibleOwnPlaylists" :key="playlist.id">
					<button
						type="button"
						class="am-owned-open"
						data-ams-library-owned
						:title="playlist.name || '未命名歌单'"
						:aria-label="'打开歌单：' + (playlist.name || '未命名歌单')"
						@click="router.push({ name: 'playlist', params: { id: playlist.id } })"
					>
						<span class="am-owned-art" aria-hidden="true">
							<Icon name="playlist" :size="16" />
							<img
								v-if="playlist.cover && failedOwnedArt.get(playlist.id) !== playlist.cover"
								:src="ncmApi.cover(playlist.cover, 80)"
								alt=""
								loading="lazy"
								decoding="async"
								@error="failedOwnedArt.set(playlist.id, playlist.cover)"
							/>
						</span>
						<span class="am-owned-text">
							<span class="am-owned-name">{{ playlist.name || "未命名歌单" }}</span>
							<span v-if="playlist.trackCount > 0" class="am-owned-count">{{ playlist.trackCount }} 首</span>
						</span>
					</button>
				</li>
			</ul>
		</section>

		<template v-if="tab === 1">
			<CoverRow v-if="artistItems.length" :title="'资料库中的艺人（' + artistItems.length + '）'" :items="artistItems" route-base="artist" />
			<div v-else class="am-loading">暂无艺人数据（来自每日推荐与当前队列）</div>
		</template>

		<template v-else-if="tab === 2">
			<CoverRow v-if="albumItems.length" :title="'资料库中的专辑（' + albumItems.length + '）'" :items="albumItems" route-base="album" />
			<div v-else class="am-loading">暂无专辑数据（来自每日推荐与当前队列）</div>
		</template>

		<template v-else-if="tab === 3">
			<template v-if="songItems.length">
				<div class="am-library-actions">
					<PlayAllButton :on-play="() => playFirst(songItems)" :on-shuffle="() => { ncmControls.setPlayingMode('playRandom'); playFirst(songItems); }" />
					<p class="am-lib-meta">共 {{ songItems.length }} 首 · {{ fmtTotal(songItems) }}</p>
				</div>
				<TrackList :songs="songItems" />
			</template>
			<div v-else class="am-loading">暂无歌曲数据（来自每日推荐与当前队列）</div>
		</template>

		<template v-else-if="tab === 0">
			<h2 v-if="ownPlaylists.length" class="am-library-recent-title">最近播放</h2>
			<template v-if="recent && recent.length">
				<div class="am-library-actions">
					<PlayAllButton :on-play="() => playFirst(recent || [])" :on-shuffle="() => { ncmControls.setPlayingMode('playRandom'); playFirst(recent || []); }" />
				</div>
				<TrackList :songs="recent" />
			</template>
			<div v-else-if="loading"><Skeleton kind="list" :rows="6" /></div>
			<div v-else class="am-loading">暂无播放记录</div>
			<div v-if="recentFromQueue && recent?.length" class="am-fallback-note">当前显示播放队列</div>
		</template>

		<template v-else-if="tab === 4">
			<div v-if="loading"><Skeleton kind="list" :rows="8" /></div>
			<template v-else-if="liked.length">
				<div class="am-library-actions am-library-favorite-actions">
					<PlayAllButton :on-play="() => playFirst(liked)" :on-shuffle="() => { ncmControls.setPlayingMode('playRandom'); playFirst(liked); }" />
					<p class="am-lib-meta">{{ favoriteSummary }}</p>
				</div>
				<TrackList :songs="liked" presentation="favorites" />
			</template>
			<div v-else class="am-loading">未能加载「我喜欢的音乐」</div>
		</template>

		<template v-else-if="tab === 5">
			<CoverRow v-if="allPlaylists.length" title="创建与收藏" :items="allPlaylists" route-base="playlist" />
			<div v-else class="am-loading">歌单数据尚未就绪，稍后自动刷新</div>
		</template>

		<div v-else class="am-loading">该视图在网易云音乐中无对应数据源</div>
	</div>
</template>

<style lang="scss" scoped>
.am-library {
	min-inline-size: 0;
}
.am-library-header {
	margin-block-end: 14px;
}
.am-library-title {
	margin: 0;
	color: var(--am-label);
	font-size: clamp(30px, 3.25vw, 37px);
	font-weight: 700;
	line-height: 1.22; // The Shell/host base may otherwise supply 16px for a 34px title.
	letter-spacing: normal;
	overflow-wrap: anywhere;
}
// Neutral current section marker stays distinct from the app's playback accent.
.am-library-categories {
	--am-library-category-indicator: #767676;
	display: flex;
	flex-wrap: wrap;
	align-items: stretch;
	column-gap: clamp(7px, calc(2.6vw - 6px), 20px);
	row-gap: 3px;
	padding-block-end: 3px;
	margin: 0 0 17px;
	border-block-end: 1px solid var(--am-glass-line);
}
:global(#amshell-root[data-theme="dark"] .am-library-categories) {
	--am-library-category-indicator: #a3a3a3;
}
// These switch an internal memory route. Keep native buttons (Space/Enter and
// focus), not anchors that could open an unsupported CEF URL in another window.
.am-library-categories .am-library-category {
	display: inline-flex;
	justify-content: center;
	align-items: center;
	flex: 0 0 auto;
	min-inline-size: min(38px, 100%);
	max-inline-size: 100%;
	min-block-size: 38px;
	padding: 6px 4px 9px;
	border-radius: 4px;
	color: var(--am-label);
	background: transparent;
	font-size: 14px;
	font-weight: 600;
	line-height: 1.45;
	letter-spacing: normal;
	text-align: center;
	white-space: normal;
	overflow-wrap: anywhere;
	&:first-child { padding-inline-start: 0; }
	span {
		position: relative;
		display: inline-block;
		min-inline-size: 0;
		opacity: .78;
		transition: opacity 150ms var(--am-ease-hover);
		&::after {
			content: "";
			position: absolute;
			inset-inline: 0;
			inset-block-end: -5px;
			block-size: 2px;
			border-radius: 2px;
			background: var(--am-library-category-indicator);
			opacity: 0;
			transform: scaleX(.6);
			transition: opacity 145ms var(--am-ease-hover), transform 165ms var(--am-ease-hover);
		}
	}
	&:hover span, &:focus-visible span, &[aria-current="page"] span { opacity: 1; }
	&[aria-current="page"] span::after { opacity: 1; transform: scaleX(1); }
	&:active span { opacity: .7; }
}
// The host gives #amshell-root :focus-visible an accent; opt in to the
// neutral high-contrast outline for Library navigation, not the whole Shell.
:global(#amshell-root .am-library-categories .am-library-category:focus-visible) {
	outline: 2px solid var(--am-label);
	outline-offset: 1px;
}
@media (forced-colors: active) {
	.am-library-categories .am-library-category[aria-current="page"] span::after {
		background: CanvasText;
		forced-color-adjust: none;
	}
}
.am-library-owned {
	padding-block-end: 14px;
	margin-block-end: 16px;
	border-block-end: 1px solid var(--am-glass-line);
}
.am-owned-heading {
	display: flex;
	align-items: center;
	justify-content: space-between;
	flex-wrap: wrap;
	gap: 2px 9px;
	margin-block-end: 7px;
}
.am-owned-heading h2, .am-library-recent-title {
	margin: 0;
	color: var(--am-label);
	font-size: 17px;
	font-weight: 650;
	line-height: 1.35;
}
.am-library-recent-title { margin-block-end: 9px; }
.am-library-owned .am-owned-toggle {
	min-block-size: 30px;
	padding: 4px 7px;
	border-radius: 5px;
	color: var(--am-label);
	font-size: 12px;
	line-height: 1.4;
	&:hover { background: var(--am-hover); }
}
.am-owned-list {
	display: grid;
	grid-template-columns: repeat(var(--am-owned-columns, 1), minmax(0, 1fr));
	gap: 6px 12px;
	list-style: none;
	padding: 0;
	margin: 0;
}
.am-library-owned .am-owned-open {
	display: grid;
	grid-template-columns: 36px minmax(0, 1fr);
	align-items: center;
	gap: 8px;
	width: 100%;
	min-block-size: 46px;
	padding: 5px 6px 5px 1px;
	border-radius: 7px;
	color: var(--am-label);
	text-align: start;
	&:hover { background: var(--am-hover); }
}
:global(#amshell-root .am-library-owned button:focus-visible) {
	outline: 2px solid var(--am-label);
	outline-offset: 1px;
}
.am-owned-art {
	position: relative;
	display: grid;
	width: 36px;
	height: 36px;
	place-items: center;
	overflow: hidden;
	border-radius: 6px;
	color: var(--am-label-2);
	background: var(--am-selected-pill);
	img {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		object-fit: cover;
	}
}
.am-owned-text { min-inline-size: 0; }
.am-owned-name {
	display: -webkit-box;
	-webkit-box-orient: vertical;
	-webkit-line-clamp: 2;
	overflow: hidden;
	overflow-wrap: anywhere;
	font-size: 13px;
	font-weight: 600;
	line-height: 1.32;
}
.am-owned-count {
	display: block;
	margin-block-start: 2px;
	color: var(--am-label-2);
	font-size: 11px;
	line-height: 1.35;
	font-variant-numeric: tabular-nums;
}
.am-library-actions {
	display: flex;
	align-items: center;
	flex-wrap: wrap;
	gap: 7px 13px;
	margin-block-end: 12px;
	:deep(.am-playall) {
		flex-wrap: wrap;
		max-inline-size: 100%;
		gap: 8px;
		margin: 0;
	}
	:deep(.pill) { white-space: nowrap; }
}
.am-lib-meta {
	margin: 0;
	color: var(--am-label-2);
	font-size: 12px;
	line-height: 1.45;
	font-variant-numeric: tabular-nums;
}
// The old fixed 220px album column could leave the title zero-width at 482px.
// Preserve the wider layout; only Library rows and their own headers adapt.
.am-library {
	:deep(.ams-tracks .h-title) { white-space: nowrap; }
	:deep(.ams-tracks .h-album),
	:deep(.ams-tracks .ams-track .album) {
		flex: 0 0 clamp(96px, calc(50% - 130px), 220px);
		min-inline-size: 0;
	}
	&[data-library-width="compact"], &[data-library-width="tiny"] {
		:deep(.ams-tracks .ams-tracks-head), :deep(.ams-tracks .ams-track) {
			gap: 8px;
			padding-inline: 8px;
		}
		:deep(.ams-tracks .h-album), :deep(.ams-tracks .ams-track .album) { display: none; }
	}
	&[data-library-width="tiny"] {
		// The row menu still exposes the same Favorite, Download and Album actions.
		:deep(.ams-tracks .h-fav), :deep(.ams-tracks .ams-track .fav),
		:deep(.ams-tracks .h-idx), :deep(.ams-tracks .ams-track .idx),
		:deep(.ams-tracks .h-dur), :deep(.ams-tracks .ams-track .dur),
		:deep(.ams-tracks .h-dl), :deep(.ams-tracks .ams-track .dl) { display: none; }
	}
}
.am-fallback-note {
	font-size: 11px;
	color: var(--am-label-3);
	margin-top: 6px;
}

/* Favorite Songs page only. At rest the column labels borrow the content
   underneath; when pinned, the same frosted layer quiets the scrolling rows. */
.am-library :deep(.ams-tracks-favorites .ams-tracks-head) {
	border-radius: 0;
	border-bottom-color: var(--am-glass-line);
	background: var(--favorite-head-solid, var(--am-bg-content));
	color: var(--favorite-head-ink, rgba(34, 35, 41, .77));
}

@supports (backdrop-filter: blur(18px)) or (-webkit-backdrop-filter: blur(18px)) {
	#amshell-root:not([data-transparency="reduced"]):not([data-content-tint="off"]):not([data-perf="low"]) .am-library :deep(.ams-tracks-favorites .ams-tracks-head) {
		background: rgba(var(--am-rail-r, 244), var(--am-rail-g, 246), var(--am-rail-b, 249), var(--favorite-head-wash, .10));
		-webkit-backdrop-filter: blur(18px);
		backdrop-filter: blur(18px);
	}
}

#amshell-root[data-theme="dark"] .am-library {
	--favorite-head-solid: #2c2c30; // Same flat fallback as the lifted content sheet.
	--favorite-head-ink: rgba(245, 245, 248, .74);
	--favorite-head-wash: .24;
}

@media (prefers-reduced-transparency: reduce) {
	#amshell-root .am-library :deep(.ams-tracks-favorites .ams-tracks-head) {
		background: var(--favorite-head-solid, var(--am-bg-content)) !important;
		-webkit-backdrop-filter: none !important;
		backdrop-filter: none !important;
	}
}

@media (forced-colors: active) {
	#amshell-root .am-library :deep(.ams-tracks-favorites .ams-tracks-head) {
		background: Canvas !important;
		color: CanvasText !important;
		border-bottom-color: ButtonBorder !important;
		-webkit-backdrop-filter: none !important;
		backdrop-filter: none !important;
	}
}

.am-library-favorite-actions {
	--favorite-action-main: rgba(53, 54, 64, .12);
	--favorite-action-secondary: rgba(53, 54, 64, .064);
	--favorite-action-main-hover: rgba(53, 54, 64, .17);
	--favorite-action-secondary-hover: rgba(53, 54, 64, .105);
	--favorite-action-rim: rgba(38, 39, 47, .10);

	:deep(.am-playall .pill:is(.play, .shuffle)) {
		color: var(--am-label);
		filter: none;
		box-shadow: inset 0 0 0 1px var(--favorite-action-rim);
	}
	:deep(.am-playall .pill.play) {
		background: var(--favorite-action-main);
		&:hover { background: var(--favorite-action-main-hover); }
	}
	:deep(.am-playall .pill.shuffle) {
		background: var(--favorite-action-secondary);
		&:hover { background: var(--favorite-action-secondary-hover); }
	}
}
#amshell-root[data-theme="dark"] .am-library-favorite-actions {
	--favorite-action-main: rgba(244, 244, 249, .18);
	--favorite-action-secondary: rgba(244, 244, 249, .107);
	--favorite-action-main-hover: rgba(244, 244, 249, .237);
	--favorite-action-secondary-hover: rgba(244, 244, 249, .15);
	--favorite-action-rim: rgba(246, 246, 251, .12);
}

@media (forced-colors: active) {
	.am-library-favorite-actions :deep(.am-playall .pill:is(.play, .shuffle)) {
		color: ButtonText;
		box-shadow: none;
		outline: 1px solid ButtonBorder;
		outline-offset: -1px;
		&:focus-visible { outline: 2px solid Highlight; outline-offset: 2px; }
	}
}
</style>
