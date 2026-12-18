<script setup lang="ts">
// 队列面板（右侧滑入，REFERENCE §1.4）：数据 curPlayingList，点击 playOneTrackInPlayingList
import { computed } from "vue";
import Icon from "./Icon.vue";
import Glass from "./Glass.vue";
import { useNCMStore, history } from "../../ncm/store";
import { ncmControls } from "../../ncm/controls";
import { shellUi, queueSwipe } from "../ui";
import { ncmApi } from "../../ncm/api";

const ncm = useNCMStore();
const currentId = computed(() => ncm.track?.id ?? "");

// 跟手位移用 CSS 变量下发到 .ams-queue，避免模板里直接写自定义属性触发类型报错
const queueStyle = computed<any>(() => ({ "--queue-progress": queueSwipe.progress }));

const queueCount = computed(() => ncm.queue.length);
const historyCount = computed(() => history.items.length);

// 清空历史记录（Apple Music 的「历史记录」段可清除；本地即时生效，无副作用）
function clearHistory() {
	history.items.splice(0, history.items.length);
}

// 历史记录里的条目是 TrackView（不是 store 原始对象），字段名不同
function hisTitle(t: any): string {
	return String(t?.name ?? "");
}
function hisSub(t: any): string {
	return String(t?.artists ?? "");
}
function hisCover(t: any): string {
	return ncmApi.cover(t?.cover ?? "", 72);
}
function hisDur(t: any): string {
	const ms = Number(t?.durationMs ?? 0);
	if (!ms) return "";
	const s2 = Math.round(ms / 1000);
	return `${Math.floor(s2 / 60)}:${String(s2 % 60).padStart(2, "0")}`;
}

function rowCover(item: any): string {
	return ncmApi.cover(item?.track?.album?.picUrl ?? "", 72);
}

function rowTitle(item: any): string {
	return String(item?.track?.name ?? item?.text ?? "");
}

function rowSub(item: any): string {
	return (item?.track?.artists ?? []).map((a: any) => a?.name ?? "").filter(Boolean).join(" / ");
}

function rowDuration(item: any): string {
	const ms = Number(item?.track?.duration ?? 0);
	if (!ms) return "";
	const s = Math.floor(ms / 1000);
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function isCurrent(item: any): boolean {
	return String(item?.resourceId ?? item?.track?.id ?? "") === currentId.value;
}
</script>

<template>
	<transition name="ams-queue">
		<Glass
			v-if="shellUi.queueOpen"
			class="ams-queue"
			:class="{ dragging: queueSwipe.dragging }"
			:style="queueStyle"
		>
			<div class="ams-queue-head">
				<span class="ams-queue-title">
					播放队列
					<span v-if="queueCount" class="ams-queue-count">{{ queueCount }}</span>
				</span>
				<div class="ams-queue-actions">
					<button title="关闭" aria-label="关闭播放队列" @click="shellUi.queueOpen = false"><Icon name="chevron" :size="13" /></button>
				</div>
			</div>
			<div class="ams-queue-list">
				<!-- Apple Music 的队列面板分「接下来播放」和「历史记录」两段 -->
				<div class="ams-queue-sec">接下来播放</div>
				<div v-if="queueCount === 0" class="ams-queue-empty">暂无待播放歌曲</div>
				<button
					v-for="(item, i) in ncm.queue"
					:key="String(item?.id ?? i)"
					class="ams-queue-row"
					:class="{ current: isCurrent(item) }"
					@click="ncmControls.playOneTrack(item)"
				>
					<img :src="rowCover(item)" alt="" />
					<div class="ams-queue-meta">
						<div class="t">
							<span v-if="isCurrent(item)" class="eq" aria-label="正在播放"><i></i><i></i><i></i></span>{{ rowTitle(item) }}
						</div>
						<div class="s">{{ rowSub(item) }}</div>
					</div>
					<span class="ams-queue-dur">{{ rowDuration(item) }}</span>
				</button>

				<template v-if="historyCount">
					<div class="ams-queue-sec ams-queue-sec-row">
						<span>历史记录</span>
						<button class="ams-queue-clear" title="清除历史记录" @click="clearHistory">清除</button>
					</div>
					<div
						v-for="(t, i) in history.items"
						:key="'h' + i"
						class="ams-queue-row history"
					>
						<img :src="hisCover(t)" alt="" />
						<div class="ams-queue-meta">
							<div class="t">{{ hisTitle(t) }}</div>
							<div class="s">{{ hisSub(t) }}</div>
						</div>
						<span class="ams-queue-dur">{{ hisDur(t) }}</span>
					</div>
				</template>
			</div>
		</Glass>
	</transition>
</template>

<style lang="scss" scoped>
.ams-queue {
	// 仍在 .ams-shell 内（这样能继承主题变量），但 base.scss 里
	// `body.ams-lyric-covered .ams-shell > *:not(.ams-winchrome):not(.ams-queue)`
	// 把它排除在“歌词页盖住时隐藏”之外，所以歌词页上也能唤出。
	// z-index 在 .ams-shell 的层叠上下文里足够高，盖在内容之上。
	position: absolute;
	top: var(--am-toolbar-h);
	right: 0;
	bottom: 0;
	width: 320px;
	z-index: 2147483650;
	display: flex;
	flex-direction: column;
	border-left: 1px solid var(--am-sep);
	box-shadow: -8px 0 24px rgba(0, 0, 0, 0.12);
	// 跟手：--queue-progress 由 QueuePanel 的 style 绑定（1=完全展开，0=完全收起），
	// 拖动时进度越小面板越往右偏、越淡；非拖动时用 320ms 过渡把松手后的吸附做平滑。
	transform: translateX(calc((1 - var(--queue-progress, 1)) * 100%));
	opacity: calc(0.4 + 0.6 * var(--queue-progress, 1));
	transition: transform 320ms var(--am-ease-page), opacity 320ms var(--am-ease-page);
	// 手指拖动中禁用过渡，避免面板“追不上”手指
	&.dragging {
		transition: none;
	}
}
.ams-queue-head {
	display: flex;
	align-items: center;
	justify-content: space-between;
	padding: 14px 16px 10px;
	font-size: 17px; // spec 三：headline
	font-weight: 600;
	.ams-queue-title {
		display: inline-flex;
		align-items: center;
		gap: 7px;
	}
	.ams-queue-count {
		font-size: 11px;
		font-weight: 600;
		color: var(--am-label-2);
		background: var(--am-selected-pill);
		border-radius: 999px;
		padding: 1px 7px;
		font-variant-numeric: tabular-nums;
	}
	.ams-queue-actions {
		display: flex;
		align-items: center;
		gap: 4px;
	}
	button {
		color: var(--am-label-2);
		width: 24px;
		height: 24px;
		display: flex;
		align-items: center;
		justify-content: center;
		border-radius: 6px;
		&:hover { background: var(--am-hover); }
	}
}
.ams-queue-sec {
	font-size: 11px;
	font-weight: 600;
	color: var(--am-label-3);
	padding: 10px 12px 4px;
	letter-spacing: 0.02em;
}
.ams-queue-sec-row {
	display: flex;
	align-items: center;
	justify-content: space-between;
	padding-right: 8px;
}
.ams-queue-clear {
	font-size: 11px;
	color: var(--am-accent);
	padding: 2px 6px;
	border-radius: 5px;
	&:hover { background: var(--am-hover); }
}
.ams-queue-list {
	flex: 1;
	overflow-y: auto;
	padding: 0 8px 16px;
}
.ams-queue-empty {
	text-align: center;
	color: var(--am-label-3);
	padding-top: 40px;
}
.ams-queue-row {
	display: flex;
	align-items: center;
	gap: 10px;
	width: 100%;
	padding: 6px 8px;
	border-radius: 6px;
	text-align: left;
	transition: background 150ms var(--am-ease-hover);
	// 行间细分隔（贴近 Apple Up Next 的紧凑列表）
	& + & {
		box-shadow: inset 0 1px 0 var(--am-sep);
	}
	&:hover { background: var(--am-hover); }
	&.current .t {
		color: var(--am-accent);
		font-weight: 600; // 当前曲加粗，贴近 Apple 的高亮
	}
	img {
		width: 36px;
		height: 36px;
		border-radius: 4px;
		object-fit: cover;
		background: var(--am-selected-pill);
		flex: 0 0 auto;
	}
	.ams-queue-meta {
		flex: 1;
		min-width: 0;
		.t {
			font-size: 13px;
			white-space: nowrap;
			overflow: hidden;
			text-overflow: ellipsis;
			display: flex;
			align-items: center;
			gap: 5px;
		}
		.s {
			font-size: 11px;
			color: var(--am-label-2);
			white-space: nowrap;
			overflow: hidden;
			text-overflow: ellipsis;
		}
	}
	.ams-queue-dur {
		font-size: 11px;
		color: var(--am-label-3);
		font-variant-numeric: tabular-nums;
	}
}
// 正在播放的跳动条（Apple Music 播放中指示）
.eq {
	display: inline-flex;
	align-items: flex-end;
	gap: 2px;
	height: 11px;
	flex: 0 0 auto;
	i {
		width: 2px;
		background: var(--am-accent);
		border-radius: 1px;
		animation: ams-eq 0.9s ease-in-out infinite;
		&:nth-child(1) { height: 45%; animation-delay: -0.2s; }
		&:nth-child(2) { height: 100%; animation-delay: -0.5s; }
		&:nth-child(3) { height: 65%; animation-delay: -0.1s; }
	}
}
@keyframes ams-eq {
	0%, 100% { transform: scaleY(0.4); }
	50% { transform: scaleY(1); }
}
.ams-queue-enter-active,
.ams-queue-leave-active {
	transition: transform 320ms var(--am-ease-page), opacity 320ms var(--am-ease-page);
}
.ams-queue-enter-from,
.ams-queue-leave-to {
	transform: translateX(100%);
	opacity: 0.4;
}
</style>
