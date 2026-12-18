/** Artist-page fields from existing same-origin NetEase catalog responses. */
function object(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

const entities: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function textField(value: unknown): string {
	if (typeof value !== "string") return "";
	return value.slice(0, 20_000)
		.replace(/<!--[\s\S]*?(?:-->|$)/g, "")
		.replace(/<(script|style|iframe|template|noscript)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, "")
		.replace(/<(?:br\b[^>]*|\/(?:p|div|li|ul|ol|h[1-6])\s*)>/gi, "\n")
		.replace(/<[^>]*>/g, "")
		.replace(/&(amp|lt|gt|quot|apos|nbsp|#\d{1,7}|#x[\da-f]{1,6});/gi, (entity, raw: string) => {
			const key = raw.toLowerCase();
			if (key[0] !== "#") return entities[key] ?? entity;
			const number = key.startsWith("#x") ? Number.parseInt(key.slice(2), 16) : Number(key.slice(1));
			return number > 0 && number <= 0x10FFFF && !(number >= 0xD800 && number <= 0xDFFF)
				? String.fromCodePoint(number) : "";
		})
		.replace(/\r\n?/g, "\n")
		.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
		.replace(/[^\S\n]+/g, " ")
		.replace(/ *\n */g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

function image(value: unknown): string {
	const s = typeof value === "string" ? value : object(value)?.url;
	if (typeof s !== "string" || s.length > 2048) return "";
	try {
		const u = new URL(s.trim().replace(/^http:/i, "https:"));
		if (u.protocol !== "https:" || u.username || u.password || u.port ||
			!/^(?:[a-z0-9-]+\.)?music\.(?:126\.net|163\.com)$/i.test(u.hostname)) return "";
		u.hash = "";
		return u.href;
	} catch { return ""; }
}

function imageIdentity(url: string): string {
	const u = new URL(url);
	// NetEase CDN shard and size can change while serving the identical picture.
	return u.pathname.replace(/\/+$/, "");
}

export function nativeArtistBiography(value: unknown): string {
	const root = object(value);
	const data = nativeCatalogData(root);
	if (!data) return "";
	const paragraphs: string[] = [];
	const seen = new Set<string>();
	function add(value: unknown) {
		for (const paragraph of textField(value).split(/\n+/).map(x => x.trim()).filter(Boolean)) {
			if (seen.has(paragraph)) continue;
			seen.add(paragraph);
			paragraphs.push(paragraph);
		}
	}
	add(data.briefDesc);
	if (Array.isArray(data.introduction)) {
		for (const part of data.introduction.slice(0, 16)) add(object(part)?.txt);
	}
	return paragraphs.join("\n\n").slice(0, 6000).trim();
}

export function nativeArtistHeader(value: unknown, requestedId: string) {
	const root = object(value);
	const data = nativeCatalogData(root);
	if (!data) return null;
	const artist = object(data.artist);
	if (!artist) return null;
	if (artist.id != null && nativeCatalogId(artist.id) !== requestedId) return null;
	const avatar = image(artist.avatar);
	const cover = image(artist.cover);
	const profile = (textField(object(data.identify)?.imageDesc) || textField(object(artist.identify)?.imageDesc)).slice(0, 140);
	return { name: textField(artist.name).slice(0, 220), avatar, cover, profile, bio: textField(artist.briefDesc).slice(0, 6000) };
}

export function nativeArtistMain(value: unknown) {
	const a = object(value);
	return {
		avatar: image(a?.avatar) || image(a?.img1v1Url) || image(a?.picUrl),
		cover: image(a?.cover),
		name: textField(a?.name).slice(0, 220),
		profile: textField(object(a?.identify)?.imageDesc).slice(0, 140),
		bio: textField(a?.briefDesc).slice(0, 6000),
		followed: a?.followed === true,
	};
}

type ArtistArt = { avatar: string; cover: string };
const noImageErrors: ReadonlySet<string> = new Set();

export function nativeArtistArt(head: ArtistArt | undefined, main: ArtistArt | undefined, failed = noImageErrors) {
	const avatars = [head?.avatar, main?.avatar].filter((url): url is string => !!url);
	const avatar = avatars.find(url => !failed.has(url)) || "";
	const avatarKeys = new Set(avatars.map(imageIdentity));
	const banner = [head?.cover, main?.cover].find(url => url && !failed.has(url) && !avatarKeys.has(imageIdentity(url))) || "";
	return { avatar, banner };
}

export function nativeCatalogData(value: unknown) {
	const root = object(value);
	if (!root || root.success === false || (root.code != null && root.code !== 200 && root.code !== "200")) return null;
	const data = object(root.data) ?? root;
	return data.success !== false && (data.code == null || data.code === 200 || data.code === "200") ? data : null;
}

export function nativeCatalogId(value: unknown): string {
	const text = typeof value === "string" || (typeof value === "number" && Number.isSafeInteger(value)) ? String(value) : "";
	return /^[1-9]\d{0,19}$/.test(text) ? text : "";
}

export function nativeCatalogRows(...choices: unknown[]): unknown[] {
	return choices.find((rows): rows is unknown[] => Array.isArray(rows) && rows.length > 0) ?? [];
}

export interface NativeArtistAlbum {
	id: string;
	name: string;
	cover: string;
	sub: string;
	artist: string;
	size: number;
}

export function readNativeArtistAlbum(value: unknown): NativeArtistAlbum | null {
	const a = object(value);
	const id = nativeCatalogId(a?.id);
	const name = textField(a?.name);
	if (!id || !name || !a) return null;
	const artist = textField(object(a.artist)?.name);
	const company = textField(object(a.company)?.name) || textField(a.company);
	const published = typeof a.publishTime === "number" ||
		(typeof a.publishTime === "string" && /^-?\d{11,16}$/.test(a.publishTime)) ? Number(a.publishTime) : NaN;
	const year = published !== 0 && Number.isFinite(published) && Math.abs(published) <= 8.64e15 ? new Date(published).getUTCFullYear() : NaN;
	const isoYear = typeof a.publishTime === "string" ? /^(1\d{3}|20\d{2})(?:-|$)/.exec(a.publishTime)?.[1] : "";
	const publication = year >= 1000 && year < 2100 ? String(year) : isoYear || "";
	const size = typeof a.size === "number" ? a.size : 0;
	return { id, name, cover: image(a.picUrl), sub: company || artist || publication, artist, size };
}

/** Preserve the expanded catalog order and retain valid first-response rows missing from it. */
export function mergeNativeArtistRows<T extends { id: string }>(primary: readonly T[], reserve: readonly T[], cap: number): T[] {
	const rows: T[] = [];
	const known = new Set<string>();
	for (const list of [primary, reserve]) {
		for (const row of list) {
			if (rows.length >= cap) return rows;
			if (!row.id || known.has(row.id)) continue;
			known.add(row.id);
			rows.push(row);
		}
	}
	return rows;
}
