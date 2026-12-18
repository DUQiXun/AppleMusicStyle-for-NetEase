// Release identity only. No media URL, account, API call, persistence or default lookup.
import {
	awaitWhileCurrent, catalogId, gtin, metadata, record, releaseDate, releaseYear, storefrontId, trackCount,
} from "./internals";

export interface AppleAlbumRef {
	appleAlbumId: string;
	storefront: string;
}

interface ReleaseMetadata {
	albumTitle?: string;
	albumArtist?: string;
	upc?: string;
	releaseDate?: string; // YYYY-MM-DD as released in the catalog, not library import time.
	releaseYear?: number;
	trackCount?: number;
	releaseEdition?: string;
	contentRating?: "explicit" | "clean";
}

export interface NetEaseAlbumQuery extends ReleaseMetadata {
	neteaseAlbumId: string;
	storefront?: string;
}

export interface AppleAlbumCandidate extends AppleAlbumRef, ReleaseMetadata {
	available: boolean; // Verified for the requested catalog storefront, not fetched from another.
	/** Authoritative localized metadata only. Aliases require a matching GTIN. */
	albumTitleAliases?: readonly string[];
	albumArtistAliases?: readonly string[];
}

export type ManualAppleAlbumMapping =
	| { neteaseAlbumId: string; appleMusicUrl: string }
	| ({ neteaseAlbumId: string } & AppleAlbumRef);

export type AppleAlbumDecision =
	| ({ status: "matched"; method: "manual" | "gtin" | "metadata"; neteaseAlbumId: string; score?: number } & AppleAlbumRef)
	| { status: "no-match" | "ambiguous" | "invalid-manual" | "cancelled" | "lookup-unavailable" };

export type AppleAlbumMapper = (album: Readonly<NetEaseAlbumQuery>, signal: AbortSignal) => Promise<AppleAlbumDecision>;

/** Parse an Apple Music catalog album link without contacting its origin. */
export function parseAppleMusicAlbumUrl(value: unknown): AppleAlbumRef | null {
	if (typeof value !== "string" || value.length > 2048 || /[\\\u0000-\u001f\u007f]/.test(value)) return null;
	const input = value.trim();
	if (!/^https:\/\/music\.apple\.com(?::443)?\//i.test(input)) return null;
	try {
		const u = new URL(input);
		if (u.origin !== "https://music.apple.com" || u.username || u.password || /%2f|%5c/i.test(u.pathname)) return null;
		const match = /^\/([a-z]{2})\/album\/(?:[^/]+\/)?([1-9]\d{0,29})\/?$/i.exec(u.pathname);
		// ?i= is a track within this album. Other query/fragment text is never stored.
		if (match) return { storefront: match[1].toLowerCase(), appleAlbumId: match[2] };
	} catch { /* Not a usable link. */ }
	return null;
}

function readRef(id: unknown, region: unknown): AppleAlbumRef | null {
	const appleAlbumId = catalogId(id), storefront = storefrontId(region);
	return appleAlbumId && storefront ? { appleAlbumId, storefront } : null;
}

function parseManualRef(row: Record<string, unknown>): AppleAlbumRef | null {
	const explicit = readRef(row.appleAlbumId, row.storefront);
	if (row.appleMusicUrl === undefined) return explicit;
	const link = parseAppleMusicAlbumUrl(row.appleMusicUrl);
	if (row.appleAlbumId === undefined && row.storefront === undefined) return link;
	return explicit && link && explicit.appleAlbumId === link.appleAlbumId && explicit.storefront === link.storefront ? explicit : null;
}

interface ManualSlot {
	region: string | null;
	ref: AppleAlbumRef | null;
}

function indexManual(data: unknown): Map<string, ManualSlot[]> {
	const out = new Map<string, ManualSlot[]>();
	if (!Array.isArray(data) || data.length > 10000) return out;
	for (const value of data) {
		const r = record(value), id = catalogId(r?.neteaseAlbumId);
		if (!r || !id) continue;
		const ref = parseManualRef(r);
		const region = ref?.storefront ?? storefrontId(r.storefront) ?? parseAppleMusicAlbumUrl(r.appleMusicUrl)?.storefront ?? null;
		const bucket = out.get(id) ?? [];
		bucket.push({ region, ref });
		out.set(id, bucket);
	}
	return out;
}

function manualMatch(id: string, region: string | undefined, rows: ManualSlot[]): AppleAlbumDecision | null {
	const inRegion = region ? rows.filter(row => row.region === region || row.region === null) : rows;
	if (!inRegion.length) return null;
	if (inRegion.some(row => row.ref === null)) return { status: "invalid-manual" };
	const [first, ...other] = inRegion.map(row => row.ref!);
	if (other.some(row => row.appleAlbumId !== first.appleAlbumId || row.storefront !== first.storefront)) return { status: "ambiguous" };
	return { status: "matched", method: "manual", neteaseAlbumId: id, ...first };
}

function snapshot(album: Readonly<NetEaseAlbumQuery>): Readonly<NetEaseAlbumQuery> | null {
	if (!record(album)) return null;
	const neteaseAlbumId = catalogId(album.neteaseAlbumId);
	const storefront = storefrontId(album.storefront);
	if (!neteaseAlbumId || (album.storefront !== undefined && !storefront)) return null;
	const out: NetEaseAlbumQuery = { neteaseAlbumId };
	if (storefront) out.storefront = storefront;
	for (const k of ["albumTitle", "albumArtist", "releaseEdition"] as const) {
		const value = album[k];
		if (typeof value === "string" && metadata(value)) out[k] = value;
	}
	const code = gtin(album.upc), date = releaseDate(album.releaseDate), year = releaseYear(album.releaseYear);
	const count = trackCount(album.trackCount);
	if (code !== null) out.upc = code;
	if (date && year !== null && Number(date.slice(0, 4)) !== year) return null;
	if (date) out.releaseDate = date;
	if (year !== null) out.releaseYear = year;
	if (count !== null) out.trackCount = count;
	if (album.contentRating === "explicit" || album.contentRating === "clean") out.contentRating = album.contentRating;
	return Object.freeze(out);
}

const EDITION_SUFFIX = /(?:[\[(]|\s-\s)\s*[^\])]{0,48}?(?:\blive\b|\bremaster(?:ed)?\b|\bremix\b|\bdeluxe\b|\bexpanded\b|\bversion\b|\bsingle\b|\binstrumental\b|\bdemo\b|现场|現場|混音|伴奏|重制|重製|豪华|豪華|特別版|リマスター|ライブ|라이브|리마스터)/u;

function fit(a: unknown, b: unknown, aliases: unknown, sameProduct: boolean, editionCheck = false): -1 | 0 | 1 | 2 {
	const left = metadata(a), right = metadata(b);
	if (!left || !right) return 0;
	if (left === right) return 2;
	if (editionCheck && (EDITION_SUFFIX.test(left) || EDITION_SUFFIX.test(right))) return -1;
	if (sameProduct && Array.isArray(aliases) && aliases.length <= 8 && aliases.some(x => metadata(x) === left)) return 1;
	return -1;
}

function effectiveYear(row: Readonly<Record<string, unknown>>): [number | null, boolean] {
	const date = releaseDate(row.releaseDate);
	const declared = releaseYear(row.releaseYear);
	const dateYear = date ? Number(date.slice(0, 4)) : null;
	return [dateYear ?? declared, dateYear !== null && declared !== null && dateYear !== declared];
}

type Rank = { edition: "metadata" | "gtin"; score: number };

function rank(album: Readonly<NetEaseAlbumQuery>, c: Record<string, unknown>): Rank | null {
	if (c.available !== true) return null;
	const upc = gtin(album.upc), candidateUpc = gtin(c.upc);
	if (upc && candidateUpc && upc !== candidateUpc) return null;
	const sameProduct = upc !== null && upc === candidateUpc;
	const [aYear, badA] = effectiveYear({ releaseDate: album.releaseDate, releaseYear: album.releaseYear });
	const [bYear, badB] = effectiveYear(c);
	if (badA || badB || (aYear && bYear && aYear !== bYear)) return null;
	const exactYear = aYear !== null && aYear === bYear;
	const aDate = releaseDate(album.releaseDate), bDate = releaseDate(c.releaseDate);
	if (aDate && bDate && aDate !== bDate) return null;
	const exactDate = aDate !== null && aDate === bDate;
	const aCount = trackCount(album.trackCount), bCount = trackCount(c.trackCount);
	if (aCount !== null && bCount !== null && aCount !== bCount) return null;
	const exactCount = aCount !== null && aCount === bCount;
	const edition = metadata(album.releaseEdition), cEdition = metadata(c.releaseEdition);
	if (edition !== cEdition) return null;
	const r = album.contentRating, cr = c.contentRating;
	if (r && (cr === "clean" || cr === "explicit") && cr !== r) return null;
	const title = fit(album.albumTitle, c.albumTitle, c.albumTitleAliases, sameProduct, true);
	const artist = fit(album.albumArtist, c.albumArtist, c.albumArtistAliases, sameProduct);
	if (title < 0 || artist < 0) return null;
	if (!sameProduct && !(title === 2 && artist === 2 && (exactDate || (exactYear && exactCount)))) return null;
	return {
		edition: sameProduct ? "gtin" : "metadata",
		score: (sameProduct ? 100 : 0) + (title * 14) + (artist * 13) + (exactDate ? 25 : exactYear ? 12 : 0) +
			(exactCount ? 16 : 0) + (edition ? 8 : 0),
	};
}

function duplicateConflict(rows: Record<string, unknown>[]): boolean {
	if (rows.some(row => row.available !== true)) return true;
	for (const column of [
		(row: Record<string, unknown>) => gtin(row.upc),
		(row: Record<string, unknown>) => metadata(row.albumTitle),
		(row: Record<string, unknown>) => metadata(row.albumArtist),
		(row: Record<string, unknown>) => metadata(row.releaseEdition),
		(row: Record<string, unknown>) => releaseDate(row.releaseDate),
		(row: Record<string, unknown>) => effectiveYear(row)[0],
		(row: Record<string, unknown>) => trackCount(row.trackCount),
		(row: Record<string, unknown>) => row.contentRating === "clean" || row.contentRating === "explicit" ? row.contentRating : null,
	]) {
		const values = rows.map(row => column(row)).filter(v => v !== null);
		if (new Set(values).size > 1) return true;
	}
	return rows.some(row => effectiveYear(row)[1]);
}

function compare(a: Rank, b: Rank): number {
	return a.edition === b.edition ? b.score - a.score : a.edition === "gtin" ? -1 : 1;
}

function select(album: Readonly<NetEaseAlbumQuery>, candidates: unknown): AppleAlbumDecision {
	if (!album.storefront || !Array.isArray(candidates) || candidates.length > 1000) return { status: "no-match" };
	const groups = new Map<string, { rank: Rank | null; rows: Record<string, unknown>[] }>();
	for (const value of candidates) {
		const row = record(value), id = catalogId(row?.appleAlbumId);
		if (!row || !id || storefrontId(row.storefront) !== album.storefront) continue;
		const group = groups.get(id) ?? { rank: null, rows: [] };
		group.rows.push(row);
		const points = rank(album, row);
		if (points && (!group.rank || compare(points, group.rank) < 0)) group.rank = points;
		groups.set(id, group);
	}
	const candidatesByRank = [...groups.entries()].flatMap(([id, g]) => g.rank ? [{ id, rank: g.rank, rows: g.rows }] : []);
	candidatesByRank.sort((a, b) => compare(a.rank, b.rank));
	const [best, other] = candidatesByRank;
	if (!best || best.rank.score < 78) return { status: "no-match" };
	// More complete fields do not resolve ties between two releases with the same evidence tier.
	if (duplicateConflict(best.rows) || (other && (best.rank.edition === other.rank.edition ||
		best.rank.score - other.rank.score < 12))) return { status: "ambiguous" };
	return {
		status: "matched", method: best.rank.edition, score: best.rank.score,
		neteaseAlbumId: album.neteaseAlbumId, appleAlbumId: best.id, storefront: album.storefront,
	};
}

/** Pure matcher, independent of artwork availability, for a complete local candidate set. */
export function matchAppleAlbum(album: Readonly<NetEaseAlbumQuery>, candidates: unknown): AppleAlbumDecision {
	const confirmed = snapshot(album);
	return confirmed ? select(confirmed, candidates) : { status: "no-match" };
}

/** Integrator supplies confirmed manual input and, optionally, a trusted/licensed metadata adapter. */
export function createAppleAlbumMapper(options: {
	manual?: unknown;
	lookup?: (query: Readonly<NetEaseAlbumQuery>, signal: AbortSignal) => Promise<readonly AppleAlbumCandidate[]>;
} = {}): AppleAlbumMapper {
	const manual = indexManual(options.manual);
	const lookup = options.lookup;
	return async (album, signal) => {
		if (signal.aborted) return { status: "cancelled" };
		const confirmed = snapshot(album);
		if (!confirmed) return { status: "no-match" };
		const override = manualMatch(confirmed.neteaseAlbumId, confirmed.storefront, manual.get(confirmed.neteaseAlbumId) ?? []);
		if (override !== null) return override;
		// No searches without a requested storefront and independent album evidence.
		if (!lookup || !confirmed.storefront || (!confirmed.upc &&
			!(confirmed.albumTitle && confirmed.albumArtist && (confirmed.releaseDate || (confirmed.releaseYear && confirmed.trackCount))))) {
			return { status: "no-match" };
		}
		const rows = await awaitWhileCurrent(signal, () => lookup(confirmed, signal));
		if (signal.aborted) return { status: "cancelled" };
		if (!rows || !Array.isArray(rows)) return { status: "lookup-unavailable" };
		return select(confirmed, rows);
	};
}
