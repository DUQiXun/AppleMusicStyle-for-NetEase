import {
	setAnimatedArtworkProvider,
	type AnimatedArtworkProvider,
	type ArtworkSource,
	type ArtworkTrack,
} from "./provider";

const ARTWORK_API = "https://artwork.m8tec.top";
const ITUNES_SEARCH = "https://itunes.apple.com/search";
const ITUNES_LOOKUP = "https://itunes.apple.com/lookup";
const OP_MATCH_API = "https://music.op.wiki/api/v1/collections/match";
const HLS_MIME = "application/vnd.apple.mpegurl";
const FETCH_TIMEOUT_MS = 3500;
const LOOKUP_BUDGET_MS = 9000;
const MAX_REQUESTS = 9;
const POSITIVE_TTL_MS = 6 * 60 * 60 * 1000;
const NEGATIVE_TTL_MS = 15 * 60 * 1000;
const MAX_TRACK_CACHE = 400;
const MAX_ALBUM_CACHE = 300;

type CacheEntry = { source: ArtworkSource | null; until: number };
type AlbumCacheEntry = { albumTitle: string; source: ArtworkSource; until: number };
type ItunesItem = {
	collectionName?: string;
	artistName?: string;
	collectionViewUrl?: string;
	trackName?: string;
};
type ArtworkResponse = {
	url?: unknown;
	artist?: unknown;
	album?: unknown;
};
type NeteaseMatchCandidate = {
	id?: unknown;
	song?: unknown;
	singer?: unknown;
	score?: unknown;
};
type FetchOutcome<T> =
	| { kind: "ok"; data: T }
	| { kind: "miss" }
	| { kind: "transient" }
	| { kind: "aborted" };
type LookupContext = {
	signal: AbortSignal;
	deadline: number;
	requests: number;
	transient: boolean;
	retryable?: boolean;
	retryBlocked?: boolean;
};
type ArtistCheck = (returned: string) => boolean;

const cache = new Map<string, CacheEntry>();
const albumCache = new Map<string, AlbumCacheEntry>();
type LookupResult = { source: ArtworkSource | null; retryable: boolean };
type Pending = {
	controller: AbortController;
	result: Promise<LookupResult>;
	listeners: number;
};
const inFlight = new Map<string, Pending>();

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
	if (map.has(key)) map.delete(key);
	map.set(key, value);
	while (map.size > limit) {
		const oldest = map.keys().next().value;
		if (oldest === undefined) break;
		map.delete(oldest);
	}
}

function foldText(value: unknown): string {
	return String(value ?? "")
		.normalize("NFKD")
		.replace(/\p{M}/gu, "")
		.toLowerCase();
}

function normalize(value: unknown): string {
	return foldText(value).replace(/[\p{P}\p{Z}\p{S}]/gu, "");
}

// Album comparison keeps real edition/version words (deluxe, live, Taylor's Version,
// Drumless, anniversary, etc.) while ignoring punctuation and generic packaging words.
function albumTitleKey(value: unknown): string {
	const text = foldText(value).trim();
	if (!text) return "";
	const withoutReleaseType = text
		.replace(/\s*[-–—]\s*(?:single|ep)\s*$/i, "")
		.replace(/\s*[\(\[]\s*(?:single|ep)\s*[\)\]]\s*$/i, "");
	let words = withoutReleaseType
		.replace(/['’`]/g, "")
		.replace(/&/g, " and ")
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim()
		.split(/\s+/)
		.filter(Boolean);
	if (words.length >= 2 && words[words.length - 2] === "album" && words[words.length - 1] === "version") {
		words = words.slice(0, -2);
	}
	words = words.filter((word) => word !== "edition" && word !== "version");
	return words.join("") || normalize(value);
}

function albumTitleMatches(left: unknown, right: unknown): boolean {
	const a = normalize(left);
	const b = normalize(right);
	if (!a || !b) return false;
	return a === b || albumTitleKey(left) === albumTitleKey(right);
}

function songTitleKey(value: unknown): string {
	return foldText(value)
		.replace(/\s*[\(\[]\s*(?:feat(?:uring)?|ft)\.?\s+[^)\]]*[\)\]]/gi, " ")
		.replace(/\s*[-–—]\s*(?:feat(?:uring)?|ft)\.?\s+.*$/i, " ")
		.replace(/['’`]/g, "")
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim()
		.split(/\s+/)
		.filter(Boolean)
		.join("");
}

function songTitleMatches(left: unknown, right: unknown): boolean {
	const a = songTitleKey(left);
	const b = songTitleKey(right);
	return !!a && !!b && a === b;
}

function artistParts(value: unknown): string[] {
	const parts = foldText(value)
		.replace(/['’`]/g, "")
		.replace(/\b(?:feat(?:uring)?|ft)\.?/g, ",")
		.replace(/\bwith\b/g, ",")
		.replace(/[&＆+＋,，、;；/／×]/g, ",")
		.replace(/\s+(?:and|x)\s+/g, ",")
		.split(",")
		.map((part) => normalize(part))
		.filter(Boolean);
	return [...new Set(parts)].sort();
}

function sameParts(a: readonly string[], b: readonly string[]): boolean {
	return a.length > 0 && a.length === b.length && a.every((part, index) => part === b[index]);
}

function artistMatchesExact(expected: unknown, returned: unknown): boolean {
	return sameParts(artistParts(expected), artistParts(returned));
}

function artistMatchesPrimary(fullArtist: unknown, primary: unknown, returned: unknown): boolean {
	const full = artistParts(fullArtist);
	const main = artistParts(primary);
	const actual = artistParts(returned);
	if (!full.length || !main.length || !actual.length) return false;
	if (!main.every((part) => actual.includes(part))) return false;
	return actual.every((part) => full.includes(part));
}

function artistsCompatible(expected: unknown, returned: unknown): boolean {
	const a = artistParts(expected);
	const b = artistParts(returned);
	if (!a.length || !b.length) return false;
	return a.every((part) => b.includes(part)) || b.every((part) => a.includes(part));
}

function primaryArtistCandidates(artist: string): string[] {
	const full = artist.trim();
	if (!full) return [];
	let base = full;
	const featured = /^(.*?)\s*(?:[-–—(\[{]\s*)?(?:feat(?:uring)?|ft)\.?\s+/i.exec(base);
	if (featured && featured[1].trim()) base = featured[1].trim();
	const separators = /[,，、;；]/;
	// Commas/ampersands inside a legal group name (for example Earth, Wind & Fire or
	// Peter, Paul and Mary) are kept together. Only clear multi-artist forms are tried.
	const protectedGroup = /[&＆]|\s(?:and|x)\s/i;
	if (separators.test(base) && !protectedGroup.test(base)) {
		base = base.split(separators)[0].trim();
	}
	base = base.replace(/[\s(\[{]+$/g, "").trim();
	if (!base || normalize(base) === normalize(full)) return [];
	return [base];
}

function approvedHlsUrl(value: unknown): string | null {
	if (typeof value !== "string" || value.length > 2048 || /[\\\u0000-\u001f\u007f]/.test(value)) return null;
	try {
		const url = new URL(value);
		if (url.protocol !== "https:" || url.origin !== "https://mvod.itunes.apple.com" ||
			url.username || url.password) return null;
		return url.href;
	} catch {
		return null;
	}
}

function approvedAppleAlbumUrl(value: unknown): string | null {
	if (typeof value !== "string" || value.length > 2048 || /[\\\u0000-\u001f\u007f]/.test(value)) return null;
	try {
		const url = new URL(value.trim());
		if (url.protocol !== "https:" || url.origin !== "https://music.apple.com" ||
			url.username || url.password || /%2f|%5c/i.test(url.pathname)) return null;
		if (!/^\/[a-z]{2}\/album\/(?:[^/]+\/)?[1-9]\d{0,29}\/?$/i.test(url.pathname)) return null;
		return url.href;
	} catch {
		return null;
	}
}

async function requestJson<T>(
	ctx: LookupContext,
	url: string,
	init: RequestInit,
): Promise<FetchOutcome<T>> {
	if (ctx.signal.aborted) return { kind: "aborted" };
	const now = Date.now();
	if (ctx.requests >= MAX_REQUESTS || now >= ctx.deadline) {
		ctx.transient = true;
		return { kind: "transient" };
	}
	ctx.requests++;
	const timeoutMs = Math.max(1, Math.min(FETCH_TIMEOUT_MS, ctx.deadline - now));
	const controller = new AbortController();
	const abort = () => controller.abort();
	ctx.signal.addEventListener("abort", abort, { once: true });
	const timer = window.setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetch(url, {
			...init,
			signal: controller.signal,
			credentials: "omit", redirect: "error",
			referrerPolicy: "no-referrer",
		});
		if (ctx.signal.aborted) return { kind: "aborted" };
		if (response.status === 204 || response.status === 400 || response.status === 404 ||
			response.status === 410 || response.status === 422) return { kind: "miss" };
		if (!response.ok) {
			ctx.transient = true;
			if (response.status === 408 || (response.status >= 500 && response.status < 600)) {
				ctx.retryable = true;
			} else {
				// In particular, do not amplify 401/403/429 or ignore a Retry-After.
				ctx.retryBlocked = true;
			}
			if (response.headers?.get("retry-after")) ctx.retryBlocked = true;
			return { kind: "transient" };
		}
		try {
			return { kind: "ok", data: (await response.json()) as T };
		} catch {
			if (ctx.signal.aborted) return { kind: "aborted" };
			ctx.transient = true;
			return { kind: "transient" };
		}
	} catch {
		if (ctx.signal.aborted) return { kind: "aborted" };
		ctx.transient = true;
		ctx.retryable = true;
		return { kind: "transient" };
	} finally {
		window.clearTimeout(timer);
		ctx.signal.removeEventListener("abort", abort);
	}
}

function hlsSource(
	data: ArtworkResponse | null,
	album: string,
	artistCheck: ArtistCheck,
): ArtworkSource | null {
	if (!data) return null;
	const url = approvedHlsUrl(data.url);
	if (!url) return null;
	const returnedArtist = typeof data.artist === "string" ? data.artist.trim() : "";
	const returnedAlbum = typeof data.album === "string" ? data.album.trim() : "";
	if (!returnedAlbum || (album && !albumTitleMatches(returnedAlbum, album))) return null;
	if (!returnedArtist || !artistCheck(returnedArtist)) return null;
	return { url, mimeType: HLS_MIME, match: "catalog" };
}

async function searchArtworkByMetadata(
	artist: string,
	album: string,
	ctx: LookupContext,
	artistCheck: ArtistCheck,
): Promise<ArtworkSource | null> {
	const query = new URLSearchParams({ artist, album });
	const outcome = await requestJson<ArtworkResponse>(
		ctx,
		`${ARTWORK_API}/api/v1/artwork/search?${query}`,
		{ method: "GET" },
	);
	return outcome.kind === "ok" ? hlsSource(outcome.data, album, artistCheck) : null;
}

async function findItunesAlbumUrl(
	artistQuery: string,
	album: string,
	fullArtist: string,
	primary: string,
	ctx: LookupContext,
): Promise<string | null> {
	const artistCheck: ArtistCheck = primary
		? (returned) => artistMatchesPrimary(fullArtist, primary, returned)
		: (returned) => artistMatchesExact(fullArtist, returned);
	const query = new URLSearchParams({
		term: `${artistQuery} ${album}`.trim(),
		entity: "album",
		country: "us",
		limit: "12",
	});
	const outcome = await requestJson<{ results?: ItunesItem[] }>(
		ctx,
		`${ITUNES_SEARCH}?${query}`,
		{ method: "GET" },
	);
	const results = outcome.kind === "ok" ? outcome.data?.results : undefined;
	if (!Array.isArray(results)) return null;
	let best: string | null = null;
	let bestScore = 0;
	for (const candidate of results) {
		if (!candidate || typeof candidate.collectionName !== "string" ||
			typeof candidate.artistName !== "string") continue;
		if (!albumTitleMatches(candidate.collectionName, album)) continue;
		if (!artistCheck(candidate.artistName)) continue;
		const albumUrl = approvedAppleAlbumUrl(candidate.collectionViewUrl);
		if (!albumUrl) continue;
		const score = (normalize(candidate.collectionName) === normalize(album) ? 100 : 80) +
			(artistMatchesExact(artistQuery, candidate.artistName) ? 40 : 20);
		if (score > bestScore) {
			bestScore = score;
			best = albumUrl;
		}
	}
	return best;
}

async function artworkByAlbumUrl(
	albumUrl: string,
	album: string,
	artistCheck: ArtistCheck,
	ctx: LookupContext,
): Promise<ArtworkSource | null> {
	const safeUrl = approvedAppleAlbumUrl(albumUrl);
	if (!safeUrl) return null;
	const query = new URLSearchParams({ url: safeUrl });
	const outcome = await requestJson<ArtworkResponse>(
		ctx,
		`${ARTWORK_API}/api/v1/artwork/url?${query}`,
		{ method: "GET" },
	);
	return outcome.kind === "ok" ? hlsSource(outcome.data, album, artistCheck) : null;
}

async function lookupAlbumPaths(
	artist: string,
	album: string,
	ctx: LookupContext,
): Promise<ArtworkSource | null> {
	const variants: Array<{ query: string; primary: string; check: ArtistCheck }> = [{
		query: artist,
		primary: "",
		check: (returned) => artistMatchesExact(artist, returned),
	}];
	const primary = primaryArtistCandidates(artist)[0];
	if (primary) {
		variants.push({
			query: primary,
			primary,
			check: (returned) => artistMatchesPrimary(artist, primary, returned),
		});
	}
	for (const variant of variants) {
		if (ctx.signal.aborted) return null;
		let source = await searchArtworkByMetadata(variant.query, album, ctx, variant.check);
		if (source) return source;
		if (ctx.signal.aborted) return null;
		const albumUrl = await findItunesAlbumUrl(
			variant.query,
			album,
			artist,
			variant.primary,
			ctx,
		);
		if (albumUrl) {
			source = await artworkByAlbumUrl(albumUrl, album, variant.check, ctx);
			if (source) return source;
		}
	}
	return null;
}

async function matchByNeteaseSong(
	track: Readonly<ArtworkTrack>,
	artist: string,
	ctx: LookupContext,
): Promise<ArtworkSource | null> {
	if (!/^\d+$/.test(track.trackId) || !artist || !track.title) return null;
	const outcome = await requestJson<{
		items?: Array<{ status?: unknown; candidates?: NeteaseMatchCandidate[] }>;
	}>(
		ctx,
		OP_MATCH_API,
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				source_platform: "netease",
				target_platform: "applemusic",
				items: [{ id: track.trackId, song: track.title, singer: artist, cover: "" }],
			}),
		},
	);
	if (outcome.kind !== "ok" || !Array.isArray(outcome.data?.items)) return null;
	const item = outcome.data.items[0];
	if (!item || item.status !== "matched" || !Array.isArray(item.candidates)) return null;
	let best: { id: string; score: number } | null = null;
	for (const candidate of item.candidates.slice(0, 8)) {
		if (!candidate || typeof candidate !== "object") continue;
		const id = typeof candidate.id === "string" || typeof candidate.id === "number"
			? String(candidate.id).trim()
			: "";
		if (!/^\d+$/.test(id)) continue;
		if (typeof candidate.song === "string" && candidate.song.trim() &&
			!songTitleMatches(track.title, candidate.song)) continue;
		if (typeof candidate.singer === "string" && candidate.singer.trim() &&
			!artistsCompatible(artist, candidate.singer)) continue;
		const score = typeof candidate.score === "number" && Number.isFinite(candidate.score)
			? candidate.score
			: 0;
		if (!best || score > best.score) best = { id, score };
	}
	if (!best) return null;
	const lookup = await requestJson<{ results?: ItunesItem[] }>(
		ctx,
		`${ITUNES_LOOKUP}?${new URLSearchParams({ id: best.id, entity: "song", country: "us" })}`,
		{ method: "GET" },
	);
	const lookupResults = lookup.kind === "ok" ? lookup.data?.results : undefined;
	if (!Array.isArray(lookupResults)) return null;
	let selected: { albumUrl: string; album: string; artist: string } | null = null;
	for (const result of lookupResults.slice(0, 4)) {
		if (!result || typeof result !== "object") continue;
		const albumUrl = approvedAppleAlbumUrl(result.collectionViewUrl);
		if (!albumUrl) continue;
		if (typeof result.trackName === "string" && result.trackName.trim() &&
			!songTitleMatches(track.title, result.trackName)) continue;
		if (typeof result.artistName === "string" && result.artistName.trim() &&
			!artistsCompatible(artist, result.artistName)) continue;
		const albumTitle = typeof result.collectionName === "string" ? result.collectionName.trim() : "";
		if (track.albumTitle && albumTitle && !albumTitleMatches(track.albumTitle, albumTitle)) continue;
		selected = {
			albumUrl,
			album: albumTitle || track.albumTitle || "",
			artist: typeof result.artistName === "string" && result.artistName.trim()
				? result.artistName.trim()
				: artist,
		};
		break;
	}
	if (!selected) return null;
	return artworkByAlbumUrl(
		selected.albumUrl,
		selected.album,
		(returned) => artistsCompatible(selected!.artist, returned),
		ctx,
	);
}

function trustedAlbumCacheKey(track: Readonly<ArtworkTrack>): string | null {
	const id = typeof track.albumId === "string" ? track.albumId.trim() : "";
	if (!/^[1-9]\d{0,29}$/.test(id) || !track.albumTitle) return null;
	const titleKey = albumTitleKey(track.albumTitle);
	return titleKey ? `${id}|${titleKey}` : null;
}

function cachedAlbumSource(track: Readonly<ArtworkTrack>, now: number): ArtworkSource | null {
	const key = trustedAlbumCacheKey(track);
	if (!key) return null;
	const entry = albumCache.get(key);
	if (!entry || entry.until <= now || !albumTitleMatches(entry.albumTitle, track.albumTitle)) return null;
	return { ...entry.source };
}

async function resolveDefaultArtwork(
	track: Readonly<ArtworkTrack>,
	signal: AbortSignal,
	onTransientMiss?: () => void,
): Promise<ArtworkSource | null> {
	const artist = (track.artist || "").trim() || (track.albumArtist || "").trim();
	const album = (track.albumTitle || "").trim();
	if (!artist && !track.title) return null;
	const now = Date.now();
	const albumHit = cachedAlbumSource(track, now);
	if (albumHit) return albumHit;
	const key = `${normalize(artist)}|${normalize(album)}|${normalize(track.title)}|${track.trackId}`;
	const cached = cache.get(key);
	if (cached && cached.until > now) return cached.source ? { ...cached.source } : null;
	if (signal.aborted) return null;
	let pending = inFlight.get(key);
	if (!pending) {
		const controller = new AbortController();
		pending = { controller, result: lookup(controller.signal), listeners: 0 };
		inFlight.set(key, pending);
	}
	const current = pending;
	current.listeners++;
	let released = false;
	const release = () => {
		if (released) return;
		released = true;
		if (--current.listeners === 0) {
			// Detach synchronously so a remount cannot join a cancelled request.
			if (inFlight.get(key) === current) inFlight.delete(key);
			current.controller.abort();
		}
	};
	signal.addEventListener("abort", release, { once: true });
	try {
		const result = await current.result;
		if (!signal.aborted && result.retryable) onTransientMiss?.();
		return signal.aborted || !result.source ? null : { ...result.source };
	} finally {
		signal.removeEventListener("abort", release);
		release();
	}

	async function lookup(lookupSignal: AbortSignal): Promise<LookupResult> {
		const ctx: LookupContext = {
			signal: lookupSignal,
			deadline: Date.now() + LOOKUP_BUDGET_MS,
			requests: 0,
			transient: false,
		};
		let source: ArtworkSource | null = null;
		if (artist && album) source = await lookupAlbumPaths(artist, album, ctx);
		if (!source && !lookupSignal.aborted) source = await matchByNeteaseSong(track, artist, ctx);
		if (lookupSignal.aborted) return { source: null, retryable: false };
		const finishedAt = Date.now();
		if (source) {
			setBounded(cache, key, { source, until: finishedAt + POSITIVE_TTL_MS }, MAX_TRACK_CACHE);
			const albumKey = trustedAlbumCacheKey(track);
			if (albumKey) {
				setBounded(albumCache, albumKey, {
					albumTitle: track.albumTitle || "",
					source,
					until: finishedAt + POSITIVE_TTL_MS,
				}, MAX_ALBUM_CACHE);
			}
		} else if (!ctx.transient) {
			// Definitive misses are cached briefly; network errors/timeouts are not cached.
			setBounded(cache, key, { source: null, until: finishedAt + NEGATIVE_TTL_MS }, MAX_TRACK_CACHE);
		}
		return { source, retryable: !source && !!ctx.retryable && !ctx.retryBlocked };
	}
}

let registered = false;

export function registerDefaultAnimatedArtworkProvider(): void {
	if (registered) return;
	registered = true;
	const provider: AnimatedArtworkProvider = resolveDefaultArtwork;
	setAnimatedArtworkProvider(provider, {
		allowHttpsOrigins: ["https://mvod.itunes.apple.com"],
	});
}

