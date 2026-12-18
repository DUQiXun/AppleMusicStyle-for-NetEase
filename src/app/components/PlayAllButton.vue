<script setup lang="ts">
// Apple Music 歌单头按钮组（2026-10-27 用户裁定：圆形钮整体不要，
// 改 iOS/iPad 版 Apple Music 的胶囊带文字形态——白底「▶ 播放」+ 灰底「随机播放」）
const props = defineProps<{
	onPlay: () => void;
	onShuffle?: () => void;
	/** 无歌时置灰，避免空点 */
	disabled?: boolean;
	/** 传入后额外显示「⋯」更多按钮（真功能回调，不传则不渲染） */
	onMore?: () => void;
}>();
</script>

<template>
	<div class="am-playall">
		<button
			class="pill play"
			title="播放"
			aria-label="播放"
			:disabled="props.disabled"
			@click="props.onPlay"
		>
			<svg width="13" height="13" viewBox="0 0 16 16"><path d="M5 3.2 L12.8 8 L5 12.8 Z" fill="currentColor" /></svg>
			<span>播放</span>
		</button>
		<button
			v-if="props.onShuffle"
			class="pill shuffle"
			title="随机播放全部"
			aria-label="随机播放全部"
			:disabled="props.disabled"
			@click="props.onShuffle"
		>
			<svg width="14" height="14" viewBox="0 0 16 16" fill="none">
				<path d="M2.5 4 H5 L11 12 H13.5 M2.5 12 H5 L11 4 H13.5 M11.8 2.2 L13.7 4 L11.8 5.8 M11.8 10.2 L13.7 12 L11.8 13.8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
			</svg>
			<span>随机播放</span>
		</button>
		<button
			v-if="props.onMore"
			class="pill more"
			title="更多"
			aria-label="更多"
			@click="props.onMore"
		>
			<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
				<circle cx="3.5" cy="8" r="1.4" /><circle cx="8" cy="8" r="1.4" /><circle cx="12.5" cy="8" r="1.4" />
			</svg>
		</button>
	</div>
</template>

<style lang="scss" scoped>
.am-playall {
	display: flex;
	align-items: center;
	gap: 10px;
	margin: 4px 0 14px;
}
.pill {
	display: inline-flex;
	align-items: center;
	gap: 6px;
	height: 30px;
	padding: 0 16px;
	border-radius: 999px;
	font-size: 13px;
	font-weight: 600;
	transition: transform 120ms var(--am-ease-hover), background 150ms, filter 150ms;
	&:active { transform: scale(0.96); }
	&:focus-visible {
		outline: 2px solid var(--am-accent);
		outline-offset: 2px;
	}
	&:disabled {
		opacity: 0.4;
		cursor: default;
		pointer-events: none;
	}
	&.play {
		// Apple Music：播放胶囊 = 白底黑字，深浅模式同色（官方真机形态）
		background: #ffffff;
		color: #1c1c1e;
		svg { margin-left: -2px; }
		&:hover { filter: brightness(0.92); }
	}
	&.shuffle {
		background: var(--am-selected-pill);
		color: var(--am-label);
		&:hover { background: var(--am-hover); }
	}
	&.more {
		background: var(--am-selected-pill);
		color: var(--am-label);
		padding: 0 10px;
		&:hover { background: var(--am-hover); }
	}
}
</style>
