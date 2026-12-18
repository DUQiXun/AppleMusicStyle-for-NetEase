<script setup lang="ts">
// 新内容：按用户要求只保留歌曲列表，不再展示专辑/歌单网格。
import { onMounted, ref } from "vue";
import TrackList from "../components/TrackList.vue";
import { ncmApi, type SongView } from "../../ncm/api";

const songs = ref<SongView[]>([]);
const loading = ref(true);

onMounted(async () => {
	const list = await ncmApi.dailyRecommend();
	songs.value = list ?? [];
	loading.value = false;
});
</script>

<template>
	<div class="am-view">
		<header class="am-view-head"><h1>新内容</h1></header>
		<div v-if="loading" class="am-loading">加载中…</div>
		<TrackList v-else :songs="songs" :show-index="false" />
	</div>
</template>
