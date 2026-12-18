import {
	nativeArtistBiography, nativeArtistHeader, nativeArtistMain,
	nativeCatalogData, nativeCatalogId, nativeCatalogRows, readNativeArtistAlbum, mergeNativeArtistRows,
	type NativeArtistAlbum,
} from "./artist-page";

// HTTP 端点层：music.163.com 同源 fetch（评论端点已在 amui/src/comment-popup.ts:56
// 实证 200；其余端点取证见 amshell/REFERENCE.md §5，标注 bundle/YPM 出处）。
// 纪律：8s 超时 + 内存缓存 + 失败返回 null（绝不 throw 到渲染层，ARCHITECTURE §6.3）。

const BASE = "https://music.163.com";
const cache = new Map<string, unknown>();

async function get<T = any>(
	path: string,
	params: Record<string, string | number | undefined> = {},
	opts: { cache?: boolean } = {},
): Promise<T | null> {
	const qs = Object.entries(params)
		.filter(([, v]) => v !== undefined && v !== "")
		.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
		.join("&");
	const url = `${BASE}${path}${qs ? `?${qs}` : ""}`;
	if (opts.cache !== false && cache.has(url)) return cache.get(url) as T;
	try {
		const ctrl = new AbortController();
		const timer = setTimeout(() => ctrl.abort(), 8000);
		const res = await fetch(url, {
			credentials: "include",
			signal: ctrl.signal,
		});
		clearTimeout(timer);
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const json = (await res.json()) as T;
		if (opts.cache !== false) cache.set(url, json);
		return json;
	} catch (err) {
		console.warn("[AMS api] 请求失败", url, err);
		return null;
	}
}

// Keep detail reads separate from generic callers that may cache raw HTTP 200
// bodies. Only verified entity payloads enter the success cache; a visible reentry
// can try a failed detail once, but nothing retries in the background.
const catalogDetailOK = new Map<string, unknown>();
const catalogDetailPending = new Map<string, Promise<unknown | null>>();
function getCatalogDetail<T = any>(
	path: string,
	params: Record<string, string | number | undefined>,
	accept: (value: T) => boolean,
): Promise<T | null> {
	const key = JSON.stringify([path, params]);
	if (catalogDetailOK.has(key)) return Promise.resolve(catalogDetailOK.get(key) as T);
	const existing = catalogDetailPending.get(key);
	if (existing) return existing as Promise<T | null>;
	const pending = get<T>(path, params, { cache: false }).then(value => {
		if (value === null || !accept(value)) return null;
		catalogDetailOK.set(key, value);
		if (catalogDetailOK.size > 128) {
			const oldest = catalogDetailOK.keys().next().value;
			if (oldest !== undefined) catalogDetailOK.delete(oldest);
		}
		return value;
	}).catch(() => null).finally(() => catalogDetailPending.delete(key));
	catalogDetailPending.set(key, pending);
	return pending;
}

function catalogDetailEntity(value: unknown, field: "album" | "artist", id: string): Record<string, any> | null {
	const data = nativeCatalogData(value);
	if (!data) return null;
	const root = value as Record<string, unknown>;
	const entity = root[field] ?? data[field];
	if (!entity || typeof entity !== "object" || Array.isArray(entity)) return null;
	const item = entity as Record<string, any>;
	if (item.id != null && nativeCatalogId(item.id) !== id) return null;
	const named = typeof item.name === "string" && !!item.name.trim();
	// An underfilled main artist with a confirmed ID can complement header metadata.
	return named || (field === "artist" && nativeCatalogId(item.id) === id) ? item : null;
}

function catalogArtistRelated(value: unknown, id: string, field: "albums" | "intro"): boolean {
	const data = nativeCatalogData(value);
	if (!data) return false;
	const root = value as Record<string, unknown>;
	const layers = [root, data];
	if (layers.some(layer => layer.artistId != null && nativeCatalogId(layer.artistId) !== id)) return false;
	// Treat an explicitly successful empty response as valid; a loose empty
	// object with no understood status or detail fields is not success evidence.
	return layers.some(layer => layer.code === 200 || layer.code === "200" || layer.success === true ||
		(field === "albums" ? Array.isArray(layer.hotAlbums) || Array.isArray(layer.albums)
			: typeof layer.briefDesc === "string" || Array.isArray(layer.introduction)));
}

/** 带登录态的 POST（网易云 web API 的写操作：建歌单、加歌）。失败不抛到渲染层。 */
async function post<T = any>(
	path: string,
	body: Record<string, string>,
): Promise<T | null> {
	try {
		const ctrl = new AbortController();
		const timer = setTimeout(() => ctrl.abort(), 8000);
		const res = await fetch(`${BASE}${path}`, {
			method: "POST",
			credentials: "include",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams(body),
			signal: ctrl.signal,
		});
		clearTimeout(timer);
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		return (await res.json()) as T;
	} catch (err) {
		console.warn("[AMS api] POST 失败", path, err);
		return null;
	}
}

// ——— 数据整形（字段处理逻辑移植自 yesplay-ref，出处见 REFERENCE §6）———

export interface SongView {
	id: string;
	name: string;
	artists: { id?: string | number; name: string }[];
	artistLine: string;
	albumName: string;
	albumId?: string | number;
	cover: string;
	durationMs: number;
}

// YPM track.ar/al/dt 字段约定（yesplay-ref/src/views/album.vue 等视图依赖此形状）
function songFromRaw(t: any): SongView | null {
	if (!t) return null;
	const artists = (t.ar ?? t.artists ?? []).map((a: any) => ({
		id: a?.id,
		name: String(a?.name ?? ""),
	}));
	const durationMs = Number(t.dt ?? t.duration ?? 0);
	return {
		id: String(t.id ?? ""),
		name: String(t.name ?? ""),
		artists,
		artistLine: artists.map((a: any) => a.name).filter(Boolean).join(" / "),
		albumName: String(t.al?.name ?? t.album?.name ?? ""),
		albumId: t.al?.id ?? t.album?.id,
		cover: String(t.al?.picUrl ?? t.album?.picUrl ?? ""),
		durationMs,
	};
}

// Detail-page fallbacks may contain partially filled rows. An unknown artist array
// does not invalidate neighboring tracks (or the whole cover and description).
function catalogSong(value: unknown): SongView | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const raw = value as Record<string, unknown>;
	const id = nativeCatalogId(raw.id);
	if (!id || typeof raw.name !== "string" || !raw.name.trim()) return null;
	const song = songFromRaw({ ...raw, id, ar: nativeCatalogRows(raw.ar, raw.artists) });
	return song && Number.isFinite(song.durationMs) && song.durationMs >= 0 ? song :
		song ? { ...song, durationMs: 0 } : null;
}

function cover(url: string | undefined, size: number): string {
	if (!url) return "";
	const joiner = url.includes("?") ? "&" : "?";
	return `${url}${joiner}param=${size}y${size}`;
}

/**
 * 艺人图的字段名在各端点里不一样（实测）：
 * - `/api/artist/head/info/get` → `cover` / `avatar`
 * - `/api/v1/artist/{id}`       → `picUrl`（**没有** cover / img1v1Url）
 * - 老接口                       → `img1v1Url`
 * 另外 head/info 返回的是 `http://`，在 https 页面里会被当混合内容拦掉，统一升 https。
 */
function pickArtistImg(a: any): string {
	if (!a) return "";
	const raw = String(a.cover || a.avatar || a.picUrl || a.img1v1Url || "");
	return raw ? raw.replace(/^http:\/\//, "https://") : "";
}

export interface SearchSuggestion {
	label: string;
	kind: "keyword" | "artist" | "song" | "album";
}

const SUGGEST_LIMIT = 6;
const SUGGEST_TIMEOUT_MS = 3200;
const SUGGEST_TEXT = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} .\u00b7'\u2019\-]*$/u;
const EAST_ASIAN_LETTER = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}]/u;
const SEARCH_CASE = (value: string) => value.normalize("NFKC").toLowerCase();
// Only ignore accents on Latin letters while comparing completions. The
// original query and returned name stay unchanged, including punctuation and other scripts.
const SEARCH_PREFIX = (value: string) => SEARCH_CASE(value).normalize("NFD")
	.replace(/(\p{Script=Latin})\p{M}+/gu, "$1").normalize("NFC");

export function canSuggestSearch(prefix: string): boolean {
	if (prefix.length > 96) return false;
	const text = prefix.trim().normalize("NFKC");
	const letters = [...text];
	if (letters.length > 32 || !SUGGEST_TEXT.test(text)) return false;
	let eastAsian = 0;
	let other = 0;
	for (const letter of letters) {
		if (!/\p{L}/u.test(letter)) continue;
		if (EAST_ASIAN_LETTER.test(letter)) eastAsian++;
		else other++;
	}
	return eastAsian >= 2 || other >= 3;
}

export function readSearchSuggestions(payload: unknown, prefix: string): SearchSuggestion[] {
	const asRecord = (v: unknown): Record<string, unknown> | undefined =>
		v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
	const root = asRecord(payload);
	const data = asRecord(root?.data);
	const envelopes = [asRecord(data?.result), asRecord(root?.result), data, root];
	const rows: SearchSuggestion[] = [];
	const wanted = SEARCH_PREFIX(prefix.trim());
	const seen = new Set<string>([SEARCH_CASE(prefix.trim())]);
	const recordRows = (value: unknown, kind: SearchSuggestion["kind"]) => {
		if (!Array.isArray(value)) return;
		for (const item of value.slice(0, 20)) {
			const record = asRecord(item);
			const label = typeof item === "string" ? item : record?.keyword ?? record?.name;
			if (typeof label !== "string") continue;
			const text = label.trim();
			if (!text || text.length > 90 || /[\u0000-\u001f\u007f]/.test(text)) continue;
			const key = SEARCH_CASE(text);
			if (seen.has(key)) continue;
			seen.add(key);
			rows.push({ label: text, kind });
		}
	};
	for (const envelope of envelopes) {
		if (!envelope) continue;
		recordRows(envelope.match, "keyword");
		recordRows(envelope.allMatch, "keyword");
		recordRows(envelope.keywords, "keyword");
		recordRows(envelope.artists, "artist");
		recordRows(envelope.songs, "song");
		recordRows(envelope.albums, "album");
	}
	// Prefix completions precede fuzzy records; preserve native order within each class.
	const starts = (item: SearchSuggestion) => SEARCH_PREFIX(item.label).startsWith(wanted);
	return [...rows.filter(starts), ...rows.filter(item => !starts(item))].slice(0, SUGGEST_LIMIT);
}

function suggestionRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? value as Record<string, unknown> : undefined;
}

function readArtistCompletions(payload: unknown, prefix: string): SearchSuggestion[] {
	const root = suggestionRecord(payload);
	if (root?.code !== 200 || root.success === false) return [];
	const group = suggestionRecord(root.result);
	if (!Array.isArray(group?.artists) || group.success === false) return [];
	const start = SEARCH_PREFIX(prefix);
	// The native artist search may yield related matches. Present only
	// actual prefix completions, never infer/transform an artist's name.
	return readSearchSuggestions({ artists: group.artists.slice(0, SUGGEST_LIMIT)
		.map(suggestionRecord).flatMap(item => typeof item?.name === "string" ? [{ name: item.name }] : []) }, prefix)
		.filter(item => SEARCH_PREFIX(item.label).startsWith(start));
}

export const ncmApi = {
	cover,

	/** 登录态探测（REFERENCE §5） */
	async account(): Promise<{ uid?: number; nickname?: string; avatarUrl?: string } | null> {
		const res = await get<any>("/api/nuser/account/get");
		return res?.data?.account?.id
			? {
					uid: res.data.account.id,
					nickname: res.data.profile?.nickname ?? "",
					avatarUrl: res.data.profile?.avatarUrl ?? "",
				}
			: null;
	},

	/** 歌单详情：/api/v6/playlist/detail（YPM api/playlist.js:9 同族端点） */
	async playlist(id: string): Promise<{
		name: string;
		cover: string;
		desc: string;
		creator: string;
		songs: SongView[];
	} | null> {
		const res = await get<any>("/api/v6/playlist/detail", { id, n: 1000 });
		const pl = res?.playlist;
		if (!pl) return null;
		let songs: SongView[] = (pl.tracks ?? []).map(songFromRaw).filter(Boolean);
		// trackIds 全量但 tracks 截断时补拉（YPM 同逻辑）
		const ids: string[] = (pl.trackIds ?? []).map((x: any) => String(x.id));
		if (ids.length > songs.length && ids.length > 0) {
			const detail = await this.songsDetail(ids.slice(0, 1000));
			if (detail.length > songs.length) songs = detail;
		}
		return {
			name: String(pl.name ?? ""),
			cover: pl.coverImgUrl ?? pl.picUrl ?? "",
			desc: String(pl.description ?? ""),
			creator: String(pl.creator?.nickname ?? ""),
			songs,
		};
	},

	/** 新建歌单（Apple Music：更多菜单 → 添加到歌单 → 新建歌单）。 */
	async createPlaylist(name: string): Promise<{ id: string; name: string } | null> {
		const res = await post<any>("/api/playlist/create", { name: name.trim() });
		const pl = res?.playlist ?? res;
		if (!pl?.id) return null;
		return { id: String(pl.id), name: String(pl.name ?? name) };
	},

	/** 把歌曲加入歌单（op=add；trackIds 为 JSON 数组字符串）。 */
	async addToPlaylist(playlistId: string | number, songIds: (string | number)[]): Promise<boolean> {
		const res = await post<any>("/api/playlist/manipulate/tracks", {
			op: "add",
			pid: String(playlistId),
			trackIds: JSON.stringify(songIds.map(String)),
		});
		return res?.code === 200;
	},

	/** 专辑详情：/api/album/v3/detail 匿名实测 400 → /api/v1/album/{id}
	 * （CDP 实测 code 200，songs 在顶层；v3 保留注释备查） */
	async album(id: string) {
		if (!nativeCatalogId(id)) return null;
		const res = await getCatalogDetail(`/api/v1/album/${id}`, {}, value => !!catalogDetailEntity(value, "album", id));
		const data = nativeCatalogData(res);
		const al = catalogDetailEntity(res, "album", id);
		if (!al) return null;

		/** Only native album prose. Convert line markup to text; never build an HTML document. */
		function normalizeAlbumDescription(value: unknown): string {
			if (typeof value !== "string") return "";
			const entities: Record<string, string> = {
				amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ensp: " ", emsp: " ",
				hellip: "…", ndash: "–", mdash: "—", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”",
			};
			return value.slice(0, 50_000)
				.replace(/<!--[\s\S]*?(?:-->|$)/g, "")
				.replace(/<(script|style|iframe|template|noscript)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, "")
				.replace(/<(?:br\b[^>]*|\/(?:p|div|li|ul|ol|h[1-6])\s*)>/gi, "\n")
				.replace(/<\/?[A-Za-z][A-Za-z0-9:_-]*(?:\s[^>]*)?\/?>/g, "")
				.replace(/&(#[0-9]{1,7}|#x[0-9a-f]{1,6}|[a-z]{2,8});/gi, (whole, entity: string) => {
					const key = entity.toLowerCase();
					if (!key.startsWith("#")) return Object.prototype.hasOwnProperty.call(entities, key) ? entities[key] : whole;
					const hex = key.startsWith("#x");
					const code = Number.parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);
					return ((code >= 32 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) ||
						code === 9 || code === 10 || code === 13) ? String.fromCodePoint(code) : "";
				})
				.replace(/\r\n?|[\u0085\u2028\u2029]/g, "\n")
				.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
				.replace(/\u00a0/g, " ")
				.replace(/[ \t]+\n[ \t]*/g, "\n")
				.replace(/\n{3,}/g, "\n\n")
				.trim();
		}
		return {
			name: String(al.name ?? ""),
			cover: al.picUrl ?? "",
			desc: normalizeAlbumDescription(al.description) || normalizeAlbumDescription(al.desc),
			artist: String(al.artist?.name ?? al.artists?.[0]?.name ?? ""),
			artistId: al.artist?.id ?? al.artists?.[0]?.id,
			// Apple Music 专辑页会显示发行年份与版权信息
			publishTime: Number(al.publishTime ?? 0),
			company: String(al.company ?? ""),
			songs: mergeNativeArtistRows(
				nativeCatalogRows(res?.songs, data?.songs).map(catalogSong).filter((row): row is SongView => !!row),
				nativeCatalogRows(al.songs).map(catalogSong).filter((row): row is SongView => !!row),
				1000,
			),
		};
	},

	/** 艺人详情：/api/artist/v3/detail + /api/artist/albums/{id}（bundle 实证） */
	async artist(id: string, canRead: () => boolean = () => true) {
		if (!nativeCatalogId(id) || !canRead()) return null;
		// /api/artist/v3/detail 匿名实测 400 → /api/v1/artist/{id}（CDP 实测 code 200）
		const res = await getCatalogDetail(`/api/v1/artist/${id}`, {}, value => !!catalogDetailEntity(value, "artist", id));
		if (!canRead()) return null;
		const page = nativeCatalogData(res);
		const artist = catalogDetailEntity(res, "artist", id);
		if (!artist) return null;
		// 专辑列表是"附加信息"，不能因为它失败就把整页（含头像）一起判死。
		// 之前这里是裸 await：albums 接口偶尔 4xx/超时 → artist() 整体 reject
		// → 页面拿不到 cover → 头像变灰块（用户报「艺人头像有时候不显示」）。
		const albumsRes = await getCatalogDetail(`/api/artist/albums/${id}`, {
			offset: 0,
			limit: 30,
		}, value => catalogArtistRelated(value, id, "albums"));
		if (!canRead()) return null;
		const albumsData = nativeCatalogData(albumsRes);
		return {
			...nativeArtistMain(artist),
			hotSongs: mergeNativeArtistRows(nativeCatalogRows(page?.hotSongs, res?.hotSongs)
				.map(catalogSong).filter((row): row is SongView => !!row), [], 300),
			albums: mergeNativeArtistRows(nativeCatalogRows(albumsData?.hotAlbums, albumsData?.albums, albumsRes?.hotAlbums)
				.map(readNativeArtistAlbum).filter((row): row is NativeArtistAlbum => !!row), [], 200),
		};
	},

	async artistHeader(id: string) {
		if (!nativeCatalogId(id)) return null;
		const response = await getCatalogDetail<unknown>("/api/artist/head/info/get", { id }, value => {
			const header = nativeArtistHeader(value, id);
			return !!(header && (header.name || header.avatar || header.cover || header.bio || header.profile));
		});
		return nativeArtistHeader(response, id);
	},

	/**
	 * 只要艺人头像：轻量端点 + 一次重试。
	 *
	 * 实测（CDP 直接打接口）：
	 * - `/api/v1/artist/{id}` 返回 89 KB，`artist` 里**没有 cover / img1v1Url**，
	 *   图在 `artist.picUrl`（`https://p4.music.126.net/...`）。原来只读
	 *   `cover ?? img1v1Url` → 永远拿到 ""，资料库 30 个艺人全退回首字占位。
	 * - `/api/artist/head/info/get?id=` 只有 687 字节，直接给 `cover` 和 `avatar`，
	 *   30 个艺人从 2.7 MB 降到 20 KB。
	 * 所以优先走 head/info，拿不到再退回 v1 读 picUrl。
	 */
	async artistAvatar(id: string): Promise<string> {
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				const head = await get<any>("/api/artist/head/info/get", { id });
				const url = pickArtistImg(head?.data?.artist) || pickArtistImg(head?.artist);
				if (url) return url;
				const res = await get<any>(`/api/v1/artist/${id}`);
				const url2 = pickArtistImg(res?.artist);
				if (url2) return url2;
			} catch {
				/* 第一次失败就退避重试一次 */
			}
			await new Promise((r) => setTimeout(r, 280));
		}
		return "";
	},

	/** 批量歌曲详情：/api/song/detail（YPM api/track.js 同族） */
	async songsDetail(ids: string[]): Promise<SongView[]> {
		if (!ids.length) return [];
		const res = await get<any>("/api/song/detail", { ids: JSON.stringify(ids) });
		return (res?.songs ?? []).map(songFromRaw).filter(Boolean) as SongView[];
	},

	/** 搜索建议：/api/search/suggest/pc（bundle + YPM 同族端点） */
	async searchSuggest(kw: string) {
		if (!kw.trim()) return null;
		const res = await get<any>("/api/search/suggest/pc", { s: kw }, { cache: false });
		return res?.data ?? null;
	},

	/** 同源已有建议接口；只在用户有意输入时调用，不做持久缓存，不记录搜索词。 */
	async searchSidebarSuggest(kw: string, signal?: AbortSignal): Promise<SearchSuggestion[]> {
		if (!canSuggestSearch(kw) || signal?.aborted) return [];
		const prefix = kw.trim();
		const ctrl = new AbortController();
		const stop = () => ctrl.abort();
		signal?.addEventListener("abort", stop, { once: true });
		const deadline = performance.now() + SUGGEST_TIMEOUT_MS;
		const stopped = () => ctrl.signal.aborted || performance.now() >= deadline;
		const timer = setTimeout(stop, SUGGEST_TIMEOUT_MS);
		try {
			// The unused quick-suggest hop can return an application-level 404.
			// Only ask NetEase's existing artist category; Enter still does the full search.
			const url = new URL("/api/cloudsearch/pc", BASE);
			url.search = new URLSearchParams({ s: prefix, type: "100", limit: String(SUGGEST_LIMIT), offset: "0" }).toString();
			if (stopped()) return [];
			const response = await fetch(url.href, {
				credentials: "include", referrerPolicy: "no-referrer", redirect: "error", cache: "no-store", signal: ctrl.signal,
			});
			if (response.status !== 200 || response.headers.has("Retry-After") || stopped()) return [];
			const result: unknown = await response.json();
			return stopped() ? [] : readArtistCompletions(result, prefix);
		} catch {
			return [];
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", stop);
		}
	},

	/** 综合搜索（搜索页分组结果，DESIGN-SPEC-HIG 二：分类呈现）：
	 * 四类并行（CDP 实测匿名 1/100/10/1000 全 200；1018 匿名返回空不用） */
	async searchAll(kw: string, limit = 20) {
		const [songs, artists, albums, playlists] = await Promise.all([
			this.search(kw, 1, limit),
			this.search(kw, 100, limit),
			this.search(kw, 10, limit),
			this.search(kw, 1000, limit),
		]);
		return {
			songs: songs?.songs ?? [],
			artists: artists?.artists ?? [],
			albums: albums?.albums ?? [],
			playlists: playlists?.playlists ?? [],
		};
	},

	/** 搜索结果：/api/cloudsearch/pc（bundle 实证字符串）。type：1 歌曲 10 专辑 100 歌手 1000 歌单 */
	async search(kw: string, type = 1, limit = 30, offset = 0) {
		const res = await get<any>("/api/cloudsearch/pc", {
			s: kw,
			type,
			limit,
			offset,
		});
		const r = res?.data ?? res?.result ?? null;
		if (!r) return null;
		return {
			songs: (r.songs ?? []).map(songFromRaw).filter(Boolean) as SongView[],
			playlists: r.playlists ?? [],
			albums: (r.albums ?? []).map((a: any) => ({
				id: String(a.id ?? ""),
				name: String(a.name ?? ""),
				cover: a.picUrl ?? "",
				artist: String(a.artist?.name ?? ""),
			})),
			artists: (r.artists ?? []).map((a: any) => ({
				id: String(a.id ?? ""),
				name: String(a.name ?? ""),
				cover: a.picUrl ?? a.img1v1Url ?? "",
			})),
			total: Number(r.songCount ?? r.total ?? 0),
		};
	},

	/** 歌单广场：/api/top/playlist（YPM 同族端点） */
	async topPlaylists(limit = 30, order = "hot", cat = "") {
		const res = await get<any>("/api/top/playlist", { limit, order, cat });
		return (res?.playlists ?? []).map((p: any) => ({
			id: String(p.id ?? ""),
			name: String(p.name ?? ""),
			cover: p.coverImgUrl ?? p.picUrl ?? "",
			playCount: Number(p.playCount ?? 0),
		}));
	},

	/** 排行榜：/api/toplist（YPM api/others.js 同族） */
	async toplists() {
		const res = await get<any>("/api/toplist");
		return (res?.list ?? []).map((l: any) => ({
			id: String(l.id ?? ""),
			name: String(l.name ?? ""),
			cover: l.coverImgUrl ?? l.picUrl ?? "",
			updateFrequency: String(l.updateFrequency ?? ""),
		}));
	},

	/** 每日推荐（约每日 30 首）：
	 * 端点取证 amui/.ncm-unpacked app.chunk：`Object(r.a)({url:"/api/v3/discovery/recommend/songs",…})`
	 * 实机 CDP 实测：匿名 fetch 返回 code 200 + data.dailySongs(34)（游客推荐可用） */
	async dailyRecommend(): Promise<SongView[] | null> {
		const res = await get<any>("/api/v3/discovery/recommend/songs", { limit: 30 });
		const songs = res?.data?.dailySongs ?? res?.recommend ?? [];
		if (!Array.isArray(songs) || !songs.length) return null;
		return songs.map(songFromRaw).filter(Boolean) as SongView[];
	},

	/** 推荐歌单：/api/personalized（YPM 同族，兜底用） */
	async personalized(limit = 30) {
		const res = await get<any>("/api/personalized", { limit });
		return (res?.result ?? []).map((p: any) => ({
			id: String(p.id ?? ""),
			name: String(p.name ?? ""),
			cover: p.picUrl ?? "",
			playCount: Number(p.playCount ?? 0),
		}));
	},

	/** 新碟：/api/discovery/new/albums/area（bundle 实证字符串） */
	async newAlbums(area = "ALL", limit = 30) {
		const res = await get<any>("/api/discovery/new/albums/area", {
			area,
			limit,
			offset: 0,
			total: true,
		});
		return (res?.albums ?? res?.data?.albums ?? []).map((a: any) => ({
			id: String(a.id ?? ""),
			name: String(a.name ?? ""),
			cover: a.picUrl ?? "",
			artist: String(a.artist?.name ?? ""),
		}));
	},

	/** 用户歌单：/api/user/playlist（YPM api/user.js 同族） */
	async userPlaylists(uid: number) {
		const res = await get<any>("/api/user/playlist", { uid, limit: 100 });
		return (res?.playlist ?? []).map((p: any) => ({
			id: String(p.id ?? ""),
			name: String(p.name ?? ""),
			cover: p.coverImgUrl ?? p.picUrl ?? "",
			creatorUid: Number(p.creator?.userId ?? 0),
		}));
	},

	/** 评论：/api/v1/resource/comments/R_SO_4_{id}（amui/src/comment-popup.ts:56 实证） */
	/** 评论第 1 页：热评 + 首页最新（P4：此前只给热评 30 条，用户要求全部评论） */
	async comments(songId: string): Promise<{ total: number; hot: any[]; items: any[] } | null> {
		const res = await get<any>(
			`/api/v1/resource/comments/R_SO_4_${songId}`,
			{ limit: 30, offset: 0 },
			{ cache: false },
		);
		const data = (res as any)?.data ?? res;
		if (!data) return null;
		return {
			total: Number(data.totalCount ?? data.total ?? 0),
			hot: data.hotComments ?? [],
			items: data.comments ?? [],
		};
	},
	/** 评论翻页（offset 递增，直到拉满 total） */
	async commentsPage(songId: string, offset: number, limit = 30): Promise<any[] | null> {
		const res = await get<any>(
			`/api/v1/resource/comments/R_SO_4_${songId}`,
			{ limit, offset },
			{ cache: false },
		);
		const data = (res as any)?.data ?? res;
		return data ? (data.comments ?? []) : null;
	},

	/** 艺人全部热门歌曲：/api/v2/artist/songs（bundle 实证，分页拉全，P8）
	 * 返回 SongView[]（songFromRaw 兼容字段 ar/al/dt）。 */
	async artistAllSongs(id: string, cap = 300, canRead: () => boolean = () => true): Promise<SongView[] | null> {
		if (!nativeCatalogId(id) || !Number.isInteger(cap) || cap < 1) return null;
		const out: SongView[] = [];
		const known = new Set<string>();
		let offset = 0;
		for (let page = 0; page < 6; page++) {
			if (!canRead()) return null;
			const res = await get<any>(
				"/api/v2/artist/songs",
				{ id, offset, limit: 100, order: "hot" },
				{ cache: false },
			);
			if (!canRead()) return null;
			const data = nativeCatalogData(res);
			if (!data) break;
			const list = nativeCatalogRows(data.songs, res?.songs);
			for (const raw of list) {
				const song = catalogSong(raw);
				if (!song || known.has(song.id)) continue;
				out.push(song);
				known.add(song.id);
				if (out.length === cap) break;
			}
			offset += list.length;
			const total = Number(data.total ?? res?.total ?? 0);
			if (!list.length || out.length >= cap || (total > 0 && offset >= total) ||
				(data.more ?? data.hasMore ?? res?.more ?? res?.hasMore) === false) break;
		}
		return out.length ? out : null;
	},

	/** 艺人专辑全量：/api/artist/albums/{id} 分页拉全（P8：此前 limit30 只有几页） */
	async artistAllAlbums(id: string, cap = 200, canRead: () => boolean = () => true): Promise<NativeArtistAlbum[] | null> {
		if (!nativeCatalogId(id) || !Number.isInteger(cap) || cap < 1) return null;
		const out: NativeArtistAlbum[] = [];
		const known = new Set<string>();
		let offset = 0;
		for (let page = 0; page < 4; page++) {
			if (!canRead()) return null;
			const res = await get<any>(
				`/api/artist/albums/${id}`,
				{ offset, limit: 60 },
				{ cache: false },
			);
			if (!canRead()) return null;
			const data = nativeCatalogData(res);
			if (!data) break;
			const list = nativeCatalogRows(data.hotAlbums, data.albums, res?.hotAlbums, res?.albums);
			for (const raw of list) {
				const album = readNativeArtistAlbum(raw);
				if (!album || known.has(album.id)) continue;
				out.push(album);
				known.add(album.id);
				if (out.length === cap) break;
			}
			offset += list.length;
			const total = Number(data.total ?? res?.total ?? 0);
			if (!list.length || out.length >= cap || (total > 0 && offset >= total) ||
				(data.more ?? data.hasMore ?? res?.more ?? res?.hasMore) === false) break;
		}
		return out.length ? out : null;
	},

	/** 艺人介绍：/api/artist/introduction/{id}（bundle 实证字符串） */
	async artistIntro(id: string): Promise<string> {
		if (!nativeCatalogId(id)) return "";
		const res = await getCatalogDetail<unknown>("/api/artist/introduction/" + id, {}, value => catalogArtistRelated(value, id, "intro"));
		return nativeArtistBiography(res);
	},

	/** 最近播放：/api/play-record/song/list（bundle 实证字符串）。
	 * 实机已证 web fetch 无凭据（orphues:// origin，cookie 不附）→ 需要登录的端点会失败，
	 * 调用方必须准备 store 兜底（当前播放队列）。 */
	async recentSongs(limit = 100): Promise<SongView[] | null> {
		const res = await get<any>("/api/play-record/song/list", { limit }, { cache: false });
		if (!res) return null;
		const list = res?.data?.list ?? res?.list ?? [];
		const songs = list
			.map((x: any) => songFromRaw(x?.data ?? x?.song ?? x))
			.filter(Boolean) as SongView[];
		return songs.length ? songs : null;
	},

	/**
	 * 私人 FM。
	 *
	 * 【修正】原来打的是 `/api/content/scene/fm/play/list`（场景接口，要登录态 + 场景参数），
	 * 拿不到就降级成“当前队列”，页面上只能看到几首歌 + 一句“需要登录凭据”。
	 * 原生 bundle 里真正的私人 FM 是 `/api/v1/radio/get`（`Zi = (imageFm=1, mode?, sourceIds?)`），
	 * 实测 `GET /api/v1/radio/get?imageFm=1` 直接返回 code 200。
	 * 它一次只给 3 首，且每次调用返回的是**不同的**下一批，所以这里连续拉多批拼起来。
	 */
	async fmList(batches = 8): Promise<SongView[] | null> {
		const seen = new Set<string>();
		const songs: SongView[] = [];
		for (let i = 0; i < batches; i++) {
			const res = await get<any>(
				"/api/v1/radio/get",
				{ imageFm: 1 },
				{ cache: false },
			);
			const list = res?.data;
			if (!Array.isArray(list) || list.length === 0) break;
			for (const raw of list) {
				const s = songFromRaw(raw);
				if (s && s.id && !seen.has(s.id)) {
					seen.add(s.id);
					songs.push(s);
				}
			}
		}
		return songs.length ? songs : null;
	},
};

/**
 * 取单曲播放直链（真·双轨交叉用）。
 * 端点 /api/song/enhance/player/url/v1，同源 fetch（credentials:include）。
 * 先 exhigh 再 standard 兜底；**不缓存**——直链带时效签名，缓存会过期 403。
 * 取不到（版权/试听/未登录）→ null，调用方退回单流淡出。
 */
type SongUrlRetryScope = {
	signal: AbortSignal;
	current: () => boolean;
	// Time still useful for a B lookup, not authority to start playback.
	retryBudgetMs: () => number;
	claimRetry: () => boolean;
};
type SongUrlResult =
	| { kind: "ready"; url: string }
	| { kind: "empty" | "terminal" | "transient" };

const SONG_URL_ATTEMPT_MS = 8000;
const SONG_URL_BUDGET_MS = 16000;
const SONG_URL_RETRY_WAIT_MS = 220;
const SONG_URL_RETRY_MIN_MS = 600;
const SONG_URL_TRANSIENT_HTTP = new Set([408, 500, 502, 503, 504]);

function songUrlCurrent(scope: SongUrlRetryScope): boolean {
	try { return !scope.signal.aborted && scope.current(); }
	catch { return false; }
}
function waitSongUrlRetry(scope: SongUrlRetryScope): Promise<boolean> {
	return new Promise(resolve => {
		if (!songUrlCurrent(scope)) { resolve(false); return; }
		const finish = (allowed: boolean) => {
			clearTimeout(timer);
			scope.signal.removeEventListener("abort", abort);
			resolve(allowed);
		};
		const abort = () => finish(false);
		const timer = setTimeout(() => finish(songUrlCurrent(scope)), SONG_URL_RETRY_WAIT_MS);
		scope.signal.addEventListener("abort", abort, { once: true });
		if (scope.signal.aborted) abort();
	});
}
async function askScopedSongUrl(
	request: string, id: string, scope: SongUrlRetryScope, budget: number, recovered: boolean,
): Promise<SongUrlResult> {
	if (!songUrlCurrent(scope) || budget <= 0) return { kind: "terminal" };
	const controller = new AbortController();
	const abort = () => controller.abort();
	let timedOut = false;
	const deadline = performance.now() + Math.min(SONG_URL_ATTEMPT_MS, budget);
	const expired = () => timedOut || performance.now() >= deadline;
	scope.signal.addEventListener("abort", abort, { once: true });
	const timer = setTimeout(() => { timedOut = true; abort(); }, Math.min(SONG_URL_ATTEMPT_MS, budget));
	let scopeLost = false;
	let scopeTimer: ReturnType<typeof setTimeout> | undefined;
	const alive = () => !scopeLost && songUrlCurrent(scope);
	const watchScope = () => {
		if (!alive()) {
			scopeLost = true;
			abort();
			return;
		}
		// Hidden windows may stop sending native ticks. Revoke the request even
		// on a quiet renderer, without polling the network or the media element.
		scopeTimer = setTimeout(watchScope, 250);
	};
	scopeTimer = setTimeout(watchScope, 250);
	try {
		if (!alive()) return { kind: "terminal" };
		const res = await fetch(request, { credentials: "include", cache: "no-store", redirect: "manual", signal: controller.signal });
		if (!alive()) return { kind: "terminal" };
		// Never retry an auth redirect, rate limit, off-origin request, or rights error.
		if (res.redirected || res.type === "opaqueredirect" || (res.url && new URL(res.url).origin !== BASE)) {
			return { kind: "terminal" };
		}
		if (!res.ok) return { kind: !res.headers.has("Retry-After") && SONG_URL_TRANSIENT_HTTP.has(res.status)
			? "transient" : "terminal" };
		if (expired()) return { kind: "terminal" };
		const body = await res.json() as {
			code?: number;
			data?: { id?: number | string; code?: number; url?: string | null; freeTrialInfo?: unknown }[];
		} | null;
		if (!alive()) return { kind: "terminal" };
		if (!body || (body.code !== undefined && body.code !== 200) || !Array.isArray(body.data)) return { kind: "terminal" };
		if (body.data.length === 0) return { kind: expired() ? "terminal" : "empty" };
		if (body.data.length !== 1) return { kind: "terminal" };
		const row = body.data[0];
		if (!row || (row.code !== undefined && row.code !== 200) || row.freeTrialInfo ||
			(row.id !== undefined && String(row.id) !== id) ||
			(recovered && String(row.id ?? "") !== id)) return { kind: "terminal" };
		if (expired()) return { kind: "terminal" };
		if (row.url === null || row.url === undefined || row.url === "") return { kind: "empty" };
		if (typeof row.url !== "string") return { kind: "terminal" };
		const media = new URL(row.url);
		if ((media.protocol !== "https:" && media.protocol !== "http:") || media.username || media.password) {
			return { kind: "terminal" };
		}
		if (recovered && media.hostname !== "music.163.com" &&
			media.hostname !== "music.126.net" && !media.hostname.endsWith(".music.126.net")) {
			return { kind: "terminal" };
		}
		return { kind: "ready", url: row.url };
	} catch (error) {
		if (!alive()) return { kind: "terminal" };
		// A generic rejection can mean denied CORS/policy or malformed content.
		// Retry only when this request actually observed our own timeout abort.
		return { kind: timedOut && controller.signal.aborted && (error as { name?: string } | null)?.name === "AbortError"
			? "transient" : "terminal" };
	} finally {
		clearTimeout(timer);
		clearTimeout(scopeTimer);
		scope.signal.removeEventListener("abort", abort);
	}
}
async function getScopedSongUrl(id: string, scope: SongUrlRetryScope): Promise<string | null> {
	const deadline = performance.now() + SONG_URL_BUDGET_MS;
	const remaining = () => deadline - performance.now();
	const retryBudget = () => {
		try { return Math.min(remaining(), scope.retryBudgetMs()); }
		catch { return 0; }
	};
	let retried = false;
	for (const level of ["exhigh", "standard"] as const) {
		const params = new URLSearchParams({ ids: JSON.stringify([id]), level, encodeType: "flac" });
		const url = BASE + "/api/song/enhance/player/url/v1?" + params.toString();
		let result = await askScopedSongUrl(url, id, scope, remaining(), false);
		if (result.kind === "transient" && !retried &&
			retryBudget() >= SONG_URL_RETRY_WAIT_MS + SONG_URL_RETRY_MIN_MS && await waitSongUrlRetry(scope)) {
			const budget = retryBudget();
			if (budget < SONG_URL_RETRY_MIN_MS || !songUrlCurrent(scope) || !scope.claimRetry()) return null;
			retried = true;
			result = await askScopedSongUrl(url, id, scope, budget, true);
		}
		if (!songUrlCurrent(scope) || remaining() <= 0) return null;
		if (result.kind === "ready") return !retried || retryBudget() >= SONG_URL_RETRY_MIN_MS ? result.url : null;
		// An explicit 200 without a stream may fall back to the ordinary standard
		// tier; errors and denials never change tier or provider as a retry.
		if (result.kind !== "empty" || retried) return null;
	}
	return null;
}

export async function getSongUrl(songId: string | number, scope?: SongUrlRetryScope): Promise<string | null> {
	const id = String(songId);
	if (scope) return getScopedSongUrl(id, scope);
	const tryLevel = async (level: "exhigh" | "standard"): Promise<string | null> => {
		const res = await get<any>(
			"/api/song/enhance/player/url/v1",
			{ ids: JSON.stringify([id]), level, encodeType: "flac" },
			{ cache: false },
		);
		const url = res?.data?.[0]?.url;
		return typeof url === "string" && url ? url : null;
	};
	return (await tryLevel("exhigh")) ?? (await tryLevel("standard"));
}
