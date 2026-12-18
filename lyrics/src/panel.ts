/* SPDX-License-Identifier: GPL-3.0-only */
import { LyricPlayer } from "../vendor/amll-core/src/lyric-player";
import { parseLyrics, type LyricPayload } from "./parser";

import { mountConfirmedStill } from "./animated-artwork/confirmed-still";
import { mountMotion } from "./animated-artwork/public-controller";
import {createVisuals,visualsCSS} from "./visuals";
import motionStyle from "./animated-artwork/layer.sass";

type Snapshot = {
  albumId?: string; albumTitle?: string;
  id: string; title: string; artists: string; cover: string;
  positionMs: number; durationMs: number; paused: boolean;
};
type Bridge = { artworkForQueued?(id:string): Snapshot | null; read(): Snapshot | null; readLyrics(id: string, signal?: AbortSignal): Promise<LyricPayload | null> };

declare global { interface Window { amsPublicLyricsSource?: Bridge } }

const OPEN = "amll-lyric-page-open";
const OPENED = "amll-lyric-page-opened";
const CLOSED = "amll-lyric-page-closed";
const CSS = `
#amll-view[data-ams-public-lyrics] {
  position: fixed; inset: 0; z-index: 2000; overflow: hidden;
  padding: 18px max(24px,4vw) 24px; box-sizing: border-box;
  display: grid; grid-template: auto minmax(0,1fr) / minmax(140px, 34%) minmax(0,1fr);
  align-items: stretch; column-gap: clamp(24px, 5vw, 100px);
  background: radial-gradient(ellipse at 14% 20%, #473846, #242330 58%, #171722);
  color: #f9f7fb; font-family: "Segoe UI Variable", "Microsoft YaHei UI", system-ui, sans-serif;
}
body:not(.amll-lyric-page-open):not(.ams-lyric-sliding) #amll-view[data-ams-public-lyrics] {
  visibility: hidden; pointer-events: none;
}
#amll-view[data-ams-public-lyrics] .amslp-header {
  grid-column: 1 / -1; display: flex; align-items: center; min-height: 40px;
}
#amll-view[data-ams-public-lyrics] .amslp-close {
  border: 1px solid #ffffff2f; border-radius: 9px; padding: 6px 12px;
  background: #ffffff15; color: inherit; font: inherit; line-height: 1.2; cursor: pointer;
}
#amll-view[data-ams-public-lyrics] .amslp-close:focus-visible { outline: 2px solid #ff92b5; }
#amll-view[data-ams-public-lyrics] .amslp-info {
  align-self: center; min-width: 0; padding: 0 4px;
}
#amll-view[data-ams-public-lyrics] .amslp-cover {
  display: block; width: min(100%, 48vh); aspect-ratio: 1; object-fit: cover; margin: 0 0 18px;
  border-radius: 13px; box-shadow: 0 18px 50px #0006;
}
#amll-view[data-ams-public-lyrics] .amslp-cover[hidden], #amll-view[data-ams-public-lyrics] .amslp-status[hidden] { display: none; }
#amll-view[data-ams-public-lyrics] .amslp-title { font-size: clamp(20px, 3.2vw, 44px); font-weight: 680; overflow-wrap: anywhere; }
#amll-view[data-ams-public-lyrics] .amslp-artist { margin-top: 3px; color: #dfdbe4; overflow-wrap: anywhere; }
#amll-view[data-ams-public-lyrics] .amslp-area {
  position: relative; min-height: 0; min-width: 0; overflow: hidden;
  --amll-lyric-player-font-size: clamp(21px, 4vw, 62px);
}
#amll-view[data-ams-public-lyrics] .amslp-area > :last-child:not(.amslp-status) {
  position: absolute; inset: 0; box-sizing: border-box; width: 100%; height: 100%; margin: 0;
}
#amll-view[data-ams-public-lyrics] .amslp-status {
  display: flex; align-items: center; height: 100%; color: #dfdbe4; font-size: 16px;
}
@media (max-width: 580px) {
  #amll-view[data-ams-public-lyrics] { grid-template: auto auto minmax(0,1fr) / minmax(0,1fr); row-gap: 8px; }
  #amll-view[data-ams-public-lyrics] .amslp-info { padding: 0; display: inline-grid; grid-template-columns: auto 1fr; column-gap: 12px; align-items: center; }
  #amll-view[data-ams-public-lyrics] .amslp-cover { width: 54px; margin: 0; grid-row: span 2; }
}
`;

function make(tag: string, css: string, text = "") {
  const element = document.createElement(tag);
  element.className = css;
  element.textContent = text;
  return element;
}
function coverURL(value: string): string {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port ||
        !/(?:^|\.)(?:music\.126\.net|music\.163\.com)$/.test(url.hostname)) return "";
    return url.href;
  } catch { return ""; }
}

export function mountPublicLyrics(): () => void {
  if (!document.body || document.getElementById("amll-view")) return () => {};
  const style = document.createElement("style");
  style.id = "ams-public-lyrics-style";
  style.textContent = CSS + visualsCSS + motionStyle + `
#amll-view[data-ams-public-lyrics] .amslp-stage{grid-column:1/-1;grid-row:2;min-height:0;display:grid;grid-template-columns:minmax(140px,34%) minmax(0,1fr);column-gap:clamp(24px,5vw,100px);isolation:isolate}
#amll-view .amslp-cover-frame{position:relative;width:min(100%,48vh);aspect-ratio:1;margin:0 0 18px;border-radius:13px}
#amll-view .amslp-cover-frame>.amslp-cover{position:absolute;inset:0;width:100%;height:100%;margin:0}
#amll-view .amslp-cover-frame>.amll-mix-motion,#amll-view .amslp-incoming-still{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;pointer-events:none;border-radius:inherit}
#amll-view .amslp-incoming-still{z-index:2}#amll-view .amll-mix-motion{z-index:3}
#amll-view .amslp-motion-control{position:relative;z-index:2;margin-inline-start:auto}
#amll-view .amslp-motion-control summary{cursor:pointer;font-size:14px}#amll-view .amslp-motion-control div{position:absolute;right:0;top:100%;width:min(21rem,72vw);background:#272733;color:white;padding:12px;border-radius:12px;box-shadow:0 4px 16px #0006}#amll-view .amslp-motion-control p{margin:0 0 8px;font-size:13px}
@media(max-width:580px){#amll-view[data-ams-public-lyrics] .amslp-stage{grid-template: auto minmax(0,1fr)/minmax(0,1fr);row-gap:8px;grid-row:2/-1}#amll-view .amslp-cover-frame{width:54px;margin:0;grid-row:span 2}}
`;
  document.head.append(style);
  const root = make("section", "");
  root.id = "amll-view";
  root.dataset.amsPublicLyrics = "1";
  root.setAttribute("aria-label", "正在播放的歌词");
  root.setAttribute("aria-hidden", "true");
  const header = make("div", "amslp-header");
  const close = make("button", "amslp-close", "返回") as HTMLButtonElement;
  close.type = "button";
  header.append(close);
  const info = make("div", "amslp-info");
  const title = make("div", "amslp-title");
  const artist = make("div", "amslp-artist");
  const frameBox=make("div","amll-cover-image amslp-cover-frame");
  const still=mountConfirmedStill(frameBox); info.append(frameBox, title, artist);
  const area = make("div", "amslp-area");
  const status = make("div", "amslp-status", "等待播放");
  status.setAttribute("role", "status");
  area.append(status);
  const stage=make("div","amslp-stage lyric-player-horizonal");
  stage.append(info,area); root.append(header,stage);
  const motion=mountMotion(frameBox,header,coverURL,id=>window.amsPublicLyricsSource?.artworkForQueued?.(id)??null);
  document.body.append(root);
  const visuals=createVisuals(root);

  let isOpen = false;
  let player: LyricPlayer | null = null;
  let sample: Snapshot | null = null;
  let previousID = "";
  let lastPosition = -1;
  let tickAt = 0;
  let raf = 0;
  let timer = 0;
  let unload = 0;
  let drawUntil = 0;
  let controller: AbortController | null = null;
  let waiting = false;
  let lyricCount = 0;
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
  const now = () => performance.now();
  const setStatus = (message: string) => {
    if (status.textContent !== message) status.textContent = message;
    status.hidden = !message;
  };
  const resetRaf = () => {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    tickAt = 0;
  };
  const stopPoll = () => {
    if (timer) window.clearTimeout(timer);
    timer = 0;
    resetRaf();
  };
  const createPlayer = () => {
    const p = new LyricPlayer();

    p.setAlignPosition(0.43);
    area.append(p.getElement());
    p.calcLayout(true, true);
    return p;
  };
  const frame = (at: number) => {
    raf = 0;
    if (!isOpen || document.hidden || !player || !lyricCount) return;
    player.update(tickAt ? Math.max(0, Math.min(at - tickAt, 48)) : 0);
    tickAt = at;
    if (at < drawUntil) raf = requestAnimationFrame(frame);
  };
  const wakeDraw = () => {
    drawUntil = now() + (reduce.matches ? 80 : 450);
    if (!raf && !document.hidden && lyricCount) raf = requestAnimationFrame(frame);
  };
  const assignTime = (position: number, seek: boolean) => {
    if (!player || !lyricCount || !Number.isFinite(position)) return;
    position = Math.max(0, Math.round(position));
    if (position === lastPosition && !seek) return;
    const jump = lastPosition >= 0 && (position < lastPosition - 200 || position > lastPosition + 550);
    player.setCurrentTime(position, seek || jump);
    lastPosition = position;
    wakeDraw();
  };
  const load = (source: Bridge, s: Snapshot) => {
    controller?.abort();
    const task = controller = new AbortController();
    waiting = true;
    setStatus("正在读取歌词…");
    Promise.resolve().then(() => source.readLyrics(s.id, task.signal)).then(payload => {
      if (!isOpen || previousID !== s.id || task.signal.aborted) return;
      const lines = parseLyrics(payload);
      lyricCount = lines.length;
      player?.setLyricLines(lines);
      player?.calcLayout(true, true);
      lastPosition = -1;
      assignTime(sample?.positionMs ?? s.positionMs, true);
      setStatus(lines.length ? "" : "暂无歌词");
    }, () => {
      if (isOpen && previousID === s.id && !task.signal.aborted) setStatus("暂时无法读取歌词");
    }).finally(() => { if (controller === task) waiting = false; });
  };
  const poll = () => {
    timer = 0;
    if (!isOpen || document.hidden) return;
    try {
      const bridge = window.amsPublicLyricsSource;
      const next = bridge?.read() ?? null;
      const old = sample;
      sample = next;
      visuals.sync(next); motion.sync(next);
      if (!next || !bridge || !next.id) {
        if (previousID) {
          previousID = ""; lyricCount = 0; controller?.abort(); player?.setLyricLines([]);
          resetRaf(); still.clear();
          title.textContent = artist.textContent = "";
        }
        setStatus(bridge ? "等待播放" : "正在等待 AppleMusicShell…");
      } else {
        if (next.id !== previousID) {
          previousID = next.id;
          lastPosition = -1;
          lyricCount = 0;
          player?.setLyricLines([]);
          load(bridge, next);
        }
        if (!old || old.id !== next.id || old.title !== next.title || old.artists !== next.artists) {
          title.textContent = next.title?.slice(0, 300) || "未命名歌曲";
          artist.textContent = next.artists?.slice(0, 300) || "";
        }
        if (!old || old.cover !== next.cover || old.id!==next.id) {
          still.set(next.id,coverURL(next.cover));
        }
        if (!old || next.paused !== old.paused) {
          if (next.paused) player?.pause();
          else player?.resume();
          wakeDraw();
        }
        const cap = next.durationMs > 0 ? next.durationMs : Number.MAX_SAFE_INTEGER;
        assignTime(Math.min(next.positionMs, cap), false);
      }
    } catch {
      if (!waiting) setStatus("暂时无法读取播放状态");
    }
    timer = window.setTimeout(poll, sample?.paused ? 150 : 75);
  };

  const open = () => {
    if (isOpen) return;
    isOpen = true;
    window.clearTimeout(unload);
    root.setAttribute("aria-hidden", "false");
    try {
      if (!player) player = createPlayer();
      visuals.player(player);
      poll();
    } catch { setStatus("歌词渲染器未能启动"); }
  };
  const hide = () => {
    if (!isOpen) return;
    isOpen = false; visuals.close(); still.clear(); motion.sleep();
    root.setAttribute("aria-hidden", "true");
    controller?.abort(); controller = null; waiting = false;
    stopPoll();
    sample = null; previousID = ""; lastPosition = -1;
    unload = window.setTimeout(() => {
      if (isOpen) return;
      player?.dispose(); player = null; lyricCount = 0;
      still.clear();
      title.textContent = artist.textContent = "";
    }, 470);
  };
  const requestClose = () => {
    if (!isOpen) return;
    document.body.classList.remove(OPEN);
    window.dispatchEvent(new Event(CLOSED));
  };
  const handleVisibility = () => {
    if (document.hidden) {stopPoll();motion.sleep()}
    else if (isOpen && !timer) poll();
  };
  const handleMotion = wakeDraw;
  close.addEventListener("click", requestClose);
  document.addEventListener("visibilitychange", handleVisibility);
  window.addEventListener(OPENED, open);
  window.addEventListener(CLOSED, hide);
  reduce.addEventListener("change", handleMotion);
  if (document.body.classList.contains(OPEN)) open();
  return () => {
    hide();
    window.clearTimeout(unload);
    player?.dispose(); player = null;
    visuals.dispose(); motion.dispose(); root.remove(); style.remove();
    document.removeEventListener("visibilitychange", handleVisibility);
    window.removeEventListener(OPENED, open);
    window.removeEventListener(CLOSED, hide);
    reduce.removeEventListener("change", handleMotion);
  };
}
