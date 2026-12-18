<script setup lang="ts">
import { computed, nextTick, onActivated, onDeactivated, onMounted, onScopeDispose, ref } from "vue";
import { useRoute } from "vue-router";
import TrackList from "../components/TrackList.vue";
import CoverRow from "../components/CoverRow.vue";
import PlayAllButton from "../components/PlayAllButton.vue";
import Skeleton from "../components/Skeleton.vue";
import { ncmApi } from "../../ncm/api";
import { ncmControls } from "../../ncm/controls";
import { nativeArtistArt, mergeNativeArtistRows } from "../../ncm/artist-page";

const route = useRoute();
const ar = ref<Awaited<ReturnType<typeof ncmApi.artist>>>(null);
const head = ref<Awaited<ReturnType<typeof ncmApi.artistHeader>>>(null);
const loading = ref(true);
const allSongs = ref<Awaited<ReturnType<typeof ncmApi.artistAllSongs>>>(null);
const allAlbums = ref<Awaited<ReturnType<typeof ncmApi.artistAllAlbums>>>(null);
const intro = ref("");
const showFullIntro = ref(false);
const aboutTrigger = ref<HTMLButtonElement | null>(null);
const aboutTitle = ref<HTMLElement | null>(null);
const aboutReturn = ref(false);
let savedAboutScroll: { region: Element; top: number } | null = null;
const followed = ref(false);
const imageErrors = ref(new Set<string>());
const artistName = computed(() => ar.value?.name || head.value?.name || "");
const profile = computed(() => head.value?.profile || ar.value?.profile || "");
const art = computed(() => nativeArtistArt(head.value ?? undefined, ar.value ?? undefined, imageErrors.value));
const avatar = computed(() => art.value.avatar);
const banner = computed(() => art.value.banner);
const mode = computed(() => banner.value ? "banner" : avatar.value ? "portrait" : "neutral");
const heroImage = computed(() => banner.value || avatar.value);
const initial = computed(() => Array.from(artistName.value)[0]?.toUpperCase() || "♪");
const bio = computed(() => {
	const text = (intro.value || head.value?.bio || ar.value?.bio || "").trim();
	const split = text.indexOf("\n");
	if (split < 1) return text;
	const lead = text.slice(0, split).trim();
	const rest = text.slice(split).trim();
	return lead.length >= 8 && rest.startsWith(lead) ? rest : text;
});
const bioLong = computed(() => bio.value.length > 124 || bio.value.includes("\n"));
const songs = computed(() => mergeNativeArtistRows(allSongs.value ?? [], ar.value?.hotSongs ?? [], 300));
const albums = computed(() => {
	const reserve = ar.value?.albums ?? [];
	const original = new Map(reserve.map(row => [row.id, row]));
	return mergeNativeArtistRows(allAlbums.value ?? [], reserve, 200).map(row => {
		const known = original.get(row.id);
		return known && known !== row ? {
			...row, cover: row.cover || known.cover, sub: row.sub || known.sub,
		} : row;
	});
});
// App keys cached RouterView instances by fullPath; never observe another page's ID.
const artistId = String(route.params.id ?? "");
const entryPath = route.fullPath;
let activeScope = false, epoch = 0;
const done = { header: false, intro: false, main: false, songs: false, albums: false };

function enter() {
	if (activeScope) return;
	activeScope = true;
	const id = artistId, generation = ++epoch;
	const isCurrent = () => activeScope && epoch === generation && route.fullPath === entryPath;
	const valid = isCurrent() && /^[1-9]\d{0,19}$/.test(id);
	if (valid && done.header && done.main && !artistName.value) {
		// A previously failed KeepAlive entry only retries when the user reopens it.
		done.header = false;
		done.main = false;
	}
	loading.value = valid && (!done.header || !done.main);
	if (!valid) return;
	const settle = () => { if (isCurrent()) loading.value = !done.header || !done.main; };

	let supplementsStarted = false;
	function read<T>(field: keyof typeof done, request: () => Promise<T>, apply: (value: T) => void) {
		if (!isCurrent() || done[field]) return;
		void request().then(value => { if (isCurrent()) apply(value); }).catch(() => {}).finally(() => {
			if (!isCurrent()) return;
			done[field] = true;
			settle();
		});
	}
	const startSupplements = () => {
		if (supplementsStarted || !isCurrent()) return;
		supplementsStarted = true;
		read("songs", () => ncmApi.artistAllSongs(id, 300, isCurrent), value => { allSongs.value = value; });
		read("albums", () => ncmApi.artistAllAlbums(id, 200, isCurrent), value => { allAlbums.value = value; });
	};
	if (head.value?.name || ar.value) startSupplements();
	read("header", () => ncmApi.artistHeader(id), value => {
		head.value = value;
		if (value?.name) startSupplements();
	});
	read("intro", () => ncmApi.artistIntro(id), value => { intro.value = value; });
	read("main", () => ncmApi.artist(id, isCurrent), value => {
		if (!value) return;
		ar.value = value;
		followed.value = value.followed;
		startSupplements();
	});
}
function leave() { activeScope = false; epoch++; }
onMounted(enter);
onActivated(enter);
onDeactivated(leave);
onScopeDispose(leave);

function handleImageError(event: Event) {
	const src = (event.currentTarget as HTMLImageElement | null)?.getAttribute("src");
	if (src && (src === art.value.avatar || src === art.value.banner)) imageErrors.value.add(src);
}

function playTop() {
	if (songs.value.length) ncmControls.playSong(songs.value[0], { list: songs.value });
}

function artistScrollRegion(node: HTMLElement): Element | null {
	for (let candidate = node.parentElement; candidate; candidate = candidate.parentElement) {
		if (candidate.scrollHeight > candidate.clientHeight + 1 && /^(auto|scroll|overlay)$/.test(getComputedStyle(candidate).overflowY)) return candidate;
	}
	return document.scrollingElement;
}

async function openAbout() {
	const trigger = aboutTrigger.value;
	if (!trigger) return;
	const region = artistScrollRegion(trigger);
	savedAboutScroll = region ? { region, top: region.scrollTop } : null;
	aboutReturn.value = true;
	await nextTick();
	const target = aboutTitle.value;
	if (!target) return;
	const shortTravel = Math.abs(target.getBoundingClientRect().top - trigger.getBoundingClientRect().top) < window.innerHeight;
	const prefersMotion = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
	target.focus({ preventScroll: true });
	target.scrollIntoView({ block: "start", behavior: shortTravel && prefersMotion ? "smooth" : "instant" });
}

function returnFromAbout() {
	const trigger = aboutTrigger.value;
	if (!trigger) return;
	const old = savedAboutScroll;
	trigger.focus({ preventScroll: true });
	if (old?.region.isConnected) old.region.scrollTo({ top: old.top, behavior: "instant" });
	else trigger.scrollIntoView({ block: "nearest", behavior: "instant" });
	savedAboutScroll = null;
	aboutReturn.value = false;
}

function toggleFollow() {
	// Existing local control; this artist-art change does not add a network write.
	followed.value = !followed.value;
}
</script>

<template>
	<div class="am-view artist-view" :data-artist-art="mode" :aria-busy="loading && !artistName">
		<Skeleton v-if="loading && !artistName" kind="detail" />
		<template v-else-if="artistName">
			<div v-if="heroImage" class="artist-wash" aria-hidden="true">
				<img :key="heroImage" :src="heroImage" alt="" decoding="async" referrerpolicy="no-referrer" />
			</div>
			<header :key="artistId" class="am-artist-hero" :data-artist-art="mode">
				<div v-if="heroImage" class="artist-hero-aura" aria-hidden="true">
					<Transition name="artist-image">
						<img
							:key="'aura:' + heroImage"
							:src="heroImage"
							alt=""
							decoding="async"
							referrerpolicy="no-referrer"
							@error="handleImageError"
						/>
					</Transition>
				</div>
				<Transition name="artist-image">
					<img
						v-if="heroImage"
						:key="mode + ':' + heroImage"
						class="artist-backdrop"
						:class="{ 'artist-backdrop--portrait': mode === 'portrait' }"
						:src="heroImage"
						alt=""
						decoding="async"
						referrerpolicy="no-referrer"
						@error="handleImageError"
					/>
				</Transition>
				<div class="artist-veil" aria-hidden="true"></div>
				<div class="artist-header-info">
					<div class="artist-header-copy">
						<p class="artist-kicker"><span class="artist-kicker-line" aria-hidden="true"></span>艺人</p>
						<h1>{{ artistName }}</h1>
						<p v-if="profile" class="artist-caption">{{ profile }}</p>
						<div class="am-artist-actions">
							<PlayAllButton :on-play="playTop" :disabled="!songs.length" />
							<button class="am-follow" :class="{ on: followed }" type="button" :aria-pressed="followed" @click="toggleFollow">
								<svg v-if="followed" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
									<path d="m3.2 8.2 3.1 3.1 6.5-6.6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
								</svg>
								<svg v-else width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
									<path d="M8 3.2v9.6M3.2 8h9.6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
								</svg>
								<span>{{ followed ? "已关注" : "关注" }}</span>
							</button>
							<button v-if="bio" ref="aboutTrigger" class="artist-about-link" type="button" aria-controls="artist-about" @click="openAbout">
								<span>关于艺人</span>
								<svg class="artist-about-chevron" width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
									<path d="m4.5 3 3 3-3 3" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
								</svg>
							</button>
						</div>
					</div>
					<div v-if="mode !== 'banner'" class="artist-portrait" aria-hidden="true">
						<img v-if="avatar" :key="avatar" :src="avatar" alt="" decoding="async" referrerpolicy="no-referrer" @error="handleImageError" />
						<span v-else>{{ initial }}</span>
					</div>
				</div>
			</header>

			<section v-if="bio" class="artist-intro-block" aria-labelledby="artist-intro-label">
				<div class="artist-intro-head">
					<p id="artist-intro-label" class="artist-intro-kicker">简介</p>
					<button
						v-if="bioLong"
						class="am-intro-toggle artist-intro-toggle"
						type="button"
						aria-controls="artist-bio"
						:aria-expanded="showFullIntro"
						@click="showFullIntro = !showFullIntro"
					>
						<span>{{ showFullIntro ? "收起" : "显示全部" }}</span>
						<svg class="artist-intro-chevron" :class="{ expanded: showFullIntro }" width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
							<path d="m2.8 4.5 3.2 3.1 3.2-3.1" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
						</svg>
					</button>
				</div>
				<p id="artist-bio" class="am-artist-intro" :class="{ clamp: bioLong && !showFullIntro }">{{ bio }}</p>
			</section>

			<section v-if="songs.length" class="am-section artist-section artist-songs-section">
				<h2 class="am-row-title">热门歌曲（{{ songs.length }}）</h2>
				<TrackList :songs="songs" :show-index="false" />
			</section>
			<section v-if="albums.length" class="am-section artist-section artist-albums-section">
				<h2 class="am-row-title">专辑（{{ albums.length }}）</h2>
				<CoverRow title="" :items="albums" route-base="album" />
			</section>
			<section v-if="bio && aboutReturn" id="artist-about" class="am-section artist-about" aria-labelledby="artist-about-title">
				<h2 id="artist-about-title" ref="aboutTitle" class="am-row-title" tabindex="-1">关于 {{ artistName }}</h2>
				<p id="artist-bio-full" class="am-artist-intro">{{ bio }}</p>
				<button v-if="aboutReturn" class="artist-about-return" type="button" @click="returnFromAbout">返回艺人页头</button>
			</section>
		</template>
		<div v-else class="am-loading">暂时无法载入这位艺人</div>
	</div>
</template>

<style lang="scss" scoped>
.artist-view {
	--artist-bg: var(--am-room-art-dark, #25262c);
	--artist-fg: #ffffff;
	--artist-fg-2: rgb(255 255 255 / .8);
	--artist-fg-3: rgb(255 255 255 / .58);
	--artist-control-bg: rgb(255 255 255 / .14);
	--artist-control-bg-hover: rgb(255 255 255 / .24);
	--artist-control-active: rgb(255 255 255 / .26);
	--artist-control-border: rgb(255 255 255 / .2);
	--artist-play-bg: #ffffff;
	--artist-play-fg: #1c1c1e;
	--artist-play-shadow: 0 8px 22px rgb(0 0 0 / .2);
	--artist-sep: rgb(255 255 255 / .14);
	--artist-hover: rgb(255 255 255 / .085);
	--artist-scrim-left: linear-gradient(90deg, rgb(10 11 15 / .78) 0%, rgb(10 11 15 / .48) 30%, rgb(10 11 15 / .15) 54%, transparent 70%);
	--artist-scrim-bottom: linear-gradient(180deg, transparent 28%, rgb(10 11 15 / .26) 55%, rgb(10 11 15 / .66) 79%, rgb(10 11 15 / .9) 93%, var(--artist-bg) 100%);
	--am-label: var(--artist-fg);
	--am-label-2: var(--artist-fg-2);
	--am-label-3: var(--artist-fg-3);
	--am-sep: var(--artist-sep);
	--am-hover: var(--artist-hover);
	--am-selected-pill: rgb(255 255 255 / .16);
	--am-shadow-card: 0 12px 30px rgb(0 0 0 / .24);
	position: relative;
	isolation: isolate;
	min-width: 0;
	// The host's grid item size can stay at one viewport while its song list
	// overflows. Size this page from its contents so the backdrop follows it.
	height: max-content;
	align-self: start;
	min-height: calc(100vh - var(--am-toolbar-h, 52px));
	padding-bottom: 4px;
	color: var(--artist-fg);
	animation: am-page-in 220ms cubic-bezier(.25, .1, .25, 1);
}
.artist-view::before {
	content: "";
	position: absolute;
	z-index: -2;
	top: -18px;
	right: -40px;
	bottom: -60px;
	left: -40px;
	background-color: var(--artist-bg);
	background-image:
		radial-gradient(ellipse 76% 42% at 14% 0%, rgb(255 255 255 / .13), transparent 60%),
		linear-gradient(180deg, rgb(8 9 13 / .02) 0%, rgb(8 9 13 / .16) 34%, rgb(8 9 13 / .45) 68%, rgb(8 9 13 / .72) 100%);
	pointer-events: none;
}
:global(#amshell-root[data-theme="light"] .artist-view) {
	--artist-bg: var(--am-room-art-light, #f2f3f6);
	--artist-fg: #1d1d1f;
	--artist-fg-2: rgb(29 29 31 / .76);
	--artist-fg-3: rgb(29 29 31 / .54);
	--artist-control-bg: rgb(255 255 255 / .67);
	--artist-control-bg-hover: rgb(255 255 255 / .9);
	--artist-control-active: rgb(29 29 31 / .12);
	--artist-control-border: rgb(60 60 67 / .14);
	--artist-play-bg: #1d1d1f;
	--artist-play-fg: #ffffff;
	--artist-play-shadow: 0 8px 20px rgb(0 0 0 / .14);
	--artist-sep: rgb(60 60 67 / .15);
	--artist-hover: rgb(60 60 67 / .07);
	--artist-scrim-left: linear-gradient(90deg, rgb(247 247 250 / .9) 0%, rgb(247 247 250 / .58) 30%, rgb(247 247 250 / .17) 54%, transparent 70%);
	--artist-scrim-bottom: linear-gradient(180deg, transparent 28%, rgb(247 247 250 / .42) 55%, rgb(247 247 250 / .8) 80%, rgb(247 247 250 / .94) 94%, var(--artist-bg) 100%);
	--am-selected-pill: rgb(29 29 31 / .1);
	--am-shadow-card: 0 10px 24px rgb(32 33 37 / .11);
}
:global(#amshell-root[data-theme="light"] .artist-view::before) {
	background-image:
		radial-gradient(ellipse 76% 42% at 14% 0%, rgb(255 255 255 / .58), transparent 60%),
		linear-gradient(180deg, rgb(255 255 255 / .04) 0%, rgb(247 248 250 / .14) 34%, rgb(244 245 248 / .46) 72%, rgb(243 244 247 / .7) 100%);
}
.artist-wash {
	position: absolute;
	z-index: -1;
	inset: -18px -40px auto;
	height: min(100%, 1120px);
	overflow: hidden;
	pointer-events: none;
	-webkit-mask-image: linear-gradient(180deg, #000 12%, rgba(0,0,0,.78) 36%, rgba(0,0,0,.36) 63%, transparent);
	mask-image: linear-gradient(180deg, #000 12%, rgba(0,0,0,.78) 36%, rgba(0,0,0,.36) 63%, transparent);
	img {
		width: 100%;
		height: 100%;
		object-fit: cover;
		filter: blur(78px) saturate(1.4);
		transform: scale(1.32);
		opacity: .34;
	}
}
.am-artist-hero {
	position: relative;
	isolation: isolate;
	overflow: hidden;
	margin: -18px -40px 0;
	height: clamp(320px, 42vh, 382px);

	color: var(--artist-fg);
}
.artist-hero-aura {
	position: absolute;
	z-index: 0;
	inset: 0;
	overflow: hidden;
	pointer-events: none;
	opacity: .5;
	
	-webkit-mask-image: linear-gradient(180deg, transparent 0%, #000 24%, #000 72%, transparent 100%);
	mask-image: linear-gradient(180deg, transparent 0%, #000 24%, #000 72%, transparent 100%);
	img {
		display: block;
		width: 100%;
		height: 100%;
		object-fit: cover;
		object-position: center 38%;
		filter: blur(58px) saturate(1.1);
		transform: scale(1.2);
	}
}
:global(#amshell-root[data-theme="light"] .artist-hero-aura) { opacity: .34; }
.artist-backdrop, .artist-veil {
	position: absolute;
	inset: 0;
	width: 100%;
	height: 100%;
	pointer-events: none;
}
.artist-backdrop {
	z-index: 1;
	object-fit: cover;
	object-position: center 42%;
	filter: saturate(1.04) contrast(1.02);
	-webkit-mask-image:
		linear-gradient(90deg, transparent 0%, rgb(0 0 0 / .9) 9%, #000 22%, #000 80%, rgb(0 0 0 / .86) 92%, transparent 100%),
		linear-gradient(180deg, transparent 0%, rgb(0 0 0 / .78) 10%, #000 26%, #000 64%, rgb(0 0 0 / .86) 82%, transparent 100%);
	-webkit-mask-composite: source-in;
	mask-image:
		linear-gradient(90deg, transparent 0%, rgb(0 0 0 / .9) 9%, #000 22%, #000 80%, rgb(0 0 0 / .86) 92%, transparent 100%),
		linear-gradient(180deg, transparent 0%, rgb(0 0 0 / .78) 10%, #000 26%, #000 64%, rgb(0 0 0 / .86) 82%, transparent 100%);
	mask-composite: intersect;
}
.artist-backdrop--portrait {
	inset: -8% 2% auto auto;
	width: min(54%, 520px);
	min-width: 300px;
	height: 122%;
	object-fit: cover;
	object-position: center 34%;
	filter: blur(28px) saturate(.92);
	opacity: .42;
	transform: scale(1.03);
	-webkit-mask-image: radial-gradient(ellipse 68% 62% at 58% 44%, #000 0%, rgb(0 0 0 / .82) 46%, transparent 100%);
	mask-image: radial-gradient(ellipse 68% 62% at 58% 44%, #000 0%, rgb(0 0 0 / .82) 46%, transparent 100%);
}
.artist-veil {
	z-index: 2;
	background: var(--artist-scrim-left), var(--artist-scrim-bottom);
	-webkit-mask-image: linear-gradient(#000 64%, rgba(0,0,0,.73) 79%, transparent 100%);
	mask-image: linear-gradient(#000 64%, rgba(0,0,0,.73) 79%, transparent 100%);
}
.artist-header-info {
	position: relative;
	z-index: 3;
	display: flex;
	align-items: flex-end;
	justify-content: space-between;
	gap: clamp(18px, 3vw, 34px);
	min-width: 0;
	width: 100%;
	height: 100%;
	padding: clamp(26px, 4.8vh, 52px) 40px clamp(24px, 3.4vh, 32px);
}
.artist-header-copy {
	min-width: 0;
	max-width: min(780px, 82%);
	[data-artist-art="portrait"] & { max-width: min(720px, calc(100% - 208px)); }
}
.artist-kicker {
	display: inline-flex;
	align-items: center;
	gap: 8px;
	margin: 0 0 11px;
	color: var(--artist-fg-2);
	font-size: 12px;
	font-weight: 700;
	letter-spacing: .15em;
	text-transform: uppercase;
}
.artist-kicker-line {
	width: 18px;
	height: 1px;
	background: currentColor;
	opacity: .65;
}
.artist-header-copy h1 {
	margin: 0;
	color: var(--artist-fg);
	font-size: clamp(40px, 5.2vw, 64px);
	font-weight: 760;
	letter-spacing: -.045em;
	line-height: 1.08;
	overflow-wrap: anywhere;
	text-wrap: balance;
	display: -webkit-box;
	-webkit-box-orient: vertical;
	-webkit-line-clamp: 2;
	overflow: hidden;
	text-shadow: 0 2px 26px rgb(0 0 0 / .18);
}
.artist-view[data-artist-art="portrait"] .artist-header-copy h1,
.artist-view[data-artist-art="neutral"] .artist-header-copy h1 { text-shadow: none; }
:global(#amshell-root[data-theme="light"] .artist-header-copy h1) { text-shadow: none; }
.artist-caption {
	margin: 11px 0 0;
	max-width: 620px;
	color: var(--artist-fg-2);
	font-size: 14px;
	font-weight: 500;
	line-height: 1.42;
	overflow-wrap: anywhere;
}
.am-artist-actions {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 10px;
	margin: 18px 0 0;
	:deep(.am-playall) { margin: 0; gap: 10px; }
	:deep(.am-playall .pill) {
		height: 36px;
		padding: 0 18px;
		font-size: 13px;
		font-weight: 650;
		transition: transform 120ms var(--am-ease-hover), background-color 170ms ease, filter 150ms ease;
	}
	:deep(.am-playall .pill.play) {
		background: var(--artist-play-bg);
		color: var(--artist-play-fg);
		box-shadow: var(--artist-play-shadow);
		&:hover { filter: brightness(.95); }
	}
	:deep(button:focus-visible) { outline: 2px solid var(--am-accent); outline-offset: 2px; }
}
.am-follow, .artist-about-link {
	display: inline-flex;
	align-items: center;
	justify-content: center;
	gap: 6px;
	height: 36px;
	padding: 0 16px;
	border: 1px solid var(--artist-control-border);
	border-radius: 999px;
	color: var(--artist-fg);
	background: var(--artist-control-bg);
	-webkit-backdrop-filter: blur(16px) saturate(125%);
	backdrop-filter: blur(16px) saturate(125%);
	font-size: 13px;
	font-weight: 650;
	white-space: nowrap;
	cursor: pointer;
	transition: transform 120ms var(--am-ease-hover), background-color 170ms ease, border-color 170ms ease, color 150ms ease;
	&:hover { background: var(--artist-control-bg-hover); }
	&:active { transform: scale(.96); }
	&:focus-visible { outline: 2px solid var(--am-accent); outline-offset: 2px; }
}
.am-follow {
	&.on { background: var(--artist-control-active); border-color: var(--artist-control-border); }
	svg { flex: 0 0 auto; opacity: .9; }
}
.artist-about-link {
	padding-inline: 14px 12px;
	.artist-about-chevron { opacity: .68; transition: transform 160ms var(--am-ease-hover); }
	&:hover .artist-about-chevron { transform: translateX(2px); }
}
.artist-portrait {
	position: relative;
	flex: 0 0 auto;
	display: grid;
	place-items: center;
	width: clamp(132px, 18vw, 188px);
	aspect-ratio: 1;
	margin: 0 4px 2px 0;
	border-radius: 50%;
	color: var(--artist-fg);
	font-size: clamp(42px, 6vw, 64px);
	font-weight: 720;
	background: transparent;
	img {
		display: block;
		width: 100%;
		height: 100%;
		object-fit: cover;
		border-radius: 50%;
		-webkit-mask-image: radial-gradient(circle closest-side at 50% 50%, #000 56%, rgb(0 0 0 / .94) 70%, rgb(0 0 0 / .54) 86%, transparent 100%);
		mask-image: radial-gradient(circle closest-side at 50% 50%, #000 56%, rgb(0 0 0 / .94) 70%, rgb(0 0 0 / .54) 86%, transparent 100%);
		filter: drop-shadow(0 16px 30px rgb(0 0 0 / .24));
	}
	span {
		display: grid;
		place-items: center;
		width: 100%;
		height: 100%;
		border-radius: 50%;
		background: var(--artist-control-bg);
		border: 1px solid var(--artist-control-border);
	}
}
.artist-intro-block {
	position: relative;
	z-index: 1;
	max-width: 800px;
	margin: 6px 0 26px;
}
.artist-intro-head {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 12px;
	margin-bottom: 7px;
}
.artist-intro-kicker {
	margin: 0;
	color: var(--artist-fg-3);
	font-size: 11px;
	font-weight: 700;
	letter-spacing: .13em;
	text-transform: uppercase;
}
.am-intro-toggle {
	display: inline-flex;
	align-items: center;
	gap: 4px;
	min-height: 26px;
	padding: 0 8px;
	border-radius: 999px;
	color: var(--artist-fg-2);
	background: transparent;
	font-size: 12px;
	font-weight: 650;
	cursor: pointer;
	transition: background-color 150ms ease, color 150ms ease, transform 120ms var(--am-ease-hover);
	&:hover { color: var(--artist-fg); background: var(--artist-hover); }
	&:active { transform: scale(.97); }
	&:focus-visible { outline: 2px solid var(--am-accent); outline-offset: 2px; }
}
.artist-intro-chevron { transition: transform 180ms var(--am-ease-hover); &.expanded { transform: rotate(180deg); } }
.am-artist-intro {
	margin: 0;
	color: var(--artist-fg-2);
	font-size: 15px;
	font-weight: 450;
	line-height: 1.62;
	overflow-wrap: anywhere;
	white-space: pre-line;
	&.clamp { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
}
.artist-section { margin: 0 0 32px; }
.artist-section > .am-row-title {
	display: flex;
	align-items: center;
	gap: 12px;
	margin: 0 0 13px;
	color: var(--artist-fg);
	font-size: 18px;
	font-weight: 700;
	letter-spacing: -.015em;
	&::after { content: ""; flex: 1; height: 1px; background: linear-gradient(90deg, var(--artist-sep), transparent); }
}
.artist-songs-section {
	margin-top: 8px;
	:deep(.ams-tracks) { margin: 0; }
	:deep(.ams-tracks-head) { padding-top: 3px; border-bottom-color: var(--artist-sep); color: var(--artist-fg-3); }
	:deep(.ams-track:not(:last-of-type)) { border-bottom-color: var(--artist-sep); }
}
.artist-albums-section {
	margin-top: 4px;
	:deep(.ams-coverrow) { margin: 0; }
}
.artist-about {
	max-width: 760px;
	margin: 4px 0 0;
	padding-top: 24px;
	border-top: 1px solid var(--artist-sep);
	> .am-row-title {
		margin-bottom: 12px;
		font-size: 20px;
		letter-spacing: -.01em;
		&::after { display: none; }
	}
	> .am-artist-intro { font-size: 15px; line-height: 1.65; }
	h2:focus-visible { outline: 2px solid var(--am-accent); outline-offset: 4px; border-radius: 2px; }
}
.artist-about-return {
	display: inline-flex;
	align-items: center;
	height: 30px;
	margin-top: 13px;
	padding: 0 13px;
	border: 1px solid var(--artist-control-border);
	border-radius: 999px;
	background: var(--artist-control-bg);
	color: var(--artist-fg-2);
	font-size: 12px;
	font-weight: 650;
	cursor: pointer;
	transition: background-color 160ms ease, color 160ms ease, transform 120ms var(--am-ease-hover);
	&:hover { background: var(--artist-control-bg-hover); color: var(--artist-fg); }
	&:active { transform: scale(.97); }
	&:focus-visible { outline: 2px solid var(--am-accent); outline-offset: 2px; }
}
.artist-image-enter-active { transition: opacity 480ms cubic-bezier(.22, .62, .25, 1); }
.artist-image-leave-active { transition: opacity 260ms ease; }
.artist-image-enter-from, .artist-image-leave-to { opacity: 0; }
@media (max-width: 720px) {
	.am-artist-hero { height: 286px; }
	.artist-header-info { height: 100%; padding: 30px 24px 24px; gap: 12px; }
	.artist-header-copy,
	.artist-view[data-artist-art="portrait"] .artist-header-copy { max-width: 100%; }
	.artist-header-copy h1 { font-size: clamp(34px, 10.5vw, 48px); }
	.artist-caption { font-size: 12.5px; margin-top: 8px; }
	.am-artist-actions { margin-top: 16px; gap: 8px; }
	.am-follow, .artist-about-link { height: 34px; padding-inline: 13px; font-size: 12.5px; }
	:deep(.am-playall .pill) { height: 34px; padding-inline: 15px; font-size: 12.5px; }
	.artist-portrait { position: absolute; top: 22px; right: 22px; width: 80px; margin: 0; font-size: 30px; }
	.artist-backdrop--portrait { min-width: 240px; top: -6%; right: -4%; width: 72%; height: 112%; }
	.artist-intro-block { margin: -2px 0 16px; }
	.artist-intro-head { margin-bottom: 5px; }
	.am-artist-intro { font-size: 14px; line-height: 1.55; }
	.artist-section { margin-bottom: 24px; }
	.artist-section > .am-row-title { font-size: 16px; margin-bottom: 10px; }
	.artist-songs-section :deep(.ams-tracks-head .h-album),
	.artist-songs-section :deep(.ams-track .album) { display: none; }
	.artist-songs-section :deep(.ams-tracks-head),
	.artist-songs-section :deep(.ams-track) { gap: 8px; padding-inline: 8px; }
	.artist-songs-section :deep(.h-title) { min-width: 0; }
}
@media (max-width: 480px) {
	.am-artist-hero { height: 268px; }
	.artist-header-info { height: 100%; padding: 26px 20px 22px; }
	.artist-portrait { top: 18px; right: 18px; width: 72px; }
	.artist-about { padding-top: 20px; }
}
@media (prefers-reduced-motion: reduce) {
	.artist-view { animation: none; }
	.artist-image-enter-active, .artist-image-leave-active,
	.am-follow, .artist-about-link, .am-intro-toggle, .artist-about-return,
	.artist-about-chevron, .artist-intro-chevron { transition: none; }
}
</style>
