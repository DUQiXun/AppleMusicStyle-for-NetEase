<script setup lang="ts">
// 广播（私人FM）：/api/content/scene/fm/play/list（bundle 实证）；点击歌曲走
// playOneTrackInPlayingList（已实证 action）。接口失败显示重试态。
import { ref, onMounted, computed } from "vue";
import TrackList from "../components/TrackList.vue";
import Skeleton from "../components/Skeleton.vue";
import { ncmApi, type SongView } from "../../ncm/api";
import { ncmControls } from "../../ncm/controls";
import { useNCMStore } from "../../ncm/store";

const ncm = useNCMStore();
const songs = ref<SongView[]>([]);
const loading = ref(true);
const failed = ref(false);
const fromQueue = ref(false);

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

onMounted(load);

async function load() {
	loading.value = true;
	failed.value = false;
	fromQueue.value = false;
	const list = (await ncmApi.fmList()) ?? [];
	if (!Array.isArray(list) || list.length === 0) {
		// 真的拿不到（未登录 / 接口异常）才降级为当前队列（诚实标注）
		if (queueSongs.value.length) {
			songs.value = queueSongs.value;
			fromQueue.value = true;
			loading.value = false;
			return;
		}
		songs.value = [];
		loading.value = false;
		failed.value = true;
		return;
	}
	// fmList() 已经返回映射好的 SongView（id/name/artists/albumName/cover/durationMs）。
	// 原来这里又按原始接口字段（x.album?.name / x.duration）二次映射了一遍，
	// 结果专辑列空、时长恒为 --:--。
	songs.value = list.filter((s) => s.id && s.name);
	loading.value = false;
}

// 私人电台：从当前 FM 队列起始播放（真功能，非空壳）
function playFirst() {
	if (songs.value.length) ncmControls.playSong(songs.value[0], { list: songs.value });
}

</script>

<template>
	<div class="am-view">
		<header class="am-view-head">
			<div class="am-radio-title-line">
				<h1>广播</h1>
				<button class="am-radio-compact-play" type="button" :disabled="loading || !songs.length" :aria-busy="loading" @click="playFirst">
					<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
						<path d="M4 2.5 L13 8 L4 13.5 Z" fill="currentColor" />
					</svg>
					<span>{{ fromQueue ? "播放当前队列" : "播放私人电台" }}</span>
				</button>
			</div>
		</header>
		<Skeleton v-if="loading" kind="list" :rows="5" role="status" aria-label="正在加载广播" />
		<div v-else-if="failed" class="am-loading">
			<span role="status">加载失败</span> <button class="am-retry" type="button" @click="load">重试</button>
		</div>
		<div v-else-if="!songs.length" class="am-loading" role="status">暂无可播放的电台曲目</div>
		<template v-else><TrackList :songs="songs" :show-index="false" /><div v-if="fromQueue" class="am-loading" style="padding:8px 0">FM 需要登录凭据，暂以当前队列展示</div></template>
	</div>
</template>

<style lang="scss" scoped>
.am-radio-title-line {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	justify-content: space-between;
	gap: 8px 12px;
}
.am-radio-compact-play {
	display: inline-flex;
	align-items: center;
	justify-content: center;
	gap: 5px;
	min-height: 32px;
	max-width: 100%;
	padding: 4px 11px;
	border-radius: var(--am-pill-radius);
	background: var(--am-hover);
	color: var(--am-label);
	font-size: 12px;
	font-weight: 600;
	text-align: start;
	transition: background-color 150ms var(--am-ease-hover);
	span { min-width: 0; overflow-wrap: anywhere; }
	svg { flex: 0 0 auto; transition: transform 110ms var(--am-ease-hover); }
	&:hover:not(:disabled), &:active:not(:disabled) { background: var(--am-selected-pill); }
	&:active:not(:disabled) svg { transform: scale(0.88); }
	&:focus-visible { outline: 2px solid var(--am-accent); outline-offset: 2px; }
	&:disabled { opacity: .5; }
}
:global(#amshell-root[data-motion="reduced"] .am-radio-compact-play svg) {
	transform: none !important;
	transition: none !important;
}
@media (prefers-reduced-motion: reduce) {
	.am-radio-compact-play, .am-radio-compact-play svg { transition: none !important; }
	.am-radio-compact-play svg { transform: none !important; }
}
</style>
