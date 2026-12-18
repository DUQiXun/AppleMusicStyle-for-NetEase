/* SPDX-License-Identifier: GPL-3.0-only */
import type { LyricLine, LyricWord } from "../vendor/amll-core/src/interfaces";
export type LyricPayload = { lrc: string; yrc: string; tlyric: string };
const MAX = 512_000;
const MAX_TIME = 86_400_000;
const MAX_LINES = 1800;
const valid = (n: number) => Number.isSafeInteger(n) && n >= 0 && n < MAX_TIME;
const input = (s: unknown) => typeof s === "string" && s.length <= MAX ? s : "";
const line = (startTime: number, endTime: number, words: LyricWord[]): LyricLine => ({
  startTime, endTime, words, translatedLyric: "", romanLyric: "", isBG: false, isDuet: false,
});

function parseLrc(raw: string): LyricLine[] {
  const text = input(raw);
  const offset = Number(/^\s*\[offset:\s*([+-]?\d{1,7})\s*\]/im.exec(text)?.[1] ?? 0);
  const result = new Map<number, string>();
  for (const row of text.split(/\r?\n/, MAX_LINES * 2)) {
    const cleaned = row.trimStart();
    const prefix = /^(?:\[\d{1,3}:\d{2}(?:[.:,]\d{1,3})?\])+/.exec(cleaned)?.[0];
    if (!prefix || prefix.length > 130) continue;
    const words = cleaned.slice(prefix.length).trim();
    if (!words) continue;
    for (const m of prefix.matchAll(/\[(\d{1,3}):(\d{2})(?:[.:,](\d{1,3}))?\]/g)) {
      const sec = Number(m[2]);
      const t = Math.max(0, Number(m[1]) * 60_000 + sec * 1000 + Number((m[3] ?? "").padEnd(3, "0")) + offset);
      if (sec < 60 && valid(t) && !result.has(t)) result.set(t, words);
    }
  }
  const rows = [...result].sort(([a], [b]) => a - b).slice(0, MAX_LINES);
  return rows.map(([start, word], i) => {
    const end = rows[i + 1]?.[0] ?? Math.min(start + 4000, MAX_TIME - 1);
    return line(start, end, [{ startTime: start, endTime: end, word }]);
  });
}

function parseYrc(raw: string): LyricLine[] {
  const result: LyricLine[] = [];
  for (const row of input(raw).split(/\r?\n/, MAX_LINES * 2)) {
    const m = /^\s*\[(\d{1,9}),(\d{1,9})\]/.exec(row);
    if (!m || result.length >= MAX_LINES) continue;
    const start = Number(m[1]);
    const duration = Number(m[2]);
    if (!valid(start) || !valid(start + duration) || !duration) continue;
    const body = row.slice(m[0].length);
    const markers = [...body.matchAll(/\((\d{1,9}),(\d{1,9}),(?:-?\d{1,5})\)/g)];
    if (!markers.length || markers.length > 320 || markers[0].index !== 0) continue;
    const words: LyricWord[] = [];
    for (let i = 0; i < markers.length; ++i) {
      const [marker, time, length] = markers[i];
      const from = Number(time);
      const to = from + Number(length);
      const word = body.slice((markers[i].index ?? 0) + marker.length, markers[i + 1]?.index ?? body.length);
      if (!valid(from) || !valid(to) || to < from || !word) continue;
      if (words.length && from < words[words.length - 1].startTime) continue;
      words.push({ startTime: from, endTime: to, word });
    }
    if (words.length) result.push(line(Math.min(start, words[0].startTime), Math.max(start + duration, words[words.length - 1].endTime), words));
  }
  return result.sort((a, b) => a.startTime - b.startTime).filter((row, i, all) => !i || row.startTime !== all[i - 1].startTime);
}

export function parseLyrics(payload: LyricPayload | null): LyricLine[] {
  if (!payload) return [];
  let lines = parseYrc(payload.yrc);
  if (!lines.length) lines = parseLrc(payload.lrc);
  const trans = parseLrc(payload.tlyric);
  let cursor = 0;
  for (const row of lines) {
    while (cursor + 1 < trans.length &&
      Math.abs(trans[cursor + 1].startTime - row.startTime) < Math.abs(trans[cursor].startTime - row.startTime)) ++cursor;
    if (cursor < trans.length && Math.abs(trans[cursor].startTime - row.startTime) <= 250) {
      row.translatedLyric = trans[cursor++].words[0].word;
    }
  }
  return lines;
}
