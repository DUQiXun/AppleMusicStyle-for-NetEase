<script setup lang="ts">
// 歌单详情（匿名 /api/v6/playlist/detail 实证可用；公开歌单可拉全量，隐私歌单降级提示）
import { ref, onMounted, computed } from "vue";
import { useRoute } from "vue-router";
import TrackList from "../components/TrackList.vue";
import DetailHead from "../components/DetailHead.vue";
import Skeleton from "../components/Skeleton.vue";
import PlayAllButton from "../components/PlayAllButton.vue";
import { ncmApi } from "../../ncm/api";
import { ncmControls } from "../../ncm/controls";

const route = useRoute();
const pl = ref<Awaited<ReturnType<typeof ncmApi.playlist>>>(null);
const loading = ref(true);
const failed = ref(false);

onMounted(async () => {
	pl.value = await ncmApi.playlist(String(route.params.id));
	loading.value = false;
	failed.value = !pl.value;
});

// 副行统计：共几首 · 总时长（Apple Music 歌单页显示「23 首歌曲，1 小时 18 分钟」，用户点名要的小细节）
const meta = computed(() => {
	const songs = pl.value?.songs ?? [];
	if (!songs.length) return "";
	const total = songs.reduce((a, s) => a + Number(s.durationMs ?? 0), 0);
	const min = Math.round(total / 60000);
	const h = Math.floor(min / 60);
	const m = min % 60;
	return `${songs.length} 首 · ${h > 0 ? `${h} 小时 ${m} 分钟` : `${m} 分钟`}`;
});

function playAll() {
	const first = pl.value?.songs?.[0];
	if (!first) return;
	ncmControls.playSong(first, { list: pl.value?.songs ?? [first] });
}

function shuffleAll() {
	ncmControls.setPlayingMode("playRandom");
	playAll();
}
</script>

<template>
	<div class="am-view">
		<Skeleton v-if="loading" kind="detail" />
		<template v-else-if="pl">
			<DetailHead kind="歌单" :name="pl.name" :cover="pl.cover" :sub="pl.creator" :meta="meta" :desc="pl.desc" />
			<PlayAllButton :on-play="playAll" :on-shuffle="shuffleAll" />
			<TrackList :songs="pl.songs" />
		</template>
		<div v-else class="am-loading">无法加载该歌单（可能为隐私歌单或网络异常）</div>
	</div>
</template>
