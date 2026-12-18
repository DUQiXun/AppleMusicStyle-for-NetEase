/* SPDX-License-Identifier: GPL-3.0-only */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
const root = new URL("../", import.meta.url);
import { chromium } from "playwright-core";
const code = await fs.readFile(new URL("dist/ams-lyrics.js", root));
const fixture = `
window.violations = [];
document.addEventListener('securitypolicyviolation', (e) => violations.push(e.effectiveDirective));
window.fx = {
  called: [], aborted: [], mode: 'A', at: 1000, paused: true, bridgeEnabled: true,
  open() { document.body.classList.add('amll-lyric-page-open'); dispatchEvent(new Event('amll-lyric-page-opened')); },
  close() { document.body.classList.remove('amll-lyric-page-open'); dispatchEvent(new Event('amll-lyric-page-closed')); },
};
window.amsPublicLyricsSource = {
  read() {
    if (!fx.bridgeEnabled) return null;
    const track = fx.mode;
    return { id: track, title: 'Song ' + track, artists: '<b>Artist</b>', cover: '', positionMs: fx.at, durationMs: 30000, paused: fx.paused };
  },
  readLyrics(id, signal) {
    fx.called.push(id);
    signal?.addEventListener('abort', () => fx.aborted.push(id));
    if (id === 'A') return new Promise(r => setTimeout(() => r({ lrc: '[00:01.00]STALE', yrc: '', tlyric: '' }), 950));
    if (id === 'B') return new Promise(r => setTimeout(() => r({
      lrc: '[00:10.00]SHOULD_NOT_USE_LRC',
      yrc: '[1000,1500](1000,300,0)第一(1300,900,0)句\n[3500,1200](3500,390,0)第二(3890,810,0)句',
      tlyric: '[00:01.00]first line\n[00:03.50]second line'
    }), 35));
    return Promise.resolve({ lrc: '[offset:100]\n[00:01.2][00:04.20]fallback\n[00:05.50]<b>plain text</b>', yrc: 'invalid', tlyric: '' });
  }
};
`;
const server = http.createServer((req, res) => {
  const target = new URL(req.url, "http://127.0.0.1");
  if (target.pathname === "/fixture.js" || target.pathname === "/ams-lyrics.js") {
    res.writeHead(200, { "Content-Type": "text/javascript", "X-Content-Type-Options": "nosniff" });
    res.end(target.pathname === "/fixture.js" ? fixture.replaceAll("句\n[", "句\\n[").replaceAll("line\n[", "line\\n[").replace("[offset:100]\n[", "[offset:100]\\n[").replace("fallback\n[", "fallback\\n[") : code);
    return;
  }
  if (target.pathname === "/" || target.pathname === "/strict") {
    const style = target.pathname === "/strict" ? "'self'" : "'self' 'unsafe-inline'";
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": `default-src 'none'; script-src 'self'; style-src ${style}; connect-src 'none'; img-src 'self'; object-src 'none'; base-uri 'none'` });
    res.end('<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>Synthetic lyrics</title></head><body><script src="/fixture.js"></script><script src="/ams-lyrics.js"></script></body></html>');
    return;
  }
  res.writeHead(404).end();
});
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});
const origin = `http://127.0.0.1:${server.address().port}`;
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM || chromium.executablePath() });
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.goto(origin);
  const rootLocator = page.locator("#amll-view[data-ams-public-lyrics]");
  assert.equal(await rootLocator.count(), 1);
  assert.equal(await rootLocator.getAttribute("aria-hidden"), "true");
  assert.equal(await page.evaluate(() => fx.called.length), 0);
  await page.evaluate(() => fx.open());
  await page.waitForFunction(() => fx.called.includes("A"));
  await page.evaluate(() => { fx.mode = "B"; fx.at = 3600; });
  await page.waitForFunction(() => document.querySelector("#amll-view").textContent.includes("第二句"));
  assert.equal(await page.locator("#amll-view .amslp-title").textContent(), "Song B");
  assert.equal(await page.locator("#amll-view .amslp-artist").textContent(), "<b>Artist</b>");
  assert.equal(await page.locator("#amll-view .amslp-artist b").count(), 0);
  await page.waitForTimeout(980);
  assert.equal(await page.evaluate(() => fx.aborted.includes("A")), true);
  assert.equal(await rootLocator.getByText("STALE", {exact: true}).count(), 0);
  assert.equal(await rootLocator.getByText("SHOULD_NOT_USE_LRC", {exact: true}).count(), 0);
  assert.equal(await rootLocator.getByText("second line", {exact: true}).count(), 1);
  await page.evaluate(() => { fx.at = 1020; fx.paused = false; });
  await page.waitForTimeout(120);
  await page.evaluate(() => { fx.mode = "C"; fx.at = 5520; fx.paused = true; });
  await page.waitForFunction(() => document.querySelector("#amll-view").textContent.includes("<b>plain text</b>"));
  assert.equal(await rootLocator.locator("b").count(), 0);
  await rootLocator.getByRole("button", { name: "返回" }).click();
  assert.equal(await rootLocator.getAttribute("aria-hidden"), "true");
  await page.waitForTimeout(515);
  assert.equal(await rootLocator.getByText("<b>plain text</b>", {exact: true}).count(), 0);
  assert.deepEqual(await page.evaluate(() => violations), []);
  assert.deepEqual(errors, []);
  console.log("PASS: open, native bridge, timed YRC + translation, LRC fallback, track/seek, stale-read abort, literal text, close and renderer release; no violations under script/network CSP.");
  await page.goto(origin + "/strict");
  await page.evaluate(() => { fx.mode = "B"; fx.open(); });
  await page.waitForTimeout(350);
  const strict = await page.evaluate(() => [...new Set(violations)]);
  assert.deepEqual(strict.filter(v => !v.startsWith("style-src")), []);
  console.log("Strict style CSP:", strict.length ? strict.join(", ") + " (inline styles blocked; compatibility not claimed)" : "no violations");
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}
