import test from "node:test";
import assert from "node:assert/strict";
import { storeStub, resetStoreStub } from "./support/stub-store";

const win = new EventTarget() as any;
const clicks: string[] = [];
const buttons = new Map(["play", "next", "prev"].map(name => [`tid_playbar_${name}_btn`, {
  disabled: false,
  getBoundingClientRect: () => ({ width: 24, height: 24 }),
  matches: () => false,
  click: () => clicks.push(name),
}]));
Object.assign(globalThis, {
  window: win,
  document: { querySelectorAll: (selector: string) => {
    const key = /^\[data-testid="(.+)"\]$/.exec(selector)?.[1];
    return key && buttons.has(key) ? [buttons.get(key)] : [];
  } },
  getComputedStyle: () => ({ display: "block", visibility: "visible" }),
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
});

const { ncmControls, stopPlaybackControls } = await import("../../src/ncm/controls");
const { getPlaybackDecision, beginUserPlaybackSeek, getNativePlaybackIdentity, wasRecentManualPlaybackAdvanceFrom } =
  await import("../../src/ncm/play-mode-bridge");

function fixture() {
  stopPlaybackControls();
  resetStoreStub();
  clicks.length = 0;
  const a = { resourceType: "track", id: "row-a", resourceId: "resource-a", displayOrder: 0,
    track: { id: "audio-a", name: "A", duration: 30_000 } };
  const b = { resourceType: "track", id: "row-b", resourceId: "resource-b", displayOrder: 1,
    track: { id: "audio-b", name: "B", duration: 60_000 } };
  const state: any = {
    playing: { playId: "play-a-1", resourceTrackId: "audio-a", curPlaying: a,
      playingMode: "playOneCycle", playingState: 2 },
    playingList: { curPlayingList: [a, b] },
  };
  const actions: any[] = [];
  const listeners = new Set<() => void>();
  const store = {
    getState: () => state,
    dispatch: (action: any) => { actions.push(action); return true as unknown; },
    subscribe: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn); },
  };
  storeStub.state = state;
  storeStub.store = store;
  let cancels = 0;
  win.__AMS_MIX_CANCEL__ = () => ++cancels;
  return { a, b, state, actions, store, notify: () => [...listeners].forEach(fn => fn()), cancels: () => cancels };
}

test("repeat dispatches the exact current row once without manual cancellation", () => {
  const env = fixture();
  const baseline = getNativePlaybackIdentity()!;
  const decision = getPlaybackDecision("automatic");
  assert.equal(decision.action, "repeat");
  assert.equal(decision.target, env.a);
  let nested: boolean | undefined;
  env.store.dispatch = (action: any) => {
    env.actions.push(action);
    assert.equal(win.__AMS_NATIVE_REPEAT_EXPECTATION__.fromPlayId, "play-a-1");
    assert.equal(win.__AMS_NATIVE_REPEAT_EXPECTATION__.resourceId, "resource-a");
    assert.equal(win.__AMS_NATIVE_REPEAT_EXPECTATION__.store, env.store);
    nested = ncmControls.nativeRepeat();
    return true;
  };
  assert.equal(ncmControls.nativeRepeat(), true);
  assert.equal(nested, false, "lease must precede the synchronous host dispatch");
  assert.equal(ncmControls.nativeRepeat(), false);
  assert.equal(ncmControls.nativeNext(), false);
  assert.equal(env.actions.length, 1);
  assert.equal(env.actions[0].type, "playing/setPlaying");
  assert.deepEqual(env.actions[0].payload, {trackIn:env.a,playingState:2,fromType:"end",triggerScene:"native"});
  assert.equal("flag" in env.actions[0].payload, false, "Fe.cur would hit the same-row early return");
  assert.equal("isForceSetPlaying" in env.actions[0].payload, false);
  assert.equal(env.cancels(), 0);
  assert.equal(wasRecentManualPlaybackAdvanceFrom(baseline), false);
  assert.deepEqual(clicks, []);
});

test("repeat revalidates mode, native generation, current row and user seek", () => {
  for (const mutate of [
    (e: ReturnType<typeof fixture>) => { e.state.playing.playingMode = "playOrder"; },
    (e: ReturnType<typeof fixture>) => { e.state.playing.playId = ""; },
    (e: ReturnType<typeof fixture>) => { e.state.playing.playId = "0"; },
    (e: ReturnType<typeof fixture>) => { e.state.playing.playingState = 1; },
    (e: ReturnType<typeof fixture>) => { e.state.playing.resourceTrackId = "foreign-audio"; },
    (e: ReturnType<typeof fixture>) => { e.state.playingList.curPlayingList = [e.b]; },
    (e: ReturnType<typeof fixture>) => {
      e.state.playing.curPlaying = { resourceId: "resource-a", track: { id: "audio-a" } };
      e.state.playingList.curPlayingList = [e.a, { ...e.a, id: "ambiguous-row", displayOrder: 2 }];
    },
    (_e: ReturnType<typeof fixture>) => { beginUserPlaybackSeek(); },
  ]) {
    const env = fixture();
    mutate(env);
    assert.equal(ncmControls.nativeRepeat(), false);
    assert.equal(env.actions.length, 0);
  }
});

test("known duplicate-ID queue entries retain the exact current ordinal", () => {
  const env = fixture();
  const duplicate = { ...env.a, id: "duplicate-a", displayOrder: 2 };
  env.state.playingList.curPlayingList = [env.a, env.b, duplicate];
  env.state.playing.curPlaying = { resourceId: "resource-a", displayOrder: 2, track: { id: "audio-a" } };
  assert.equal(getPlaybackDecision("automatic").target, duplicate);
  assert.equal(ncmControls.nativeRepeat(), true);
  assert.equal(env.actions[0].payload.trackIn, duplicate);
});

test("explicit dispatch refusal releases only its own replay lease", () => {
  const env = fixture();
  env.store.dispatch = (action: any) => { env.actions.push(action); return false; };
  assert.equal(ncmControls.nativeRepeat(), false);
  assert.equal(win.__AMS_NATIVE_REPEAT_EXPECTATION__, undefined);
  env.store.dispatch = (action: any) => { env.actions.push(action); return true; };
  assert.equal(ncmControls.nativeRepeat(), true);
  assert.equal(env.actions.length, 2);
});

test("fresh play generation releases the old transport lease", () => {
  const env = fixture();
  assert.equal(ncmControls.nativeRepeat(), true);
  env.state.playing.playId = "play-a-2";
  assert.equal(ncmControls.nativeRepeat(), true);
  assert.equal(env.actions.length, 2);
});

test("manual next during a pending replay sends the requested next song", () => {
  const env = fixture();
  assert.equal(ncmControls.nativeRepeat(), true);
  assert.equal(ncmControls.next(), true);
  assert.equal(win.__AMS_NATIVE_REPEAT_EXPECTATION__, undefined, "manual step clears the automatic binding expectation");
  assert.deepEqual(clicks, ["next"]);
  assert.ok(env.cancels() > 0);
  assert.equal(env.actions.length, 1, "manual next must not dispatch another replay");
  assert.equal(getPlaybackDecision("automatic").action, "unknown", "user action suppresses automatic mixing");
});

test("manual next still adopts one already-pending automatic next", () => {
  const env = fixture();
  env.state.playing.playingMode = "playOrder";
  assert.equal(ncmControls.nativeNext(), true);
  assert.equal(ncmControls.next(), true);
  assert.deepEqual(clicks, ["next"]);
});

test("manual previous wins over a pending replay", () => {
  const env = fixture();
  assert.equal(ncmControls.nativeRepeat(), true);
  assert.equal(ncmControls.prev(), true);
  assert.deepEqual(clicks, ["prev"]);
  assert.ok(env.cancels() > 0);
});

test("a pending replay is not adopted by the overlay manual-step bridge", () => {
  const env = fixture();
  assert.equal(ncmControls.nativeRepeat(), true);
  assert.equal(ncmControls.tryManualShuffleStep("next"), undefined,
    "undefined tells the overlay to perform its real native next action");
  assert.ok(env.cancels() > 0);
});

test("confirmed order EOF delegates a non-final unique song to the host exactly once", () => {
 const env=fixture(); env.state.playing.playingMode="playOrder";
 assert.equal(ncmControls.nativeNext(true),true);
 assert.deepEqual(env.actions,[{type:"playingList/jump2Track",payload:{flag:1,type:"end",triggerScene:"native"}}]);
 assert.equal(ncmControls.nativeNext(true),false); assert.deepEqual(clicks,[]);
});

test("EOF never advances the final, ambiguous, unsorted, paused or trial row", () => {
 for(const kind of ["last","duplicate","unsorted","paused","trial","voice","seek"]) {
  const e=fixture(); e.state.playing.playingMode="playOrder";
  if(kind==="last") e.state.playingList.curPlayingList=[e.a];
  if(kind==="duplicate") e.state.playingList.curPlayingList.push({...e.a,id:"other",displayOrder:2});
  if(kind==="unsorted") e.b.displayOrder=-1;
  if(kind==="paused") e.state.playing.playingState=1;
  if(kind==="trial") e.state.playing.freeTrialInfo={start:0,end:30};
  if(kind==="voice") e.a.resourceType="voice";
  if(kind==="seek") beginUserPlaybackSeek();
  assert.equal(ncmControls.nativeNext(true),false,kind); assert.deepEqual(e.actions,[]); assert.deepEqual(clicks,[]);
 }
});

test("a visible disabled host control blocks both ordinary and EOF fallback", () => {
 const e=fixture(); e.state.playing.playingMode="playOrder";
 const button=buttons.get("tid_playbar_next_btn")!; button.disabled=true;
 try {assert.equal(ncmControls.nativeNext(),false);assert.equal(ncmControls.nativeNext(true),false);
  assert.deepEqual(e.actions,[]); assert.deepEqual(clicks,[]);
 }finally{button.disabled=false;}
});

test("conflicting song and host resource types refuse restart", () => {
 const e=fixture();e.state.playing.resourceType="voice";
 assert.equal(ncmControls.nativeRepeat(),false);assert.deepEqual(e.actions,[]);
});
test("repeat refuses trials and non-song resources rather than manufacturing an EOF", () => {
 for (const field of ["resourceIsTryType","resourceIsFullTryType","isTryVoice","freeTrialInfo","voice"]) {
  const e=fixture();
  if(field==="voice") e.a.resourceType="voice"; else e.state.playing[field]=true;
  assert.equal(ncmControls.nativeRepeat(),false,field); assert.deepEqual(e.actions,[]);
 }
});
test("rejected effects are observed without fallback, late refusal cannot erase a new repeat lease", async () => {
 const e=fixture(); let rejectOld!: (why: Error)=>void;
 e.store.dispatch=(a:any)=>{e.actions.push(a);return new Promise((_,reject)=>{rejectOld=reject;});};
 assert.equal(ncmControls.nativeRepeat(),true);
 e.state.playing.playId="play-a-2";
 e.store.dispatch=(a:any)=>{e.actions.push(a);return Promise.resolve(true);};
 assert.equal(ncmControls.nativeRepeat(),true); const fresh=win.__AMS_NATIVE_REPEAT_EXPECTATION__;
 rejectOld(new Error("host declined")); await new Promise(r=>setImmediate(r));
 assert.equal(win.__AMS_NATIVE_REPEAT_EXPECTATION__,fresh); assert.equal(e.actions.length,2);
});

test("async refusal releases the current repeat expectation without issuing anything else",async()=>{
 for(const denied of [false,true]){
  const e=fixture();e.store.dispatch=(a:any)=>{e.actions.push(a);return denied?Promise.reject(new Error("refused")):Promise.resolve(false);};
  assert.equal(ncmControls.nativeRepeat(),true);
  await new Promise(r=>setImmediate(r));
  assert.equal(win.__AMS_NATIVE_REPEAT_EXPECTATION__,undefined);assert.equal(e.actions.length,1);
 }
});
test.after(() => stopPlaybackControls());

test("independent: an asynchronously rejected order advance cannot swallow the next manual click", async () => {
 const e=fixture();e.state.playing.playingMode="playOrder";
 e.store.dispatch=(a:any)=>{e.actions.push(a);return Promise.resolve(false);};
 assert.equal(ncmControls.nativeNext(true),true); // request sent, not a completion receipt
 assert.equal(ncmControls.nativeNext(true),false);
 await new Promise(r=>setImmediate(r));
 assert.equal(ncmControls.next(),true);
 assert.deepEqual(clicks,["next"]); assert.equal(e.actions.length,1);
});

test("independent: accepted repeat with unchanged store cannot manufacture a new play generation",()=>{
 const e=fixture();const old=getNativePlaybackIdentity();
 e.store.dispatch=(a:any)=>{e.actions.push(a); return undefined}; // many bridges are fire-and-forget
 assert.equal(ncmControls.nativeRepeat(),true);assert.equal(getNativePlaybackIdentity(),old);
 assert.equal(e.state.playing.playId,"play-a-1");assert.equal(win.__AMS_NATIVE_REPEAT_EXPECTATION__.fromPlayId,"play-a-1");
 assert.equal(ncmControls.nativeRepeat(),false);assert.equal(e.actions.length,1);
});

test("independent: mode change to playOrder while repeat is pending must not issue a second transport",()=>{
 const e=fixture();assert.equal(ncmControls.nativeRepeat(),true);
 e.state.playing.playingMode="playOrder";assert.equal(ncmControls.nativeNext(true),false);
 assert.deepEqual(e.actions.map(a=>a.type),["playing/setPlaying"]);assert.equal(clicks.length,0);
});

test("independent: visible-but-disabled Next is never adopted as an issued auto transport",()=>{
 const e=fixture(); e.state.playing.playingMode="playOrder";
 const btn=buttons.get("tid_playbar_next_btn")!; btn.disabled=true;
 try{let count=0; assert.equal(ncmControls.nativeNext(true,()=>{count++}),false); assert.equal(count,0);
   btn.disabled=false;assert.equal(ncmControls.next(),true);assert.deepEqual(clicks,["next"]);assert.equal(e.actions.length,0);
 }finally{btn.disabled=false}
});

test("auto Next refuses an ambiguous repeated resource even with the native button visible",()=>{
 const e=fixture();
 const repeated={...e.a,id:"row-a-later",displayOrder:2};
 const following={...e.b,id:"row-z",resourceId:"resource-z",displayOrder:3,track:{...e.b.track,id:"audio-z"}};
 e.state.playing.playingMode="playOrder"; e.state.playing.curPlaying=repeated;
 e.state.playingList.curPlayingList=[e.a,e.b,repeated,following];
 assert.equal(getPlaybackDecision("automatic").target,following,"Shell distinguishes the later row by ordinal");
 let issued=0;assert.equal(ncmControls.nativeNext(false,()=>issued++),false,"host jump2Track would act on the first resource ID");
 assert.equal(issued,0);assert.deepEqual(e.actions,[]);assert.deepEqual(clicks,[]);
 assert.equal(ncmControls.next(),true,"manual Next still delegates to the host");
 assert.deepEqual(clicks,["next"]);
});

test("a visible automatic Next cannot advance after the raw host paused",()=>{
 const e=fixture();e.state.playing.playingMode="playOrder"; e.state.playing.playingState=1;
 let issued=0;assert.equal(ncmControls.nativeNext(false,()=>issued++),false);
 assert.equal(issued,0);assert.deepEqual(e.actions,[]);assert.deepEqual(clicks,[]);
});

test("independent repeat of a recording in a different resource row remains eligible",()=>{
 const e=fixture(); e.state.playing.playingMode="playOrder";
 e.b.track={...e.a.track}; // same audio, different resource ID
 assert.equal(ncmControls.nativeNext(false),true);
 assert.deepEqual(clicks,["next"]);
});
