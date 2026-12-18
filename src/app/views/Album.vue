<script setup lang="ts">
// 专辑详情：/api/album/v3/detail（bundle 实证端点）
import { ref, onActivated, onDeactivated, onMounted, onScopeDispose, computed, useId, watch } from "vue";
import { useRoute } from "vue-router";
import TrackList from "../components/TrackList.vue";
import DetailHead from "../components/DetailHead.vue";
import PlayAllButton from "../components/PlayAllButton.vue";
import Skeleton from "../components/Skeleton.vue";
import { ncmApi } from "../../ncm/api";
import { ncmControls } from "../../ncm/controls";

const route = useRoute();
const al = ref<Awaited<ReturnType<typeof ncmApi.album>>>(null);
const loading = ref(true);

const albumIntroId = useId();
const introElement = ref<HTMLParagraphElement | null>(null);
const introExpanded = ref(false);
const introHasMore = ref(false);

// Measure the actual rendered copy. Narrow windows can wrap even a short intro;
// wide windows should not offer "展开" when all three lines already fit.
watch(introElement, (el, _old, onCleanup) => {
	introHasMore.value = false;
	if (!el) return;
	let frame = 0;
	const schedule = () => {
		cancelAnimationFrame(frame);
		frame = requestAnimationFrame(() => {
			if (!el.isConnected || !el.clientWidth) return;
			const lineHeight = Number.parseFloat(getComputedStyle(el).lineHeight);
			if (Number.isFinite(lineHeight) && lineHeight > 0) {
				introHasMore.value = el.scrollHeight > lineHeight * 3 + 1;
			}
		});
	};
	const resize = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
	resize?.observe(el);
	window.addEventListener("resize", schedule, { passive: true });
	schedule();
	onCleanup(() => {
		cancelAnimationFrame(frame);
		resize?.disconnect();
		window.removeEventListener("resize", schedule);
	});
}, { flush: "post" });

const albumId = String(route.params.id ?? "");
const entryPath = route.fullPath;
let activeScope = false, epoch = 0;
async function enter() {
	if (activeScope) return;
	activeScope = true;
	const generation = ++epoch;
	const isCurrent = () => activeScope && epoch === generation && route.fullPath === entryPath;
	if (al.value || !isCurrent() || !/^[1-9]\d{0,19}$/.test(albumId)) {
		loading.value = false;
		return;
	}
	loading.value = true;
	try {
		const album = await ncmApi.album(albumId);
		if (isCurrent()) al.value = album;
	} catch { /* Unexpected detail failures still leave the loading state. */ }
	finally { if (isCurrent()) loading.value = false; }
}
function leave() { activeScope = false; epoch++; }
onMounted(enter);
onActivated(enter);
onDeactivated(leave);
onScopeDispose(leave);

// 副行统计：共几首 · 总时长（Apple Music 专辑/歌单页会显示总时长，用户点名要的小细节）
const meta = computed(() => {
	const songs = al.value?.songs ?? [];
	if (!songs.length) return "";
	const total = songs.reduce((a, s) => a + Number(s.durationMs ?? 0), 0);
	const min = Math.round(total / 60000);
	const h = Math.floor(min / 60);
	const m = min % 60;
	const pt = Number(al.value?.publishTime ?? 0);
	const year = pt > 0 ? new Date(pt).getFullYear() : 0;
	const dur = h > 0 ? `${h} 小时 ${m} 分钟` : `${m} 分钟`;
	const parts = [year ? `${year} 年` : "", `${songs.length} 首`, dur];
	if (al.value?.company) parts.push(al.value.company);
	return parts.filter(Boolean).join(" · ");
});

function playAll() {
	const list = al.value?.songs ?? [];
	if (list.length) ncmControls.playSong(list[0], { list });
}
function shuffleAll() {
	if (!al.value?.songs.length) return;
	ncmControls.setPlayingMode("playRandom");
	playAll();
}
</script>

<template>
	<div class="am-view">
		<Skeleton v-if="loading" kind="detail" />
		<template v-else-if="al">
			<DetailHead kind="专辑" :name="al.name" :cover="al.cover" :sub="al.artist" :meta="meta" />
			<div class="am-album-actions">
				<PlayAllButton :on-play="playAll" :on-shuffle="shuffleAll" :disabled="!al.songs.length" />
			</div>
			<section v-if="al.desc" class="am-album-intro" :aria-labelledby="albumIntroId + '-title'">
				<h2 :id="albumIntroId + '-title'">专辑介绍</h2>
				<p
					:id="albumIntroId"
					ref="introElement"
					:class="{ 'am-album-intro-clamped': !introExpanded }"
				>{{ al.desc }}</p>
				<button
					v-if="introHasMore"
					type="button"
					class="am-album-intro-disclosure"
					:aria-controls="albumIntroId"
					:aria-expanded="introExpanded"
					@click="introExpanded = !introExpanded"
				>{{ introExpanded ? "收起介绍" : "展开介绍" }}</button>
			</section>
			<TrackList v-if="al.songs.length" :songs="al.songs" />
			<div v-else class="am-loading" role="status">暂未获取到可播放曲目</div>
		</template>
		<div v-else class="am-loading">加载失败</div>
	</div>
</template>

<style lang="scss" scoped>
.am-album-actions {
	margin: 4px 0 10px;
	--album-action-main: rgba(53, 54, 64, .12);
	--album-action-secondary: rgba(53, 54, 64, .064);
	--album-action-main-hover: rgba(53, 54, 64, .17);
	--album-action-secondary-hover: rgba(53, 54, 64, .105);
	--album-action-rim: rgba(38, 39, 47, .10);

	:deep(.am-playall) { flex-wrap: wrap; gap: 8px; }
	:deep(.am-playall .pill:is(.play, .shuffle)) {
		color: var(--am-label);
		filter: none;
		box-shadow: inset 0 0 0 1px var(--album-action-rim);
		white-space: nowrap;
	}
	:deep(.am-playall .pill.play) {
		background: var(--album-action-main);
		&:hover { background: var(--album-action-main-hover); }
	}
	:deep(.am-playall .pill.shuffle) {
		background: var(--album-action-secondary);
		&:hover { background: var(--album-action-secondary-hover); }
	}
}
#amshell-root[data-theme="dark"] .am-album-actions {
	--album-action-main: rgba(244, 244, 249, .18);
	--album-action-secondary: rgba(244, 244, 249, .107);
	--album-action-main-hover: rgba(244, 244, 249, .237);
	--album-action-secondary-hover: rgba(244, 244, 249, .15);
	--album-action-rim: rgba(246, 246, 251, .12);
}

.am-album-intro {
	margin: 0 0 19px;
	padding: 5px 0 0;
	max-inline-size: 70ch;
	color: var(--am-label);
	h2 {
		font-size: 13px;
		line-height: 19px;
		font-weight: 660;
		margin: 0 0 5px;
	}
	p {
		color: var(--am-album-intro-ink, rgba(34, 35, 41, .79));
		font-size: 13px;
		line-height: 20px;
		margin: 0;
		overflow-wrap: anywhere;
		white-space: pre-line;
	}
	.am-album-intro-clamped {
		display: -webkit-box;
		-webkit-line-clamp: 3;
		-webkit-box-orient: vertical;
		overflow: hidden;
		max-block-size: 60px;
	}
	.am-album-intro-disclosure {
		display: block;
		margin: 4px 0 0;
		padding: 3px 0;
		min-block-size: 24px;
		color: var(--am-label);
		font-size: 12px;
		font-weight: 600;
		text-underline-offset: 3px;
		transition: color 140ms var(--am-ease-hover);
		&:hover { color: var(--am-accent); text-decoration: underline; }
		&:focus-visible { outline: 2px solid var(--am-accent); outline-offset: 2px; }
	}
}
#amshell-root[data-theme="dark"] .am-album-intro { --am-album-intro-ink: rgba(245, 245, 248, .76); }
@media (forced-colors: active) {
	.am-album-intro p { color: CanvasText; }
	.am-album-actions :deep(.am-playall .pill:is(.play, .shuffle)) {
		color: ButtonText;
		box-shadow: none;
		outline: 1px solid ButtonBorder;
		outline-offset: -1px;
		&:focus-visible { outline: 2px solid Highlight; outline-offset: 2px; }
	}
}
</style>
