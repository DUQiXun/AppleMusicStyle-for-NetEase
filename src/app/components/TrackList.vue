<script setup lang="ts">
// 歌曲列表（行交互范式移植自 yesplay-ref/src/components/TrackListItem.vue：
// 序号/标题两行/艺人可点/时长右对齐；单击行播放）
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { useRouter } from "vue-router";
import Icon from "./Icon.vue";
import { playback, useNCMStore } from "../../ncm/store";
import { ncmApi, type SongView } from "../../ncm/api";
import { ncmControls } from "../../ncm/controls";
import { openAMLlyricPage } from "../ui";

const props = withDefaults(
	defineProps<{ songs: SongView[]; showIndex?: boolean; limit?: number; showHeader?: boolean; presentation?: "favorites" }>(),
	{ limit: 50, showHeader: true }, // 大列表分页渲染（喜欢 1000 首 / FM 队列兜底会卡——五批排障项）
);
const router = useRouter();
const ncm = useNCMStore();
// 分批加载，不做「一次性全量渲染」。
//
// 原来点「显示全部 N 首」会把 591 首歌的整行 DOM 一次建出来（每行 8 个节点
// ≈ 4,700 个），而 <keep-alive :max="4"> 会把这个页面的 DOM 缓存在内存里，
// 切走后 isConnected=false 但仍被引用 —— 实测游离节点：dur 591 / album 591 /
// more 591 / fav 428，全部来自这里。堆因此膨胀到 1.2 GB，GC 占到主线程 20%，
// 表现就是整机卡。
// Apple Music 的做法是列表按需增长（滚动到哪加载到哪），不是一次铺满。
const extra = ref(0);

// 列表排序（HIG Lists and tables / Apple Music「排序」：点列标题切换排序字段与升/降序）
// 三态：默认原序 → 点一次升序 → 再点降序 → 再点回默认。仅对「标题/专辑/时长」列开放。
type SortKey = "default" | "title" | "album" | "duration";
const sortKey = ref<SortKey>("default");
const sortDir = ref<1 | -1>(1);
function toggleSort(k: Exclude<SortKey, "default">) {
	if (sortKey.value !== k) {
		sortKey.value = k;
		sortDir.value = 1;
	} else if (sortDir.value === 1) {
		sortDir.value = -1;
	} else {
		sortKey.value = "default";
		sortDir.value = 1;
	}
}
const sortedSongs = computed(() => {
	if (sortKey.value === "default") return props.songs;
	const arr = [...props.songs];
	const k = sortKey.value;
	arr.sort((a: SongView, b: SongView) => {
		let r = 0;
		if (k === "title") r = a.name.localeCompare(b.name, "zh");
		else if (k === "album") r = (a.albumName || "").localeCompare(b.albumName || "", "zh");
		else r = Number(a.durationMs ?? 0) - Number(b.durationMs ?? 0);
		return r * sortDir.value;
	});
	return arr;
});
const visibleSongs = computed(() =>
	sortedSongs.value.slice(0, props.limit + extra.value),
);
const hasMore = computed(() => visibleSongs.value.length < props.songs.length);
function loadMore() {
	// 每次多加载一屏的量，避免连续点击时重复重建大列表
	extra.value += props.limit;
}

const currentId = computed(() => String(ncm.track?.id ?? ""));

function fmtDur(ms: number): string {
	if (!ms) return "--:--";
	const s = Math.floor(ms / 1000);
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** 把 SongView 包装成客户端 playOneTrackInPlayingList 需要的队列条目
 * （条目形状证据：amll-bncm/.../ncm-play-queue.ts 头注释 + webdata/file/playingList） */
function toQueueItem(song: SongView) {
	return {
		id: song.id,
		resourceId: song.id,
		track: {
			id: song.id,
			name: song.name,
			duration: song.durationMs,
			artists: song.artists.map((a) => ({ id: a.id, name: a.name })),
			album: { id: song.albumId, name: song.albumName, picUrl: song.cover },
		},
	};
}

function play(song: SongView) {
	// 用户要求：点歌曲卡片直接进歌词页（Apple Music 里点歌就是进正在播放）
	openAMLlyricPage();
	// 带上整张列表：原生播放列表要一起装载，否则队列游标为 -1，
	// "上一首/下一首"没有下家，点了没反应。
	ncmControls.playSong(song, { list: props.songs });
}

// 星标列 = 用户收藏状态（store["async:hostResource"].likeTracksMap 实证映射 ncm.liked）。
// 没收藏就没有星星；点击切换收藏（setLikeTrack action，payload 形状从 bundle 实证）。
function isLiked(song: SongView): boolean {
	return !!(ncm.liked as Record<string, unknown> | undefined)?.[String(song.id)];
}
function toggleLike(song: SongView) {
	// setLikeTrack 支持任意歌曲，不依赖当前播放曲；列表星标会随 likeTracksMap 更新。
	// 旧实现只对当前曲调用 likeCurrentTrack()，非当前曲既不收藏也不取消，导致
	// “没在播放的歌无法取消收藏”。
	ncmControls.likeTrack(song, !isLiked(song));
}
// ---- 行尾「···」上下文菜单 ----
// 原来这个按钮是 @click.stop 后面什么都不做，完全的死按钮。
// Apple Music 里每行歌曲都有一个“···”上下文菜单（播放 / 喜欢 / 查看专辑 /
// 查看歌手 / 复制信息），菜单从按钮位置弹出、点外面或 Esc 关闭。
const menuSong = ref<SongView | null>(null);
const menuPos = ref({ x: 0, y: 0 });
const menuEl = ref<HTMLElement | null>(null);
const showPlaylistPicker = ref(false);
const playlistBusy = ref(false);
const menuLiked = computed(() =>
	menuSong.value ? isLiked(menuSong.value) : false,
);
function toggleMenu(song: SongView, ev: MouseEvent) {
	if (menuSong.value?.id === song.id) {
		closeMenu();
		return;
	}
	const btn = ev.currentTarget as HTMLElement | null;
	const r = btn?.getBoundingClientRect();
	menuSong.value = song;
	showPlaylistPicker.value = false;
	if (r) {
		// 菜单宽 220：贴右边时向左翻，贴底时向上翻
		const x = Math.min(r.right - 220, window.innerWidth - 228);
		menuPos.value = {
			x: Math.max(8, x),
			y: Math.min(r.bottom + 6, window.innerHeight - 360),
		};
	}
}
function closeMenu() {
	menuSong.value = null;
	showPlaylistPicker.value = false;
}
function openPlaylistPicker() {
	showPlaylistPicker.value = true;
}
async function menuAddToPlaylist(playlistId: string | number) {
	const s = menuSong.value;
	if (!s || playlistBusy.value) return;
	playlistBusy.value = true;
	const ok = await ncmApi.addToPlaylist(playlistId, [s.id]);
	playlistBusy.value = false;
	if (ok) closeMenu();
}
async function menuNewPlaylist() {
	const s = menuSong.value;
	if (!s || playlistBusy.value) return;
	const name = window.prompt("新建歌单名称");
	if (!name?.trim()) return;
	playlistBusy.value = true;
	const pl = await ncmApi.createPlaylist(name.trim());
	if (pl) await ncmApi.addToPlaylist(pl.id, [s.id]);
	playlistBusy.value = false;
	if (pl) closeMenu();
}
function menuPlay() {
	const s = menuSong.value;
	closeMenu();
	if (s) play(s);
}
function menuPlayNext() {
	const s = menuSong.value;
	closeMenu();
	if (s) ncmControls.playNext(s);
}
function menuLike() {
	const s = menuSong.value;
	closeMenu();
	if (s) toggleLike(s);
}
function menuAlbum() {
	const s = menuSong.value;
	closeMenu();
	if (s?.albumId) router.push(`/album/${s.albumId}`);
}
function menuArtist() {
	const s = menuSong.value;
	closeMenu();
	const a = s?.artists?.[0];
	if (a?.id) router.push(`/artist/${a.id}`);
}
async function menuCopy() {
	const s = menuSong.value;
	closeMenu();
	if (!s) return;
	try {
		await navigator.clipboard.writeText(
			`${s.name} - ${s.artists.map((a) => a.name).join(" / ")}`,
		);
	} catch {
		/* 剪贴板不可用时忽略 */
	}
}

function onDocPointerDown(ev: MouseEvent) {
	if (!menuSong.value) return;
	const t = ev.target as HTMLElement | null;
	if (t?.closest?.(".am-ctx") || t?.closest?.(".more")) return;
	closeMenu();
}
function onDocKeyDown(ev: KeyboardEvent) {
	if (ev.key !== "Escape" || !menuSong.value) return;
	ev.preventDefault();
	ev.stopPropagation();
	closeMenu();
}
onMounted(() => {
	window.addEventListener("mousedown", onDocPointerDown, true);
	window.addEventListener("keydown", onDocKeyDown, true);
});
onBeforeUnmount(() => {
	window.removeEventListener("mousedown", onDocPointerDown, true);
	window.removeEventListener("keydown", onDocKeyDown, true);
});

</script>

<template>
	<div class="ams-tracks" :class="{ 'ams-tracks-favorites': presentation === 'favorites' }">
		<!-- 列标题行（HIG Lists and tables：多列表用描述性列标题）。与行同宽同 gap 对齐 -->
		<div v-if="showHeader !== false && visibleSongs.length" class="ams-tracks-head">
			<span class="h-fav"></span>
			<span v-if="showIndex !== false" class="h-idx">#</span>
			<span class="h-art"></span>
			<button type="button" class="h-title h-sort" @click="toggleSort('title')">标题<i v-if="sortKey === 'title'" class="sort-ar">{{ sortDir === 1 ? '▲' : '▼' }}</i></button>
			<button type="button" class="h-album h-sort" @click="toggleSort('album')">专辑<i v-if="sortKey === 'album'" class="sort-ar">{{ sortDir === 1 ? '▲' : '▼' }}</i></button>
			<button type="button" class="h-dur h-sort" @click="toggleSort('duration')">时长<i v-if="sortKey === 'duration'" class="sort-ar">{{ sortDir === 1 ? '▲' : '▼' }}</i></button>
			<span class="h-more"></span>
		</div>
		<div
			v-for="(song, i) in visibleSongs"
			:key="song.id"
			class="ams-track"
			:class="{ current: String(song.id) === currentId, playing: String(song.id) === currentId && !playback.paused }"
			:title="`${song.name} — ${song.artistLine}`"
			@click.exact="$event.detail <= 1 && play(song)"
		>
			<button type="button" class="fav" :class="{ liked: isLiked(song) }" :aria-pressed="isLiked(song)" :title="isLiked(song) ? '取消收藏' : '收藏'" @click.stop="$event.detail <= 1 && toggleLike(song)">
				<Icon name="star" :size="13" />
			</button>
			<span v-if="showIndex !== false" class="idx">
				<span v-if="String(song.id) === currentId" class="eq" role="img" :aria-label="playback.paused ? '当前歌曲，已暂停' : '正在播放'"><i></i><i></i><i></i></span>
				<template v-else>
					<span class="num">{{ i + 1 }}</span>
					<Icon class="idx-play" name="play" :size="11" />
				</template>
			</span>
			<img class="art" :src="ncmApi.cover(song.cover, 60)" alt="" loading="lazy" decoding="async" draggable="false" />
			<div class="meta">
				<div class="t" :class="{ accent: String(song.id) === currentId }">{{ song.name }}</div>
				<div class="s">
					<a v-for="(a, j) in song.artists" :key="j" class="artist-link" @click.stop="a.id && router.push(`/artist/${a.id}`)">{{ a.name }}</a>
				</div>
			</div>
			<span class="album" @click.stop="song.albumId && router.push(`/album/${song.albumId}`)">{{ song.albumName }}</span>
			<span class="dur">{{ fmtDur(song.durationMs) }}</span>
			<button class="more" :title="menuSong?.id === song.id ? '关闭更多操作' : '更多操作'" :aria-expanded="menuSong?.id === song.id" @click.stop="$event.detail <= 1 && toggleMenu(song, $event)"><Icon name="more" :size="15" /></button>
		</div>
		<div v-if="songs.length === 0" class="ams-tracks-empty">没有歌曲</div>
		<button
			v-else-if="hasMore"
			class="ams-tracks-more"
			@click="loadMore"
		>
			再显示 {{ Math.min(limit, songs.length - visibleSongs.length) }} 首（共 {{ songs.length }} 首）
		</button>
	</div>
	<Teleport to="body">
		<div
			v-if="menuSong"
			ref="menuEl"
			class="am-ctx"
			:style="{ left: menuPos.x + 'px', top: menuPos.y + 'px' }"
			@contextmenu.prevent
		>
			<button class="am-ctx-item" @click="menuPlay">播放</button>
			<button class="am-ctx-item" @click="menuPlayNext">下一首播放</button>
			<button class="am-ctx-item" @click="menuLike">
				{{ menuLiked ? "取消喜欢" : "喜欢" }}
			</button>
			<button class="am-ctx-item" @click="openPlaylistPicker">
				添加到歌单 <span class="chev">›</span>
			</button>
			<div v-if="showPlaylistPicker" class="am-ctx-sub">
				<button
					v-for="p in ncm.createPlaylists"
					:key="'pick' + p.id"
					class="am-ctx-item"
					:disabled="playlistBusy"
					@click="menuAddToPlaylist(p.id)"
				>
					{{ p.name }}
				</button>
				<div class="am-ctx-sep"></div>
				<button class="am-ctx-item" :disabled="playlistBusy" @click="menuNewPlaylist">
					新建歌单…
				</button>
			</div>
			<div class="am-ctx-sep"></div>
			<button class="am-ctx-item" @click="menuAlbum">查看专辑</button>
			<button class="am-ctx-item" @click="menuArtist">查看歌手</button>
			<div class="am-ctx-sep"></div>
			<button class="am-ctx-item" @click="menuCopy">复制歌曲信息</button>
		</div>
	</Teleport>
</template>

<style lang="scss" scoped>
.ams-tracks {
	margin: 8px 0;
}
// 列标题行：与 .ams-track 完全同宽（fav16/idx22/art36/meta flex/album220/dur44/more24 + gap12）
.ams-tracks-head {
	display: flex;
	align-items: center;
	gap: 12px;
	padding: 0 10px 6px;
	border-bottom: 1px solid var(--am-sep);
	font-size: 11px;
	font-weight: 600;
	color: var(--am-label-3);
	letter-spacing: 0.02em;
	.h-fav { width: 16px; flex: 0 0 auto; }
	.h-idx { width: 22px; flex: 0 0 auto; text-align: right; }
	.h-art { width: 36px; flex: 0 0 auto; }
	.h-title { flex: 1; min-width: 0; }
	.h-album { width: 220px; flex: 0 0 auto; }
	.h-dur { width: 44px; flex: 0 0 auto; text-align: right; }
	.h-dl { width: 24px; flex: 0 0 auto; }
	.h-more { width: 24px; flex: 0 0 auto; }
	// 可排序列标题（Apple Music：点列标题切换排序字段/升降序）
	.h-sort {
		background: none;
		border: 0;
		padding: 0;
		font: inherit;
		color: inherit;
		cursor: pointer;
		display: inline-flex;
		align-items: center;
		gap: 3px;
		border-radius: 4px;
		transition: color 140ms var(--am-ease-hover), background-color 140ms var(--am-ease-hover);
		&:hover { color: var(--am-label); }
		&:active { color: var(--am-label); background: var(--am-selected-pill); }
		&:focus-visible { outline: 2px solid var(--am-accent); outline-offset: 2px; }
	}
	.h-title.h-sort, .h-album.h-sort { justify-content: flex-start; }
	.h-dur.h-sort { justify-content: flex-end; }
	.sort-ar { font-size: 8px; font-style: normal; opacity: 0.8; }
}
@keyframes ams-eq-track {
	0%, 100% { transform: scaleY(0.4); }
	50% { transform: scaleY(1); }
}
.ams-track {
	display: flex;
	align-items: center;
	gap: 12px;
	padding: 5px 10px;
	// Apple Music 真机：行间分隔线（最后一条不带）
	&:not(:last-of-type) { border-bottom: 1px solid var(--am-sep); }
	transition: background 150ms var(--am-ease-hover);
	cursor: default;
	&:hover { background: var(--am-hover); }
	.fav {
		width: 16px;
		height: 32px;
		border-radius: 5px;
		flex: 0 0 auto;
		display: flex;
		align-items: center;
		justify-content: center;
		color: var(--am-label-3);
		cursor: pointer;
		opacity: 0; // 未收藏默认无星星（用户明确要求）
		transition:
			opacity 120ms var(--am-ease-hover),
			background-color 140ms var(--am-ease-hover),
			color 140ms var(--am-ease-hover),
			transform 100ms var(--am-ease-hover);
		&.liked {
			opacity: 1;
			color: var(--am-accent);
		}
	}
	&:hover .fav:not(.liked) { opacity: 0.45; } // hover 才显示可收藏提示
	.more {
		width: 24px;
		height: 32px;
		flex: 0 0 auto;
		display: flex;
		align-items: center;
		justify-content: center;
		border-radius: 7px;
		color: var(--am-label-2);
		letter-spacing: 1px;
		font-weight: 700;
		opacity: 0;
		transition:
			opacity 120ms var(--am-ease-hover),
			background-color 140ms var(--am-ease-hover),
			color 140ms var(--am-ease-hover),
			transform 100ms var(--am-ease-hover);
		cursor: pointer;
		&:hover { background: var(--am-hover); }
	}
	&:hover .more, .more[aria-expanded="true"] { opacity: 1; }
	.more[aria-expanded="true"] { background: var(--am-selected-pill); }
	.dl {
		width: 24px;
		height: 32px;
		flex: 0 0 auto;
		display: flex;
		align-items: center;
		justify-content: center;
		border-radius: 7px;
		color: var(--am-label-2);
		opacity: 0;
		transition:
			opacity 120ms var(--am-ease-hover),
			background-color 140ms var(--am-ease-hover),
			color 140ms var(--am-ease-hover),
			transform 100ms var(--am-ease-hover);
		cursor: pointer;
		background: none;
		border: 0;
		padding: 0;
		&:hover { background: var(--am-hover); color: var(--am-label); }
		&.done { opacity: 0.55; color: var(--am-label-2); }
		&.downloading { opacity: 1; cursor: default; }
		.dl-pct {
			font-size: 9px;
			font-variant-numeric: tabular-nums;
			color: var(--am-label-2);
		}
	}
	&:hover .dl, .fav:hover { opacity: 1; }
	button:is(.fav, .more, .dl) {
		&:hover { background: var(--am-hover); }
		&:active { background: var(--am-selected-pill); transform: scale(0.9); }
		&:focus-visible {
			outline: 2px solid var(--am-accent);
			outline-offset: -2px;
			opacity: 1;
		}
	}
	&:focus-within {
		.fav:not(.liked), .more, .dl { opacity: 1; }
	}
	.idx {
		position: relative;
		width: 22px;
		height: 16px;
		display: flex;
		align-items: center;
		justify-content: flex-end;
		color: var(--am-label-3);
		font-size: 12px;
		font-variant-numeric: tabular-nums;
		flex: 0 0 auto;
		.idx-play { display: none; color: var(--am-label); }
		// 正在播放：三条跳动柱（Apple Music 播放中指示）
		.eq {
			display: inline-flex;
			align-items: flex-end;
			gap: 2px;
			height: 12px;
			i {
				width: 2px;
				background: var(--am-accent);
				border-radius: 1px;
				transform-origin: center bottom;
				animation: ams-eq-track 0.9s ease-in-out infinite;
				animation-play-state: paused;
				&:nth-child(1) { height: 45%; animation-delay: -0.2s; }
				&:nth-child(2) { height: 100%; animation-delay: -0.5s; }
				&:nth-child(3) { height: 65%; animation-delay: -0.1s; }
			}
		}
	}
	&.playing .eq i { animation-play-state: running; }
	// hover 非当前行：序号 → 播放三角（Apple Music 行为）
	&:hover .idx .num { display: none; }
	&:hover .idx .idx-play { display: inline-flex; }
	.art {
		width: 36px;
		height: 36px;
		border-radius: 4px;
		object-fit: cover;
		background: var(--am-selected-pill);
		flex: 0 0 auto;
	}
	.meta {
		flex: 1;
		min-width: 0;
		.t {
			font-size: 13px;
			font-weight: 500;
			white-space: nowrap;
			overflow: hidden;
			text-overflow: ellipsis;
			&.accent { color: var(--am-accent); }
		}
		.s {
			font-size: 11px;
			color: var(--am-label-2);
			white-space: nowrap;
			overflow: hidden;
			text-overflow: ellipsis;
		}
	}
	.artist-link {
		cursor: pointer;
		&:hover { text-decoration: underline; }
		& + .artist-link::before { content: " / "; color: var(--am-label-3); }
	}
	.album {
		width: 220px;
		font-size: 12px;
		color: var(--am-label-2);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
		cursor: pointer;
		&:hover { text-decoration: underline; }
	}
	.dur {
		width: 44px;
		text-align: right;
		font-size: 12px;
		color: var(--am-label-3);
		font-variant-numeric: tabular-nums;
	}
}

.ams-tracks-favorites {
	--favorite-album-width: clamp(104px, 33%, 480px);
	--favorite-header: #eeedef;
	--favorite-current: rgba(145, 61, 79, 0.085);
	margin: 0;

	.ams-tracks-head {
		position: sticky;
		top: 0;
		z-index: 2;
		min-height: 33px;
		padding-block: 0;
		border-radius: 8px 8px 0 0;
		background: var(--favorite-header);
		color: var(--am-label-2);
		letter-spacing: 0.035em;
		.h-sort { min-height: 26px; }
	}

	.ams-tracks-head,
	.ams-track {
		gap: clamp(7px, 0.9vw, 14px);
		padding-inline: 9px;
	}
	.h-fav, .ams-track .fav { width: 24px; }
	.h-idx, .ams-track .idx { width: 22px; }
	.h-album, .ams-track .album { flex: 0 0 var(--favorite-album-width); min-width: 0; }
	.h-dur, .ams-track .dur { flex: 0 0 44px; }

	.ams-track {
		min-height: 53px;
		padding-block: 6px;
		&:not(:last-of-type) { border-bottom: 0; }
		& + .ams-track { box-shadow: inset 0 1px var(--am-glass-line); }
		&:hover, &:focus-within, &.current { border-radius: 7px; box-shadow: none; }
		&:focus-within { background-color: var(--am-hover); }
		&.current {
			background-color: var(--favorite-current);
			.t { color: var(--am-label); font-weight: 680; }
		}
		.fav.liked { color: var(--am-label-2); }
		.fav:hover, &.current .fav.liked { color: var(--am-accent); }
		.t { font-size: 14px; line-height: 19px; font-weight: 600; }
		.s { font-size: 12px; line-height: 16px; }
		.dur, .idx { color: var(--am-label-2); }
	}
}

#amshell-root[data-theme="dark"] .ams-tracks-favorites {
	--favorite-header: #272628;
	--favorite-current: rgba(255, 224, 230, 0.09);
}

#amshell-root[data-perf="low"] .ams-track .eq i,
#amshell-root[data-perf="mid"] .ams-track .eq i,
#amshell-root[data-motion="reduced"] .ams-track .eq i {
	animation: none !important;
}

@media (prefers-reduced-motion: reduce) {
	.ams-track .eq i, .am-ctx { animation: none !important; }
}
.ams-tracks-more {
	display: block;
	margin: 8px auto;
	padding: 6px 18px;
	border-radius: var(--am-pill-radius);
	background: var(--am-selected-pill);
	color: var(--am-label-2);
	font-size: 12px;
	font-weight: 600;
	transition: background-color 150ms var(--am-ease-hover), transform 100ms var(--am-ease-hover);
	&:hover { background: var(--am-hover); }
	&:active { background: var(--am-selected-pill); transform: scale(0.98); }
	&:focus-visible { outline: 2px solid var(--am-accent); outline-offset: 2px; }
}
.ams-tracks-empty {
	text-align: center;
	color: var(--am-label-3);
	padding: 40px 0;
}

// 行尾「···」上下文菜单。
// 注意：内容 Teleport 到 body，不在 #amshell-root 里，所以拿不到
// --am-* 主题变量，颜色必须写死（壳是深色主题）。
// 外观对齐 macOS 菜单：毛玻璃 + 内描边 + 蓝色高亮，从锚点缩放淡入。
.am-ctx {
	position: fixed;
	z-index: 2147483700;
	min-width: 184px;
	padding: 4px;
	border-radius: 10px;
	background: rgba(34, 34, 36, 0.76);
	backdrop-filter: blur(40px) saturate(180%);
	-webkit-backdrop-filter: blur(40px) saturate(180%);
	box-shadow:
		0 12px 32px rgba(0, 0, 0, 0.46),
		inset 0 0 0 0.5px rgba(255, 255, 255, 0.12);
	transform-origin: top right;
	animation: am-ctx-in 130ms cubic-bezier(0.32, 0.72, 0, 1) both;
}
@keyframes am-ctx-in {
	from {
		opacity: 0;
		transform: scale(0.96);
	}
	to {
		opacity: 1;
		transform: scale(1);
	}
}
.am-ctx-item {
	display: block;
	width: 100%;
	text-align: left;
	padding: 5px 9px;
	border: 0;
	border-radius: 6px;
	background: transparent;
	font-size: 12.5px;
	line-height: 1.25;
	color: rgba(255, 255, 255, 0.9);
	cursor: default;
	&:hover {
		background: #0a84ff;
		color: #fff;
	}
}
.am-ctx-sep {
	height: 1px;
	margin: 4px 7px;
	background: rgba(255, 255, 255, 0.1);
}
.am-ctx-sub {
	max-height: 260px;
	overflow: auto;
	padding: 2px 0 4px 10px;
	margin-left: 6px;
	border-left: 1px solid var(--am-sep);
}
.am-ctx-item .chev {
	float: right;
	color: var(--am-label-3);
}
.am-ctx-item:disabled { opacity: 0.45; cursor: default; }
</style>
