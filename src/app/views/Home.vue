<script setup lang="ts">
// 主页（用户指令 2026-10-27 二批）：问候语 + 每日推荐（大卡）+ 最近播放。
// 「为你推荐」（个性化歌单）整块删除——用户不要算法歌单。
// 每日推荐端点：/api/v3/discovery/recommend/songs（bundle 取证 + CDP 匿名实测 34 首）。
import { computed, onMounted, ref } from "vue";
import TrackList from "../components/TrackList.vue";
import Skeleton from "../components/Skeleton.vue";
import PlayAllButton from "../components/PlayAllButton.vue";
import CoverRow from "../components/CoverRow.vue";
import { ncmApi, type SongView } from "../../ncm/api";
import { useNCMStore } from "../../ncm/store";
import { ncmControls } from "../../ncm/controls";

const ncm = useNCMStore();
const daily = ref<SongView[] | null>(null);
const dailyFailed = ref(false);
const recent = ref<SongView[] | null>(null);
const recentFromQueue = ref(false);

const hour = new Date().getHours();
const greeting =
	hour < 6 ? "夜深了" : hour < 12 ? "早上好" : hour < 18 ? "下午好" : "晚上好";

const WEEK = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const today = new Date();
const dateBadge = {
	weekday: WEEK[today.getDay()],
	day: today.getDate(),
};

// 每日推荐随刷新更新；队列兜底（诚实标注）
const dailyList = computed<SongView[] | null>(() => {
	if (daily.value?.length) return daily.value;
	if (dailyFailed.value) return null;
	return null;
});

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

onMounted(async () => {
	ncmApi.dailyRecommend().then((r) => {
		if (r) daily.value = r;
		else dailyFailed.value = true;
	});
	// 最近播放：登录接口（匿名必失败）→ 当前队列兜底
	ncmApi.recentSongs(30).then((r) => {
		if (r) recent.value = r;
		else {
			recent.value = queueSongs.value.slice(0, 10);
			recentFromQueue.value = true;
		}
	});
});

// 最近添加：从每日推荐 + 当前队列派生真实专辑（按 albumId 去重），作为横排专辑卡。
// Apple Music 首页以横排大卡片呈现新内容，这里给真实数据、不造假。
const albumRow = computed(() => {
	const seen = new Set<string>();
	const out: { id: string; name: string; cover: string; sub: string }[] = [];
	for (const s of [...(daily.value ?? []), ...queueSongs.value]) {
		const id = s.albumId != null ? String(s.albumId) : "";
		if (!id || seen.has(id)) continue;
		seen.add(id);
		out.push({ id, name: s.albumName || "未知专辑", cover: s.cover, sub: s.artistLine });
		if (out.length >= 12) break;
	}
	return out;
});

function playFirst(list: SongView[]) {
	if (!list.length) return;
	ncmControls.playSong(list[0], { list });
}
</script>

<template>
	<div class="am-view">
		<header class="am-view-head">
			<h1>{{ greeting }}</h1>
		</header>

		<!-- 每日推荐：Apple 大标题排版（无背景框/渐变，用户指令 2026-10-27 五批） -->
		<section class="am-section">
			<div class="am-daily-head">
				<div class="am-daily-titles">
					<h2 class="am-daily-title">
						每日推荐
						<span class="am-daily-date">{{ dateBadge.weekday }} {{ dateBadge.day }}</span>
					</h2>
					<div v-if="daily?.length" class="am-daily-sub">{{ daily.length }} 首歌</div>
				</div>
				<PlayAllButton v-if="daily?.length" :on-play="() => playFirst(daily)" />
			</div>
			<Skeleton v-if="!daily && !dailyFailed" kind="list" :rows="5" />
			<TrackList v-else-if="dailyList" :songs="dailyList" />
			<div v-else-if="queueSongs.length">
				<TrackList :songs="queueSongs.slice(0, 10)" :show-index="false" />
				<div class="am-fallback-note">当前显示播放队列</div>
			</div>
			<div v-else class="am-loading">每日推荐加载失败，可刷新重试</div>
		</section>

		<!-- 最近添加：横排专辑卡片（从每日推荐 + 当前队列派生真实专辑） -->
		<section v-if="albumRow.length" class="am-section">
			<CoverRow title="最近添加" :items="albumRow" route-base="album" />
		</section>

		<!-- 最近播放 -->
		<section v-if="recent?.length || queueSongs.length" class="am-section">
			<h2 class="am-row-title">
				{{ recentFromQueue ? "正在播放" : "最近播放" }}
				<svg width="14" height="14" viewBox="0 0 16 16"><path d="M6 3.5 L10.5 8 L6 12.5" stroke="var(--am-accent)" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
			</h2>
			<TrackList v-if="recent?.length" :songs="recent" :show-index="false" />
			<div v-else>
				<TrackList :songs="queueSongs.slice(0, 8)" :show-index="false" />
				<div class="am-fallback-note">当前显示播放队列</div>
			</div>
		</section>
	</div>
</template>

<style lang="scss" scoped>
.am-daily-head {
	display: flex;
	align-items: flex-end;
	justify-content: space-between;
	gap: 16px;
	margin: 4px 0 10px;
}
.am-daily-title {
	font-size: 17px; // spec 三：区块标题=headline 级，页面唯一 largeTitle 是问候语
	font-weight: 600;
	color: var(--am-label);
	margin: 0;
	display: flex;
	align-items: baseline;
	gap: 10px;
}
.am-daily-date {
	font-size: 13px;
	font-weight: 500;
	letter-spacing: 0;
	color: var(--am-label-3); // 日期弱化成小灰字
}
.am-daily-sub {
	font-size: 13px;
	color: var(--am-label-2);
	margin-top: 2px;
}
.am-fallback-note {
	font-size: 11px;
	color: var(--am-label-3);
	margin-top: 6px;
}
</style>
