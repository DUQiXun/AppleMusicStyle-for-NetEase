// Optional, rights-cleared animated artwork. No default lookup, network or account access.
import type { AppleAlbumMapper, AppleAlbumRef } from "./album-mapping";
import {
	awaitWhileCurrent, catalogId, gtin, metadata, record, releaseDate, releaseYear, storefrontId, trackCount,
} from "./internals";

export interface ArtworkTrack {
	/** Confirmed source-provider track ID, not queue-row ID, Apple ID or transient playing session. */
	trackId: string;
	albumId?: string;
	title?: string;
	artist?: string;
	albumTitle?: string;
	albumArtist?: string;
	durationMs?: number;
	isrc?: string;
	upc?: string;
	/** User-selected target storefront ID; do not infer from locale or system postcode. */
	storefront?: string;
	recordingVersion?: string;
	releaseEdition?: string;
	releaseYear?: number;
	releaseDate?: string;
	albumTrackCount?: number;
	contentRating?: "explicit" | "clean";
}

type ArtworkMime = "video/mp4" | "video/webm" | "application/vnd.apple.mpegurl";
export interface ArtworkSource {
	url: string;
	mimeType: ArtworkMime;
	match: "manual" | "catalog";
}

// Missing artwork is a valid final answer. Only a provider with positive
// evidence of a temporary miss may request a bounded retry of an active cover.
export type AnimatedArtworkProvider = (
	track: Readonly<ArtworkTrack>, signal: AbortSignal, onTransientMiss?: () => void,
) => Promise<ArtworkSource | null>;

export interface ArtworkUrlPolicy {
	/** Defaults to this document's non-opaque HTTP(S) origin. Set null for no relative/first-party HTTP(S). */
	baseOrigin?: string | null;
	/** Exact HTTPS origins, opt-in only; never accepts hostname suffixes or wildcard rules. */
	allowHttpsOrigins?: readonly string[];
	/** Only for Blob URLs created by the trusted owner in a host with an opaque origin. */
	allowOpaqueLocalBlob?: boolean;
}

export interface AuthorizedArtwork {
	url: string;
	mimeType: ArtworkMime;
	/** An assertion by the locally configured operator, not a licence check by code. */
	permission: "owned" | "licensed";
}

export type ManualArtworkMapping =
	| { scope: "track"; trackId: string; albumId?: string; storefront?: string; artwork: AuthorizedArtwork }
	| { scope: "album"; albumId: string; storefront?: string; artwork: AuthorizedArtwork };

const MAX_MANUAL = 10000;

// Deliberately do not pass extra runtime fields (account, playback, queue or file details).
function snapshotTrack(track: Readonly<ArtworkTrack>): Readonly<ArtworkTrack> | null {
	if (!record(track)) return null;
	const trackId = stableId(track.trackId);
	if (!trackId) return null;
	const copy: ArtworkTrack = { trackId };
	const albumId = catalogId(track.albumId);
	if (albumId) copy.albumId = albumId;
	const storefront = storefrontId(track.storefront);
	if (track.storefront !== undefined && !storefront) return null;
	if (storefront) copy.storefront = storefront;
	for (const k of ["title", "artist", "albumTitle", "albumArtist", "recordingVersion", "releaseEdition"] as const) {
		const v = track[k];
		if (typeof v === "string" && metadata(v)) copy[k] = v;
	}
	const length = duration(track.durationMs), year = releaseYear(track.releaseYear);
	const date = releaseDate(track.releaseDate), count = trackCount(track.albumTrackCount);
	const code = isrc(track.isrc), product = gtin(track.upc), contentRating = rating(track.contentRating);
	if (length !== null) copy.durationMs = length;
	if (year !== null) copy.releaseYear = year;
	if (date !== null) copy.releaseDate = date;
	if (count !== null) copy.albumTrackCount = count;
	if (code !== null) copy.isrc = code;
	if (product !== null) copy.upc = product;
	if (contentRating !== null) copy.contentRating = contentRating;
	return Object.freeze(copy);
}
const MIN_SCORE = 78;
const MIN_GAP = 12;

function stableId(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const id = value.trim();
	return id !== "0" && /^[a-z\d][a-z\d._:-]{0,127}$/i.test(id) ? id : null;
}

function isrc(value: unknown): string | null {
	if (typeof value !== "string" || value.length > 40) return null;
	const code = value.trim().toUpperCase().replace(/[ -]/g, "");
	return /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(code) ? code : null;
}

function duration(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 86_400_000 ? value : null;
}

function rating(value: unknown) {
	return value === "clean" || value === "explicit" ? value : null;
}

function httpOrigin(value: unknown, httpsOnly = false): string | null {
	if (typeof value !== "string" || !/^https?:\/\//i.test(value) || /[\\\u0000-\u001f\u007f]/.test(value)) return null;
	try {
		const u = new URL(value);
		if ((u.protocol !== "https:" && (httpsOnly || u.protocol !== "http:")) ||
			u.username || u.password || u.pathname !== "/" || u.search || u.hash || /[?#]/.test(value)) return null;
		return u.origin;
	} catch {
		return null;
	}
}

type NormalUrlPolicy = { origin: string | null; allowHttps: ReadonlySet<string>; opaqueBlob: boolean };

function currentOrigin(): string | null {
	try {
		return typeof location === "undefined" ? null : location.origin;
	} catch {
		return null;
	}
}

function normalizePolicy(policy: ArtworkUrlPolicy = {}): NormalUrlPolicy {
	const actualOrigin = currentOrigin();
	const baseOrigin = policy.baseOrigin === undefined ? actualOrigin : policy.baseOrigin;
	const allowHttps = new Set<string>();
	if (Array.isArray(policy.allowHttpsOrigins) && policy.allowHttpsOrigins.length <= 32) {
		for (const allowed of policy.allowHttpsOrigins) {
			const origin = httpOrigin(allowed, true);
			if (origin) allowHttps.add(origin);
		}
	}
	return { origin: httpOrigin(baseOrigin), allowHttps, opaqueBlob: policy.allowOpaqueLocalBlob === true &&
		(baseOrigin === null || baseOrigin === "null") && (actualOrigin === null || actualOrigin === "null") };
}

function safeUrl(input: unknown, policy: NormalUrlPolicy): string | null {
	if (typeof input !== "string" || !input || input.length > 2048 || input !== input.trim() ||
		/[\\?#\u0000-\u001f\u007f]/.test(input)) return null;
	try {
		if (input.startsWith("blob:")) {
			if (/^blob:null\/[a-z\d-]+$/i.test(input)) return policy.opaqueBlob ? input : null;
			if (!/^blob:https?:\/\//i.test(input) || !policy.origin) return null;
			const creator = new URL(input.slice(5));
			return !creator.username && !creator.password && creator.origin === policy.origin &&
				/^\/[a-z\d-]+$/i.test(creator.pathname) ? "blob:" + creator.href : null;
		}
		const rooted = /^\/(?!\/)/.test(input);
		if (rooted ? !policy.origin : !/^https?:\/\//i.test(input)) return null;
		const u = rooted ? new URL(input, policy.origin!) : new URL(input);
		if (u.username || u.password) return null;
		if (u.origin === policy.origin && (u.protocol === "https:" || u.protocol === "http:")) return u.href;
		if (u.protocol === "https:" && policy.allowHttps.has(u.origin)) return u.href;
	} catch { /* Invalid URL, no fallback network. */ }
	return null;
}

function readSource(value: unknown, policy: NormalUrlPolicy, match: ArtworkSource["match"]): ArtworkSource | null {
	const r = record(value);
	if (!r || (r.mimeType !== "video/mp4" && r.mimeType !== "video/webm" && r.mimeType !== "application/vnd.apple.mpegurl")) return null;
	const url = safeUrl(r.url, policy);
	return url ? { url, mimeType: r.mimeType, match } : null;
}

function authorized(value: unknown, policy: NormalUrlPolicy, match: ArtworkSource["match"]): ArtworkSource | null {
	const r = record(value);
	if (!r || (r.permission !== "owned" && r.permission !== "licensed")) return null;
	return readSource(r, policy, match);
}

function key(source: ArtworkSource | null): string {
	return source === null ? "" : JSON.stringify([source.url, source.mimeType]);
}

interface Manual {
	scope: "track" | "album";
	trackId: string | null;
	albumId: string | null;
	storefront: string | null;
	artwork: ArtworkSource | null;
}

type ManualIndex = { track: Map<string, Manual[]>; album: Map<string, Manual[]> };

function readManual(data: unknown, policy: NormalUrlPolicy): ManualIndex {
	const out: ManualIndex = { track: new Map(), album: new Map() };
	if (!Array.isArray(data) || data.length > MAX_MANUAL) return out;
	for (const value of data) {
		const r = record(value);
		if (!r || (r.scope !== "track" && r.scope !== "album")) continue;
		const trackId = stableId(r.trackId), albumId = catalogId(r.albumId), storefront = storefrontId(r.storefront);
		if ((r.albumId !== undefined && albumId === null) || (r.storefront !== undefined && storefront === null)) continue;
		if (r.scope === "track" ? trackId === null : albumId === null || r.trackId !== undefined) continue;
		const index = out[r.scope], id = (r.scope === "track" ? trackId : albumId)!;
		const bucket = index.get(id) ?? [];
		bucket.push({ scope: r.scope, trackId, albumId, storefront, artwork: authorized(r.artwork, policy, "manual") });
		index.set(id, bucket);
	}
	return out;
}

function findManual(track: Readonly<ArtworkTrack>, rows: ManualIndex): { artwork: ArtworkSource | null } | null {
	const trackRows = rows.track.get(track.trackId) ?? [];
	const albumRows = track.albumId ? rows.album.get(track.albumId) ?? [] : [];
	let best = -1, chosen: ArtworkSource | null = null, conflict = false;
	for (const r of [...trackRows, ...albumRows]) {
		if (r.storefront && r.storefront !== track.storefront) continue;
		if (r.albumId && r.albumId !== track.albumId) continue;
		const specificity = (r.scope === "track" ? 8 : 0) + (r.albumId ? 2 : 0) + (r.storefront ? 1 : 0);
		if (specificity < best) continue;
		if (specificity === best) {
			if (key(r.artwork) !== key(chosen)) conflict = true;
		} else {
			best = specificity;
			chosen = r.artwork;
			conflict = false;
		}
	}
	return best < 0 ? null : { artwork: conflict ? null : chosen };
}

export function createArtworkProvider(options: {
	/** Optional rights-cleared, local data; no file is read by the provider. */
	manual?: unknown;
	/** Optional local/authorized album match. IDs do not authorize media playback. */
	mapAlbum?: AppleAlbumMapper;
	/** Optional explicit rights-cleared media adapter. Receives only Apple album ID and storefront. */
	lookupArtwork?: (album: Readonly<AppleAlbumRef>, signal: AbortSignal) => Promise<AuthorizedArtwork | null>;
	urlPolicy?: ArtworkUrlPolicy;
} = {}): AnimatedArtworkProvider {
	const policy = normalizePolicy(options.urlPolicy);
	const manual = readManual(options.manual, policy);
	const mapAlbum = options.mapAlbum, lookupArtwork = options.lookupArtwork;
	return async (track, signal) => {
		if (signal.aborted) return null;
		const stableTrack = snapshotTrack(track);
		if (!stableTrack) return null;
		const override = findManual(stableTrack, manual);
		// An explicitly scoped conflict or invalid asset wins over guessing another release.
		if (override !== null) return override.artwork ? { ...override.artwork } : null;
		if (!mapAlbum || !lookupArtwork || !stableTrack.albumId) return null;
		const mapping = await awaitWhileCurrent(signal, () => mapAlbum({
			neteaseAlbumId: stableTrack.albumId!,
			storefront: stableTrack.storefront,
			albumTitle: stableTrack.albumTitle,
			albumArtist: stableTrack.albumArtist,
			upc: stableTrack.upc,
			releaseDate: stableTrack.releaseDate,
			releaseYear: stableTrack.releaseYear,
			trackCount: stableTrack.albumTrackCount,
			releaseEdition: stableTrack.releaseEdition,
			contentRating: stableTrack.contentRating,
		}, signal));
		if (signal.aborted || mapping?.status !== "matched" || mapping.neteaseAlbumId !== stableTrack.albumId) return null;
		const appleAlbumId = catalogId(mapping.appleAlbumId), storefront = storefrontId(mapping.storefront);
		if (!appleAlbumId || !storefront || (stableTrack.storefront && stableTrack.storefront !== storefront)) return null;
		const ref: Readonly<AppleAlbumRef> = Object.freeze({ appleAlbumId, storefront });
		const source = await awaitWhileCurrent(signal, () => lookupArtwork(ref, signal));
		return signal.aborted ? null : authorized(source, policy, "catalog");
	};
}

type Registration = { provider: AnimatedArtworkProvider; policy: NormalUrlPolicy; stop: AbortController };
let registration: Registration | null = null;
const subscribers = new Set<() => void>();

/** Only trusted application code should set or remove a provider. No implicit window bridge. */
export function setAnimatedArtworkProvider(provider: AnimatedArtworkProvider | null, policy?: ArtworkUrlPolicy): void {
	const next = provider ? { provider, policy: normalizePolicy(policy), stop: new AbortController() } : null;
	const old = registration;
	registration = next;
	old?.stop.abort();
	for (const notify of [...subscribers]) {
		try { notify(); } catch { /* One consumer must not prevent invalidation of others. */ }
	}
}

export function subscribeAnimatedArtworkProvider(listener: () => void): () => void {
	subscribers.add(listener);
	return () => { subscribers.delete(listener); };
}

export async function resolveAnimatedArtwork(
	track: Readonly<ArtworkTrack>, signal: AbortSignal, onTransientMiss?: () => void,
): Promise<ArtworkSource | null> {
	const owner = registration;
	if (!owner || signal.aborted) return null;
	const stableTrack = snapshotTrack(track);
	if (!stableTrack) return null;
	const job = new AbortController();
	const abort = () => job.abort();
	signal.addEventListener("abort", abort, { once: true });
	owner.stop.signal.addEventListener("abort", abort, { once: true });
	try {
		const result = await awaitWhileCurrent(job.signal, () => owner.provider(stableTrack, job.signal, onTransientMiss));
		if (job.signal.aborted || owner !== registration || !result ||
			(result.match !== "manual" && result.match !== "catalog")) return null;
		return readSource(result, owner.policy, result.match);
	} catch { return null; }
	finally {
		signal.removeEventListener("abort", abort);
		owner.stop.signal.removeEventListener("abort", abort);
	}
}
