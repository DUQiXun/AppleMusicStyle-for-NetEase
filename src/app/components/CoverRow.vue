<script setup lang="ts">
// 封面卡 + 横滚行（布局范式移植自 yesplay-ref/src/components/CoverRow.vue，重定样式到 REFERENCE §1.3）
import { reactive, ref, nextTick, onMounted, onBeforeUnmount } from "vue";
import { useRouter } from "vue-router";
import { ncmApi } from "../../ncm/api";

const props = defineProps<{
	title?: string;
	showChevron?: boolean;
	items: { id: string; name: string; cover: string; sub?: string }[];
	onClickItem?: (item: any) => void;
	routeBase?: "playlist" | "album" | "artist";
	size?: number;
}>();

const router = useRouter();
const rowEl = ref<HTMLElement | null>(null);

// 图挂了就退回首字占位，别留一个灰块。
const broken = reactive<Record<string, boolean>>({});
function markBroken(id: string) {
	broken[id] = true;
}

// 封面淡入：解码完成前透明，避免一屏封面同时“闪白”。Apple Music 的卡片也是渐显。
const loaded = reactive<Record<string, boolean>>({});
function markLoaded(id: string) {
	loaded[id] = true;
}

// 横滚左右箭头可见性（只在对应方向仍有内容时露出）
const canLeft = ref(false);
const canRight = ref(false);

function cover(item: any): string {
	return ncmApi.cover(item?.cover ?? "", props.size ?? 220);
}

function click(item: any) {
	if (props.onClickItem) return props.onClickItem(item);
	if (props.routeBase) router.push(`/${props.routeBase}/${item.id}`);
}

// 【BUGS B10】横滚行原来把滚动条藏了，Windows 鼠标根本没法横向滚。
// 这里做三件事：滚轮转横向、按住拖拽、hover 时露出细滚动条。
function onWheel(e: WheelEvent) {
	const el = rowEl.value;
	if (!el) return;
	// 已经有横向意图（shift / 触控板横滑）就交给原生
	if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
	if (el.scrollWidth <= el.clientWidth + 1) return;
	const next = el.scrollLeft + (e.deltaY || 0);
	const max = el.scrollWidth - el.clientWidth;
	if ((next <= 0 && e.deltaY < 0) || (next >= max && e.deltaY > 0)) return;
	e.preventDefault();
	el.scrollLeft = Math.max(0, Math.min(max, next));
}

let dragX = 0;
let dragLeft = 0;
let dragging = false;
function onPointerDown(e: PointerEvent) {
	const el = rowEl.value;
	if (!el || e.button !== 0) return;
	// 只从卡片之间的空白处起拖，避免吃掉卡片点击
	if ((e.target as HTMLElement)?.closest(".ams-cover")) return;
	if (el.scrollWidth <= el.clientWidth + 1) return;
	dragging = true;
	dragX = e.clientX;
	dragLeft = el.scrollLeft;
	el.setPointerCapture?.(e.pointerId);
}
function onPointerMove(e: PointerEvent) {
	const el = rowEl.value;
	if (!el || !dragging) return;
	el.scrollLeft = dragLeft - (e.clientX - dragX);
}
function onPointerUp(e: PointerEvent) {
	const el = rowEl.value;
	if (!el || !dragging) return;
	dragging = false;
	el.releasePointerCapture?.(e.pointerId);
}

// 【BUGS B11】预取：把这一行所有封面 URL 用 Image 预热，
// 浏览器缓存命中后真正渲染时不再有空白期。
function prefetch() {
	for (const it of props.items) {
		if (!it?.cover) continue;
		const img = new Image();
		img.decoding = "async";
		img.src = cover(it);
	}
}
prefetch();

// 左右翻页箭头（Apple Music 资料库横排 hover 时出现左右圆钮）：
// 只有确实溢出、且该方向还有内容时才显示。
function updateArrows() {
	const el = rowEl.value;
	if (!el) return;
	canLeft.value = el.scrollLeft > 2;
	canRight.value = el.scrollLeft < el.scrollWidth - el.clientWidth - 2;
}
function scrollByDir(dir: number) {
	const el = rowEl.value;
	if (!el) return;
	const step = Math.max(240, Math.round(el.clientWidth * 0.8));
	el.scrollBy({ left: dir * step, behavior: "smooth" });
}
onMounted(() => {
	nextTick(updateArrows);
	window.addEventListener("resize", updateArrows);
});
onBeforeUnmount(() => window.removeEventListener("resize", updateArrows));
</script>

<template>
	<section v-if="items.length" class="ams-coverrow">
		<h2 v-if="title" class="ams-row-title">
			{{ title }}
			<svg v-if="showChevron" width="14" height="14" viewBox="0 0 16 16"><path d="M6 3.5 L10.5 8 L6 12.5" stroke="var(--am-accent)" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
		</h2>
		<div class="ams-row-wrap">
			<button
				v-if="canLeft"
				class="ams-row-arrow left"
				aria-label="向左滚动"
				title="向左滚动"
				@click="scrollByDir(-1)"
			>
				<svg width="16" height="16" viewBox="0 0 16 16"><path d="M10 3.5 L5.5 8 L10 12.5" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
			</button>
			<div
				ref="rowEl"
				class="ams-row-scroll"
				@wheel="onWheel"
				@pointerdown="onPointerDown"
				@pointermove="onPointerMove"
				@pointerup="onPointerUp"
				@pointercancel="onPointerUp"
				@scroll.passive="updateArrows"
			>
				<button v-for="item in items" :key="item.id" class="ams-cover" @click="click(item)">
					<img
						v-if="item.cover && !broken[item.id]"
						:src="cover(item)"
						:alt="item.name"
						:class="{ isLoaded: loaded[item.id] }"
						loading="lazy"
						decoding="async"
						@load="markLoaded(item.id)"
						@error="markBroken(item.id)"
					/>
					<span
						v-else
						class="ams-cover-fallback cover-fb"
						:style="{ '--pl-hue': (Number(item.id) % 360) }"
					>{{ (item.name || "?").slice(0, 1) }}</span>
					<div class="t">{{ item.name }}</div>
					<div v-if="item.sub" class="s">{{ item.sub }}</div>
				</button>
			</div>
			<button
				v-if="canRight"
				class="ams-row-arrow right"
				aria-label="向右滚动"
				title="向右滚动"
				@click="scrollByDir(1)"
			>
				<svg width="16" height="16" viewBox="0 0 16 16"><path d="M6 3.5 L10.5 8 L6 12.5" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
			</button>
		</div>
	</section>
</template>

<style lang="scss" scoped>
.ams-coverrow {
	margin: 26px 0;
	// 关键：不允许行内容把 grid 列撑宽（否则父级 .ams-content 被顶出横向溢出）
	min-width: 0;
}
.ams-row-title {
	display: flex;
	align-items: center;
	gap: 4px;
	font-size: 17px; // spec 三：headline 17 semibold
	font-weight: 600;
	margin: 0 0 12px;
	cursor: pointer;
}
.ams-row-wrap {
	position: relative;
	&:hover {
		.ams-row-arrow {
			opacity: 1;
			pointer-events: auto;
		}
	}
}
.ams-row-arrow {
	position: absolute;
	top: 92px; // 185px 封面竖直中心附近
	transform: translateY(-50%);
	z-index: 3;
	width: 34px;
	height: 34px;
	border-radius: 50%;
	display: flex;
	align-items: center;
	justify-content: center;
	background: var(--am-glass-tint, rgba(40, 40, 44, 0.72));
	-webkit-backdrop-filter: blur(10px);
	backdrop-filter: blur(10px);
	color: var(--am-label);
	box-shadow: 0 2px 8px rgba(0, 0, 0, 0.25);
	opacity: 0;
	pointer-events: none;
	transition: opacity 160ms var(--am-ease-hover), transform 120ms var(--am-ease-hover);
	&:hover { transform: translateY(-50%) scale(1.06); }
	&:active { transform: translateY(-50%) scale(0.94); }
	&.left { left: -6px; }
	&.right { right: -6px; }
}
.ams-row-scroll {
	display: flex;
	gap: 20px;
	overflow-x: auto;
	overflow-y: hidden;
	// 保留滚动条空间但默认不可见，hover 时淡入（B10）
	scrollbar-width: thin;
	scrollbar-color: transparent transparent;
	padding-bottom: 6px;
	cursor: grab;
	&:hover {
		scrollbar-color: var(--am-label-3) transparent;
	}
	&:active {
		cursor: grabbing;
	}
	&::-webkit-scrollbar {
		height: 6px;
	}
	&::-webkit-scrollbar-thumb {
		background: transparent;
		border-radius: 3px;
	}
	&:hover::-webkit-scrollbar-thumb {
		background: var(--am-label-3);
	}
	&::-webkit-scrollbar-track {
		background: transparent;
	}
}
.ams-cover {
	width: 185px;
	flex: 0 0 auto;
	text-align: left;
	transition: transform 150ms var(--am-ease-hover);
	&:hover { transform: translateY(-2px); }
	&:active { transform: scale(0.97); }
	&:focus-visible {
		outline: 2px solid var(--am-accent);
		outline-offset: 2px;
		border-radius: var(--am-card-radius);
	}
	img,
	.cover-fb {
		display: flex;
		width: 185px;
		height: 185px;
		border-radius: var(--am-card-radius);
		object-fit: cover;
		background: var(--am-selected-pill);
		box-shadow: var(--am-shadow-card);
		margin-bottom: 8px;
		font-size: 40px;
	}
	img {
		opacity: 0;
		transition: opacity 260ms ease;
		&.isLoaded { opacity: 1; }
	}
	.t {
		font-size: 13px;
		font-weight: 500;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.s {
		font-size: 13px;
		color: var(--am-label-2);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
}
</style>
