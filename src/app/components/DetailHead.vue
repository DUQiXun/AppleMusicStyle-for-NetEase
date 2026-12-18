<script setup lang="ts">
// 详情页头部（歌单/专辑/艺人共用，REFERENCE §1.3 规格：200px 封面 + 底对齐信息列）
import { computed, ref } from "vue";
import { ncmApi } from "../../ncm/api";

const props = defineProps<{
	kind: string;
	name: string;
	cover: string;
	sub?: string;
	desc?: string;
	/** 副行统计（如「23 首 · 1 小时 18 分钟」），Apple Music 详情页在艺人/标题下显示 */
	meta?: string;
}>();

// 简介默认只露 3 行，长文折叠成「更多 / 收起」（Apple Music 详情页的简介可展开）
const expanded = ref(false);
const descLong = computed(() => (props.desc ?? "").length > 110);

// 封面取不到图时退回首字占位，避免灰块
const coverErr = ref(false);
const initial = computed(() => (props.name || "?").trim().slice(0, 1).toUpperCase());
</script>

<template>
	<header class="am-detail-head">
		<img
			v-if="cover && !coverErr"
			class="cover"
			:src="ncmApi.cover(cover, 300)"
			alt=""
			@error="coverErr = true"
		/>
		<div v-else class="cover cover-fallback">{{ initial }}</div>
		<div class="info">
			<div class="kind">{{ kind }}</div>
			<h1>{{ name }}</h1>
			<div v-if="sub" class="sub">{{ sub }}</div>
			<div v-if="meta" class="meta">{{ meta }}</div>
			<template v-if="desc">
				<p class="desc" :class="{ clamp: descLong && !expanded }">{{ desc }}</p>
				<button v-if="descLong" class="more" @click="expanded = !expanded">
					{{ expanded ? "收起" : "更多" }}
				</button>
			</template>
		</div>
	</header>
</template>

<style lang="scss" scoped>
.am-detail-head {
	display: flex;
	align-items: flex-end;
	gap: 24px;
	padding: 20px 0 24px;
	.cover {
		width: 200px;
		height: 200px;
		flex: 0 0 auto;
		border-radius: var(--am-card-radius);
		object-fit: cover;
		box-shadow: var(--am-shadow-card);
		background: var(--am-selected-pill);
	}
	.cover-fallback {
		display: flex;
		align-items: center;
		justify-content: center;
		font-size: 64px;
		font-weight: 700;
		color: var(--am-label-3);
	}
	.info {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		justify-content: flex-end;
		overflow: visible;
		.kind {
			font-size: 11px;
			color: var(--am-label-2);
			text-transform: uppercase;
			letter-spacing: 0.06em;
		}
		h1 {
			// spec 三：页面主标题=largeTitle；长标题换行到两行、不裁切也不压到封面
			font-size: clamp(22px, 2.6vw, 34px);
			font-weight: 700;
			letter-spacing: -0.3px;
			line-height: 1.18;
			margin: 4px 0 6px;
			display: -webkit-box;
			-webkit-line-clamp: 2;
			-webkit-box-orient: vertical;
			overflow: hidden;
			word-break: break-word;
			overflow-wrap: anywhere;
		}
		.sub { font-size: 13px; color: var(--am-label-2); }
		.meta { font-size: 12px; color: var(--am-label-3); margin-top: 4px; }
		.desc {
			font-size: 12px;
			color: var(--am-label-3);
			line-height: 1.5;
			margin: 10px 0 0;
			&.clamp {
				display: -webkit-box;
				-webkit-line-clamp: 3;
				-webkit-box-orient: vertical;
				overflow: hidden;
			}
		}
		.more {
			align-self: flex-start;
			font-size: 12px;
			color: var(--am-accent);
			margin-top: 4px;
			padding: 0;
			&:hover { text-decoration: underline; }
		}
	}
}
// 窄窗时缩小封面，保持信息列可读
@media (max-width: 760px) {
	.am-detail-head {
		gap: 16px;
		.cover { width: 140px; height: 140px; }
		.info h1 { font-size: 26px; }
	}
}
</style>
