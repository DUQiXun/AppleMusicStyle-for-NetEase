<script setup lang="ts">
// Windows 窗口控制（右上角，Windows 惯例顺序：最小化/最大化/关闭）。
// 命令证据：amui/.ncm-unpacked pub/hybrid/app.chunk*.js ——
//   Nt.call("winhelper.showWindow","minimize"|"maximize"|"restore"|"hide")
//   原生 close() 即 "hide"（隐藏到托盘），最大化/还原成对切换。
import { onMounted, onUnmounted, ref } from "vue";
import { winControl, winGetPosition, winSubscribeStatus } from "../ui";

// 最大化状态不再用本地 ref 猜（BUGS A6）：
// 旧实现是 `maximized.value = !maximized.value`，原生失败或用户用系统快捷键时图标就错了。
// 现在以 winhelper.getWindowPosition 的真实尺寸为准，状态订阅 + 2s 轮询兼做兜底。
const maximized = ref(false);
let pollTimer: number | undefined;

async function refreshMax() {
	const p = await winGetPosition();
	if (!p) return;
	// 最小化时 x/y = -32000，此时尺寸不可信，跳过
	if (p.x <= -30000) return;
	const aw = window.screen?.availWidth ?? 0;
	const ah = window.screen?.availHeight ?? 0;
	if (aw > 0 && ah > 0) {
		maximized.value = p.width >= aw - 4 && p.height >= ah - 4;
	}
}

function toggleMax() {
	winControl(maximized.value ? "restore" : "maximize");
	// 原生是异步的，稍后再读真实状态，不要本地取反
	window.setTimeout(refreshMax, 120);
	window.setTimeout(refreshMax, 420);
}

onMounted(() => {
	refreshMax();
	winSubscribeStatus((s) => {
		const st = String(s?.status ?? "").toLowerCase();
		if (st.includes("max")) maximized.value = true;
		else if (st.includes("normal") || st.includes("restore")) maximized.value = false;
	});
	pollTimer = window.setInterval(refreshMax, 2000);
});
onUnmounted(() => {
	if (pollTimer) window.clearInterval(pollTimer);
});
</script>

<template>
	<div class="ams-winctl">
		<button class="wc" title="最小化" @click="winControl('minimize')">
			<svg width="10" height="10" viewBox="0 0 10 10"><path d="M0 5 H10" stroke="currentColor" stroke-width="1" /></svg>
		</button>
		<button class="wc" :title="maximized ? '向下还原' : '最大化'" @click="toggleMax">
			<svg v-if="!maximized" width="10" height="10" viewBox="0 0 10 10"><rect x="0.5" y="0.5" width="9" height="9" stroke="currentColor" stroke-width="1" fill="none" /></svg>
			<svg v-else width="10" height="10" viewBox="0 0 10 10">
				<rect x="0.5" y="2.5" width="7" height="7" stroke="currentColor" stroke-width="1" fill="none" />
				<path d="M2.5 2.5 V0.5 H9.5 V7.5 H7.5" stroke="currentColor" stroke-width="1" fill="none" />
			</svg>
		</button>
		<button class="wc close" title="关闭" @click="winControl('hide')">
			<svg width="10" height="10" viewBox="0 0 10 10"><path d="M0 0 L10 10 M10 0 L0 10" stroke="currentColor" stroke-width="1" /></svg>
		</button>
	</div>
</template>

<style lang="scss" scoped>
.ams-winctl {
	display: flex;
	align-items: center;
	height: 100%;
}
.wc {
	width: 44px;
	height: var(--am-toolbar-h);
	display: flex;
	align-items: center;
	justify-content: center;
	color: var(--am-label);
	border-radius: 0;
	transition: background 120ms var(--am-ease-hover);
	&:hover { background: var(--am-hover); }
	&.close:hover { background: #e81123; color: #fff; }
}
</style>
