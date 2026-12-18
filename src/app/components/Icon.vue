<script setup lang="ts">
import { computed } from "vue";
import {
  AudioLines, BookOpenText, CheckCircle2, ChevronDown, ChevronLeft, CircleHelp, CirclePlay,
  Clock3, CloudDownload, Ellipsis, Grid2x2, House, Layers3, List, ListMusic, MessageCircle, Mic2,
  PanelLeft, Pause, Play, Plus, Radio, Repeat, Repeat1, Search, Settings, Shuffle,
  SkipBack, SkipForward, Star, UserCircle, Volume2, VolumeX, X,
} from "lucide-vue-next";

const props = defineProps<{ name: string; size?: number }>();
const icons: Record<string, typeof Search> = {
  search: Search, sidebar: PanelLeft, back: ChevronLeft, home: House, new: Grid2x2,
  radio: Radio, recently: Clock3, artist: Mic2, artists: Mic2, albums: Layers3,
  songs: ListMusic, made: Star, playlist: ListMusic, heart: Star, heartFill: Star,
  lyrics: BookOpenText, queue: List, shuffle: Shuffle, prev: SkipBack, next: SkipForward,
  play: Play, pause: Pause, repeat: Repeat, repeatOne: Repeat1, volume: Volume2,
  volumeMute: VolumeX, comment: MessageCircle, chevron: ChevronDown, chev: ChevronDown,
  star: Star, user: UserCircle, gear: Settings, close: X, more: Ellipsis,
  download: CloudDownload, downloaded: CheckCircle2, plus: Plus, playCircle: CirclePlay,
  "waveform": AudioLines,
};
const glyph = computed(() => icons[props.name] ?? CircleHelp);
const px = computed(() => `${props.size ?? 16}px`);
const filled = computed(() => ["play", "pause", "made", "star", "heartFill"].includes(props.name));
</script>

<template>
  <span class="am-sf-icon" :style="{ width: px, height: px }" aria-hidden="true">
    <component :is="glyph" :size="props.size ?? 16" :fill="filled ? 'currentColor' : 'none'" :stroke-width="1.8" />
  </span>
</template>

<style lang="scss">
.am-sf-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  line-height: 0;
  svg { width: 100%; height: 100%; display: block; }
}
</style>
