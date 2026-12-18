<script setup lang="ts">
// 骨架屏（Tahoe 内容优先原则：加载中给结构占位，禁止报错白块/纯文字）
defineProps<{ rows?: number; kind?: "card" | "list" | "detail" }>();
</script>

<template>
	<div v-if="kind === 'detail'" class="am-skel detail">
		<div class="sk block cover sk-anim"></div>
		<div class="col">
			<div class="sk line w40 sk-anim"></div>
			<div class="sk line w70 sk-anim"></div>
			<div class="sk line w30 sk-anim"></div>
		</div>
	</div>
	<div v-else-if="kind === 'list'" class="am-skel list">
		<div v-for="i in rows ?? 6" :key="i" class="sk row sk-anim"></div>
	</div>
	<div v-else class="am-skel cards">
		<div v-for="i in rows ?? 6" :key="i" class="sk block card sk-anim"></div>
	</div>
</template>

<style lang="scss" scoped>
.sk {
	background: var(--am-skel, var(--am-selected-pill));
	border-radius: 8px;
}
.sk-anim {
	animation: am-skel-pulse 1.4s ease-in-out infinite;
	@keyframes am-skel-pulse {
		0%, 100% { opacity: 1; }
		50% { opacity: 0.45; }
	}
}
.cards {
	display: flex;
	flex-wrap: wrap;
	gap: 20px;
	overflow: hidden;
}
// 【BUGS B10】.list 原来是横排 flex，而 .row 又是 width:100%，
// 6 行并排 = 600% 宽，被 overflow:hidden 裁掉 → 表现为「右边被截断、无法横滑」。
// 列表骨架屏必须纵向堆叠。
.list {
	display: flex;
	flex-direction: column;
	gap: 8px;
	width: 100%;
	overflow: hidden;
}
.card, .row {
	flex: 0 0 auto;
	width: 185px;
	height: 185px;
	border-radius: var(--am-card-radius);
}
.row {
	width: 100%;
	height: 44px;
	border-radius: 8px;
}
.detail {
	display: flex;
	gap: 24px;
	padding: 20px 0 24px;
	.block.cover {
		width: 200px;
		height: 200px;
		border-radius: var(--am-card-radius);
	}
	.col {
		display: flex;
		flex-direction: column;
		justify-content: flex-end;
		gap: 10px;
		flex: 1;
	}
	.line { height: 18px; }
	.w40 { width: 40%; }
	.w70 { width: 70%; }
	.w30 { width: 30%; }
}
</style>
