<script setup lang="ts">
// 正式提交后的搜索页；输入联想仍由 Sidebar 独立处理。
import { computed, onActivated, onMounted, ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import TrackList from "../components/TrackList.vue";
import CoverRow from "../components/CoverRow.vue";
import Skeleton from "../components/Skeleton.vue";
import Icon from "../components/Icon.vue";
import { ncmApi, type SongView } from "../../ncm/api";

const route = useRoute();
const router = useRouter();

const RECENT_KEY = "ams-recent-searches";
// App 按 fullPath 缓存结果页。只消费本实例创建时的词；Vue Router 已解码。
// 订阅全局 params 会让隐藏页也为新词搜索，并丢掉回退时应保留的结果。
const kw = String(route.params.kw ?? "").trim();
const scope = ref<"all" | "song" | "artist" | "album" | "playlist">("all");
const songs = ref<SongView[]>([]);
const playlists = ref<any[]>([]);
const albums = ref<any[]>([]);
const artists = ref<any[]>([]);
const loading = ref(false);
const error = ref("");
let generation = 0;

// —— 最近搜索（localStorage，最多 8 条） ——
const recent = ref<string[]>(loadRecent());
function loadRecent(): string[] {
	try {
		const raw = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]") as unknown;
		if (!Array.isArray(raw)) return [];
		const list = raw.map((x) => String(x)).filter(Boolean);
		// 清掉旧版“每个字母记一条”的前缀垃圾：只保留更长的完整查询。
		const cleaned = list.filter(
			(x, i) => !list.some((y, j) => j !== i && y.length > x.length && y.startsWith(x)),
		);
		return [...new Set(cleaned)].slice(0, 8);
	} catch {
		return [];
	}
}
function rememberSearch(k: string) {
	const list = [k, ...loadRecent().filter((x) => x !== k)].slice(0, 8);
	recent.value = list;
	try { localStorage.setItem(RECENT_KEY, JSON.stringify(list)); } catch { /* 历史不可写时仍可搜索 */ }
}
function clearRecent() {
	recent.value = [];
	try { localStorage.removeItem(RECENT_KEY); } catch { /* 存储不可用 */ }
}

function pickRecent(word: string) {
	void router.push(`/search/${encodeURIComponent(word)}`);
}
let entry = router.options.history.state;
onMounted(() => {
	if (!kw) return;
	rememberSearch(kw);
	void runSearch();
});
onActivated(() => {
	// 从结果页返回缓存的最近搜索页时，取回最新已提交的词。
	if (!kw) {
		recent.value = loadRecent();
		return;
	}
	// memory history：回退到原项保留结果，主动重搜同一词则是新项。
	const next = router.options.history.state;
	if (next === entry) return;
	entry = next;
	scope.value = "all";
	rememberSearch(kw);
	void runSearch();
});

const SCOPES = [
	{ v: "all", label: "全部" },
	{ v: "song", label: "歌曲" },
	{ v: "artist", label: "艺人" },
	{ v: "album", label: "专辑" },
	{ v: "playlist", label: "歌单" },
] as const;

const TYPE = { song: 1, artist: 100, album: 10, playlist: 1000 } as const;
function chooseScope(next: typeof scope.value) {
	if (scope.value === next && loading.value) return;
	scope.value = next;
	void runSearch();
}

async function runSearch() {
	if (!kw) return;
	const request = ++generation;
	const selected = scope.value;
	loading.value = true;
	error.value = "";
	songs.value = [];
	artists.value = [];
	albums.value = [];
	playlists.value = [];
	// 沿用 searchAll 的四种类型和数量；单独保留失败信号，部分失败时仍展示其它结果。
	const categories = selected === "all" ? Object.keys(TYPE) as (keyof typeof TYPE)[] : [selected];
	const limit = selected === "all" ? 20 : 50;
	const results = await Promise.all(categories.map(async (category) => {
		try {
			return await ncmApi.search(kw, TYPE[category], limit);
		} catch {
			return null;
		}
	}));
	if (request !== generation) return;
	let missing = 0;
	results.forEach((result, i) => {
		if (!result) { missing++; return; }
		switch (categories[i]) {
			case "song": songs.value = result.songs ?? []; break;
			case "artist": artists.value = result.artists ?? []; break;
			case "album": albums.value = result.albums ?? []; break;
			case "playlist":
				playlists.value = (Array.isArray(result.playlists) ? result.playlists : []).filter(Boolean).map((p: any) => ({
					id: String(p.id ?? ""),
					name: String(p.name ?? ""),
					cover: p.coverImgUrl ?? p.picUrl ?? "",
					sub: String(p.creator?.nickname ?? ""),
				}));
				break;
		}
	});
	if (missing) error.value = missing === categories.length ? "搜索未完成" : "部分分类未能加载";
	loading.value = false;
}

const hasResults = computed(
	() => songs.value.length + artists.value.length + albums.value.length + playlists.value.length > 0,
);
const hasInput = Boolean(kw);
</script>

<template>
	<div class="am-view">
		<!-- scope 切换条（仅输入后） -->
		<div v-if="hasInput" class="am-scope">
			<button
				v-for="sc in SCOPES"
				:key="sc.v"
				class="am-scope-item"
				:class="{ on: scope === sc.v }"
				type="button"
				:aria-pressed="scope === sc.v"
				@click="chooseScope(sc.v)"
			>
				{{ sc.label }}
			</button>
		</div>

		<!-- 输入前：最近搜索 + 浏览分类 -->
		<template v-if="!hasInput">
			<section v-if="recent.length" class="am-section">
				<div class="am-row-head">
					<h2 class="am-sec-title">最近搜索</h2>
					<button class="am-text-btn" @click="clearRecent">清除</button>
				</div>
				<button
					v-for="(rItem, i) in recent"
					:key="i"
					class="am-recent-row"
					@click="pickRecent(rItem)"
				>
					<Icon name="recently" :size="14" />
					<span>{{ rItem }}</span>
				</button>
			</section>
			<div v-else class="am-loading">在左上角搜索框输入关键词开始搜索</div>
		</template>

		<!-- 结果（最相关在前、分类呈现） -->
		<template v-else>
			<Skeleton v-if="loading && !hasResults" kind="list" :rows="5" />
			<template v-if="scope === 'all' || scope === 'song'">
				<section v-if="songs.length" class="am-section">
					<div class="am-row-head"><h2 class="am-sec-title">歌曲</h2></div>
					<TrackList :songs="songs" :show-index="false" />
				</section>
			</template>
			<template v-if="scope === 'all' || scope === 'artist'">
				<CoverRow v-if="artists.length" title="艺人" :items="artists" route-base="artist" />
			</template>
			<template v-if="scope === 'all' || scope === 'album'">
				<CoverRow v-if="albums.length" title="专辑" :items="albums" route-base="album" />
			</template>
			<template v-if="scope === 'all' || scope === 'playlist'">
				<CoverRow v-if="playlists.length" title="歌单" :items="playlists" route-base="playlist" />
			</template>
			<div v-if="!loading && error" class="am-loading" role="status">
				{{ error }}　<button type="button" class="am-text-btn" @click="runSearch">重试</button>
			</div>
			<div v-else-if="!loading && !hasResults" class="am-loading" role="status">
				没有找到与「{{ kw }}」相关的内容
			</div>
		</template>
	</div>
</template>

<style lang="scss" scoped>
.am-searchfield {
	display: flex;
	align-items: center;
	gap: 8px;
	height: 36px;
	max-width: 520px;
	padding: 0 12px;
	border-radius: 9px;
	background: var(--am-selected-pill);
	color: var(--am-label-2);
	margin: 4px 0 12px;
	input {
		flex: 1;
		min-width: 0;
		border: 0;
		background: none;
		outline: none !important;
		box-shadow: none !important;
		font-size: 15px; // subheadline 级输入
		color: var(--am-label);
	}
	// 搜索框获得焦点时不要系统红框/蓝框：Apple 的搜索框只有光标，没有 focus ring
	&:focus-within {
		outline: none !important;
		box-shadow: none !important;
		border-color: transparent;
	}
	input:focus,
	input:focus-visible {
		outline: none !important;
		box-shadow: none !important;
	}
}
.am-search-clear {
	display: flex;
	align-items: center;
	justify-content: center;
	width: 18px;
	height: 18px;
	border-radius: 50%;
	background: var(--am-label-3);
	color: var(--am-bg-content);
	&:hover { background: var(--am-label-2); }
}
.am-suggest {
	display: flex;
	flex-wrap: wrap;
	gap: 6px;
	margin-bottom: 12px;
	button {
		display: flex;
		align-items: center;
		gap: 5px;
		padding: 4px 11px;
		border-radius: var(--am-pill-radius);
		background: var(--am-hover);
		font-size: 12px;
		color: var(--am-label-2);
		&:hover { background: var(--am-selected-pill); color: var(--am-label); }
	}
}
.am-scope {
	display: flex;
	gap: 4px;
	margin-bottom: 16px;
	padding: 2px;
	width: fit-content;
	background: var(--am-selected-pill);
	border-radius: 8px;
	.am-scope-item {
		padding: 4px 14px;
		border-radius: 6px;
		font-size: 13px;
		color: var(--am-label-2);
		&.on {
			background: var(--am-bg-elevated);
			color: var(--am-label);
			font-weight: 600;
			box-shadow: 0 1px 3px rgba(0, 0, 0, 0.12);
		}
	}
}
.am-row-head {
	display: flex;
	align-items: center;
	justify-content: space-between;
}
.am-sec-title {
	font-size: 17px; // headline 级（spec 三）
	font-weight: 600;
	letter-spacing: -0.2px;
	margin: 0 0 10px;
}
.am-text-btn {
	font-size: 13px;
	color: var(--am-accent);
	&:hover { text-decoration: underline; }
}
.am-recent-row {
	display: flex;
	align-items: center;
	gap: 8px;
	width: 100%;
	max-width: 420px;
	height: 32px;
	padding: 0 8px;
	border-radius: 6px;
	color: var(--am-label);
	font-size: 13px;
	text-align: left;
	&:hover { background: var(--am-hover); }
	span {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
}
.am-browse-cards {
	display: grid;
	grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
	gap: 12px;
	max-width: 760px;
}
.am-browse-card {
	position: relative;
	height: 82px;
	padding: 12px 14px;
	border-radius: var(--am-card-radius);
	// 彩色分类卡：由 --hue 生成渐变，贴近 Apple Music 搜索分类网格
	background: linear-gradient(135deg, hsl(var(--hue), 78%, 58%), hsl(var(--hue), 74%, 42%));
	color: #fff;
	text-align: left;
	overflow: hidden;
	box-shadow: var(--am-shadow-card);
	transition: transform 120ms var(--am-ease-hover), filter 150ms var(--am-ease-hover);
	&:hover { filter: brightness(1.05); }
	&:active { transform: scale(0.97); }
	.t {
		display: block;
		font-size: 15px;
		font-weight: 700;
		color: #fff;
	}
}
</style>
