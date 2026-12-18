import { playback, useNCMStore } from "./store";

export interface LyricsTrackSnapshot {
  id: string;
  title: string;
  artists: string;
  albumId?: string; albumTitle?: string;
  cover: string;
  positionMs: number;
  durationMs: number;
  paused: boolean;
}
export interface LyricsText {
  lrc: string;
  yrc: string;
  tlyric: string;
}
interface PublicLyricsSource {
  read(): LyricsTrackSnapshot | null;
  artworkForQueued(id:string): LyricsTrackSnapshot | null;
  readLyrics(id: string, signal?: AbortSignal): Promise<LyricsText | null>;
}
declare global {
  interface Window { amsPublicLyricsSource?: PublicLyricsSource }
}

const MAX_TEXT = 1_000_000;
function lyricField(value: unknown): string {
  if (!value || typeof value !== "object") return "";
  const raw = (value as { lyric?: unknown }).lyric;
  return typeof raw === "string" && raw.length <= MAX_TEXT ? raw : "";
}

function coverURL(value: string): string {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return "";
    if (!(/(?:^|\.)music\.126\.net$/i.test(url.hostname) || /(?:^|\.)music\.163\.com$/i.test(url.hostname))) return "";
    url.protocol = "https:";
    return url.href;
  } catch { return ""; }
}

function millis(value: number): number {
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

export function installPublicLyricsBridge() {
  const state = useNCMStore();
  let alive = true;
  const lastOK = new Map<string, LyricsText>();
  let outstanding: AbortController | null = null;
  const bridge: PublicLyricsSource = Object.freeze({
    read() {
      if (!alive) return null;
      const track=state.track, owned=state.toolbarArtwork;
      const id=owned?.id || track?.id || "";
      if (!/^[1-9]\d{0,19}$/.test(id)) return null;
      const attached=track?.id===id && (!track.metadataTrackId || track.metadataTrackId===id);
      // The resource changes before stale transport metadata, or vice versa. Never resurrect the previous ID/album.
      // When not yet bound, read only the matching queue row; neutral metadata is preferable to a flash.
      const queued=attached ? null : bridge.artworkForQueued(id);
      return {
        id, title:attached?track.name:queued?.title??"", artists:attached?track.artists:queued?.artists??"",
        albumId:attached?String(track.albumId??""):queued?.albumId??"", albumTitle:attached?track.albumName??"":queued?.albumTitle??"",
        cover:coverURL(owned?.id===id?owned.url:queued?.cover??(attached?track.cover:"")),
        positionMs:millis(playback.position), durationMs:millis(attached?track.durationMs:queued?.durationMs??0), paused:playback.paused,
      };
    },
    artworkForQueued(id: string) {
      if (!alive || !/^[1-9]\d{0,19}$/.test(id)) return null;
      const row=state.queue.find(q => q.track && String(q.track.id)===id);
      const t=row?.track;
      if (!t || String(t.id)!==id) return null;
      return { id, title:t.name, artists:(t.artists??[]).map(a=>a.name).filter(Boolean).join(" / "),
        albumId:String(t.album?.id??""), albumTitle:t.album?.name??"", cover:coverURL(t.album?.picUrl??""),
        durationMs:millis(t.duration??0), positionMs:0, paused:true };
    },
    async readLyrics(id: string, signal?: AbortSignal) {
      const isCurrent = () => alive && (state.toolbarArtwork?.id || state.track?.id) === id && !signal?.aborted;
      if (!/^\d{1,20}$/.test(id) || !isCurrent()) return null;
      const cached = lastOK.get(id);
      if (cached) return { ...cached };
      outstanding?.abort();
      const request = new AbortController();
      outstanding = request;
      const abort = () => request.abort();
      const timeout = window.setTimeout(abort, 6500);
      signal?.addEventListener("abort", abort, { once: true });
      const url = new URL("https://music.163.com/api/song/lyric/v1");
      url.search = new URLSearchParams({ id, lv: "0", yv: "0", tv: "0", ytv: "0", cp: "false" }).toString();
      try {
        if (!isCurrent()) return null;
        const response = await fetch(url, { credentials: "include", redirect: "error", signal: request.signal });
        if (!response.ok || !isCurrent() || request.signal.aborted) return null;
        const result = await response.json() as Record<string, unknown>;
        if (!isCurrent() || request.signal.aborted || !result || Number(result.code) !== 200) return null;
        const yrcTranslation = lyricField(result.ytlrc);
        const text = { lrc: lyricField(result.lrc), yrc: lyricField(result.yrc), tlyric: yrcTranslation || lyricField(result.tlyric) };
        if (lastOK.size >= 12) {
          const oldest = lastOK.keys().next().value;
          if (oldest !== undefined) lastOK.delete(oldest);
        }
        lastOK.set(id, text);
        return { ...text };
      } catch { return null; }
      finally {
        window.clearTimeout(timeout);
        signal?.removeEventListener("abort", abort);
        if (outstanding === request) outstanding = null;
      }
    },
  });
  window.amsPublicLyricsSource = bridge;
  return () => {
    alive = false;
    outstanding?.abort();
    lastOK.clear();
    if (window.amsPublicLyricsSource === bridge) delete window.amsPublicLyricsSource;
  };
}
