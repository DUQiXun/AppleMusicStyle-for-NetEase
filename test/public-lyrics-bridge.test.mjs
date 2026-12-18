import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

test("public lyrics bridge scopes requests to the current track and clears on teardown", async () => {
  const path = new URL("../src/ncm/public-lyrics-bridge.ts", import.meta.url);
  const real = await readFile(path, "utf8");
  const harness = real.replace('import { playback, useNCMStore } from "./store";',
    "const {playback,useNCMStore}=globalThis.__amsTestDeps;");
  assert.notEqual(harness, real);
  const code = ts.transpileModule(harness, {compilerOptions:{target:ts.ScriptTarget.ES2020,module:ts.ModuleKind.ESNext}}).outputText;
  const state = {track:{id:"42",name:"Fixture",artists:"Test Artist",cover:"http://p1.music.126.net/cover.jpg",durationMs:6000}};
  const playback={position:3210,paused:true};
  globalThis.__amsTestDeps={playback,useNCMStore:()=>state};
  globalThis.window={ setTimeout, clearTimeout };
  const oldFetch = globalThis.fetch;
  const requests=[];
  let next;
  globalThis.fetch=(url, options) => {
    requests.push({url, options});
    if(next) return next;
    return Promise.resolve({ok:true,json:async()=>({code:200,lrc:{lyric:"[00:01]Line"},yrc:{lyric:"[1000,500](1000,500,0)Word"},tlyric:{lyric:"[00:01]译文"}})});
  };
  try {
    const { installPublicLyricsBridge }=await import("data:text/javascript;base64,"+Buffer.from(code).toString("base64"));
    const stop=installPublicLyricsBridge();
    const bridge=window.amsPublicLyricsSource;
    assert.deepEqual(bridge.read(),{id:"42",title:"Fixture",artists:"Test Artist",cover:"https://p1.music.126.net/cover.jpg",positionMs:3210,durationMs:6000,paused:true});
    const stale = new AbortController();
    stale.abort();
    assert.equal(await bridge.readLyrics("42",stale.signal), null);
    assert.equal(await bridge.readLyrics("99"),null);
    assert.equal(await bridge.readLyrics("42&foo=1"),null);
    assert.equal(requests.length,0);
    const value = await bridge.readLyrics("42");
    assert.match(value.yrc,/Word/);
    assert.match(value.tlyric,/译文/);
    assert.equal(requests[0].url.origin,"https://music.163.com");
    assert.equal(requests[0].url.pathname,"/api/song/lyric/v1");
    assert.equal(requests[0].options.redirect,"error");
    value.yrc = "not cached";
    assert.notEqual((await bridge.readLyrics("42")).yrc,"not cached");
    assert.equal(requests.length,1);
    state.track={...state.track,id:"43",cover:"https://other.invalid/pic"};
    assert.equal(bridge.read().cover,"");
    let resolve;
    next = new Promise(r=>{resolve=r;});
    const pending = bridge.readLyrics("43");
    state.track={...state.track,id:"44"};
    resolve({ok:true,json:async()=>({code:200,lrc:{lyric:"stale"}})});
    assert.equal(await pending,null);
    stop();
    assert.equal(window.amsPublicLyricsSource,undefined);
    assert.equal(bridge.read(),null);
  } finally {
    globalThis.fetch=oldFetch;
    delete globalThis.__amsTestDeps;
    delete globalThis.window;
  }
});
