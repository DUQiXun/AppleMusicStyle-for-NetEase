<script setup lang="ts">
// 评论弹层（Apple sheet，ARCHITECTURE §3；数据同 amui/src/comment-popup.ts:52-67 已实证端点）
import { ref, watch } from "vue";
import Icon from "./Icon.vue";
import Glass from "./Glass.vue";
import { useNCMStore } from "../../ncm/store";
import { ncmApi } from "../../ncm/api";
import { shellUi } from "../ui";

const ncm = useNCMStore();
const loading = ref(false);
const error = ref(false);
const hot = ref<any[]>([]);
const items = ref<any[]>([]);
const total = ref(0);
const loadingMore = ref(false);
let nextOffset = 0;
const listEl = ref<HTMLElement | null>(null);

async function load() {
	const id = ncm.track?.id;
	if (!id) {
		error.value = true;
		return;
	}
	loading.value = true;
	error.value = false;
	hot.value = [];
	items.value = [];
	nextOffset = 0;
	const res = await ncmApi.comments(id);
	loading.value = false;
	if (!res) {
		error.value = true;
		return;
	}
	hot.value = res.hot;
	items.value = res.items;
	total.value = res.total;
	nextOffset = res.items.length;
}

// P4：滚动到底自动翻页，直到拉满 total（此前只显示 30 条热评）
async function loadMore() {
	const id = ncm.track?.id;
	if (!id || loadingMore.value || loading.value) return;
	if (nextOffset >= total.value) return;
	loadingMore.value = true;
	const more = await ncmApi.commentsPage(id, nextOffset, 30);
	loadingMore.value = false;
	if (!more || !more.length) return;
	items.value = [...items.value, ...more];
	nextOffset += more.length;
}

function onScroll(e: Event) {
	const el = e.target as HTMLElement;
	if (el.scrollTop + el.clientHeight >= el.scrollHeight - 80) loadMore();
}

watch(
	() => shellUi.commentOpen,
	(open) => {
		if (open) load();
	},
);

function fmtLike(n: any): string {
	const v = Number(n ?? 0);
	return v >= 10000 ? `${(v / 10000).toFixed(1)}万` : String(v);
}

function fmtTime(t: any): string {
	if (!t) return "";
	try {
		if (/^\d{13,}$/.test(String(t))) {
			const d = new Date(Number(t));
			return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
		}
		return String(t);
	} catch {
		return "";
	}
}
</script>

<template>
	<transition name="ams-sheet">
		<div v-if="shellUi.commentOpen" class="ams-sheet-mask" @click.self="shellUi.commentOpen = false">
			<Glass class="ams-sheet">
				<div class="ams-sheet-head">
					<div>
						<div class="t">评论</div>
						<div class="s">{{ ncm.track?.name ?? "" }} · {{ total }} 条</div>
					</div>
					<button title="关闭" @click="shellUi.commentOpen = false"><Icon name="next" :size="13" style="transform: rotate(90deg)" /></button>
				</div>
				<div class="ams-sheet-body" @scroll="onScroll">
					<div v-if="loading" class="ams-sheet-state">正在加载评论…</div>
					<div v-else-if="error" class="ams-sheet-state">
						评论加载失败
						<button class="ams-retry" @click="load">重试</button>
					</div>
					<div v-else-if="items.length === 0 && hot.length === 0" class="ams-sheet-state">还没有评论</div>
					<template v-else>
						<div v-if="hot.length" class="ams-cmt-hot-title">热门评论</div>
						<div v-for="(c, i) in hot" :key="'h' + i" class="ams-cmt">
							<div class="ams-cmt-head">
								<img v-if="c?.user?.avatarUrl" :src="c.user.avatarUrl" referrerpolicy="no-referrer" alt="" />
								<span class="ams-cmt-user">{{ c?.user?.nickname ?? "匿名" }}</span>
								<span class="ams-cmt-meta">{{ fmtTime(c?.timeStr ?? c?.time) }}</span>
							</div>
							<div class="ams-cmt-content">{{ c?.content ?? "" }}</div>
							<div class="ams-cmt-like">♥ {{ fmtLike(c?.likedCount) }}</div>
						</div>
						<div v-if="hot.length" class="ams-cmt-hot-title">最新评论（{{ total }}）</div>
					</template>
					<div v-for="(c, i) in items" :key="i" class="ams-cmt">
						<div class="ams-cmt-head">
							<img v-if="c?.user?.avatarUrl" :src="c.user.avatarUrl" referrerpolicy="no-referrer" alt="" />
							<span class="ams-cmt-user">{{ c?.user?.nickname ?? "匿名" }}</span>
							<span class="ams-cmt-meta">{{ fmtTime(c?.timeStr ?? c?.time) }}</span>
						</div>
						<div class="ams-cmt-content">{{ c?.content ?? "" }}</div>
						<div class="ams-cmt-like">♥ {{ fmtLike(c?.likedCount) }}</div>
					</div>
					<div v-if="loadingMore" class="ams-sheet-state">加载更多…</div>
					<div v-else-if="items.length + hot.length < total" class="ams-sheet-state">
						<button class="ams-retry" @click="loadMore">加载更多</button>
					</div>
				</div>
			</Glass>
		</div>
	</transition>
</template>

<style lang="scss" scoped>
.ams-sheet-mask {
	position: fixed;
	inset: 0;
	z-index: 90;
	display: flex;
	// 用户指令 2026-10-28：评论区必须是独立全屏界面（不是小弹窗），
	// 遮罩本身不再涂黑——全屏面板自带 Glass 毛玻璃背景，再压一层黑会糊掉材质。
	background: transparent;
}
.ams-sheet {
	width: 100%;
	height: 100%;
	max-height: none;
	display: flex;
	flex-direction: column;
	border-radius: 0;
	box-shadow: none;
	overflow: hidden;
}
.ams-sheet-head {
	display: flex;
	align-items: center;
	justify-content: space-between;
	// 【误触】原来 padding-top 只有 22px，关闭按钮落在窗口按钮（— □ ✕）正下方，
	// 纵向只差 24px、横向同一列 —— 很容易点成关闭整个窗口。
	// 这里把整条头部下移到工具栏之下（--am-toolbar-h = 52px），彻底离开窗口控制区。
	padding: calc(var(--am-toolbar-h, 52px) + 12px) 40px 14px;
	border-bottom: 1px solid var(--am-sep);
	flex: 0 0 auto;
	> button {
		// 关闭按钮：28px 命中区 + hover 底色，避免和窗口按钮混淆
		// margin-top 再往下压：和窗口按钮（— □ ✕）拉开 ~45px 纵向间距，
		// 横向虽然同列，但误触时只会点到空白头部，不会关掉整个窗口。
		margin-top: 20px;
		margin-right: 4px;
		width: 28px;
		height: 28px;
		display: flex;
		align-items: center;
		justify-content: center;
		border-radius: 6px;
		color: var(--am-label-2);
		transition: background-color 140ms var(--am-ease-hover), color 140ms var(--am-ease-hover);
		&:hover {
			background: var(--am-hover);
			color: var(--am-label);
		}
	}
	.t {
		font-size: 26px;
		font-weight: 800;
		letter-spacing: -0.3px;
	}
	.s {
		font-size: 12px;
		color: var(--am-label-2);
		margin-top: 3px;
	}
	button {
		width: 30px;
		height: 30px;
		display: flex;
		align-items: center;
		justify-content: center;
		border-radius: 8px;
		color: var(--am-label-2);
		&:hover { background: var(--am-hover); }
	}
}
.ams-sheet-body {
	flex: 1 1 auto;
	min-height: 0;
	overflow-y: auto;
	// 长行阅读宽度收窄并居中（全屏后不限制宽度会拉成一条超长行）
	width: 100%;
	max-width: 860px;
	margin: 0 auto;
	padding: 8px 40px 60px;
}
.ams-sheet-state {
	text-align: center;
	color: var(--am-label-2);
	padding: 40px 0;
}
.ams-retry {
	margin-left: 8px;
	color: var(--am-accent);
	font-weight: 600;
}
.ams-cmt-hot-title {
	font-size: 13px;
	font-weight: 600;
	color: var(--am-label);
	padding: 10px 0 4px;
}
.ams-cmt {
	padding: 10px 0;
	border-bottom: 1px solid var(--am-sep);
	&:last-child { border-bottom: 0; }
}
.ams-cmt-head {
	display: flex;
	align-items: center;
	gap: 8px;
	img {
		width: 22px;
		height: 22px;
		border-radius: 50%;
		object-fit: cover;
	}
	.ams-cmt-user {
		font-size: 12px;
		font-weight: 600;
	}
	.ams-cmt-meta {
		font-size: 11px;
		color: var(--am-label-3);
	}
}
.ams-cmt-content {
	font-size: 13px;
	margin: 4px 0 2px 30px;
	white-space: pre-wrap;
}
.ams-cmt-like {
	font-size: 11px;
	color: var(--am-label-3);
	margin-left: 30px;
}
.ams-sheet-enter-active {
	transition: opacity 300ms var(--am-ease-page);
	.ams-sheet {
		transition: transform 340ms var(--am-ease-page);
	}
}
.ams-sheet-leave-active {
	transition: opacity 220ms var(--am-ease-page);
	.ams-sheet {
		transition: transform 260ms var(--am-ease-page);
	}
}
.ams-sheet-enter-from,
.ams-sheet-leave-to {
	opacity: 0;
	.ams-sheet {
		// 全屏面板：从下方轻微上浮，不再做居中弹窗的缩放
		transform: translateY(28px) scale(0.985);
	}
}
</style>
