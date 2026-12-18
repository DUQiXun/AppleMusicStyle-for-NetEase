import test from "node:test";
import assert from "node:assert/strict";
import { playback, storeStub } from "./support/stub-store";
import { bridgeStub } from "./support/stub-bridge";
import { mediaStub } from "./support/stub-media";
import { Harness, newHarness, automaticDecision, type TrackSpec } from "./support/harness";

const bootEnv = await newHarness(0.6);
const {
  normalizeCrossfadeGains, nativeAmplitude, nativeFadeKnob, auxiliaryRemainder,
  startDualCrossfade,
} = await import("../../src/ncm/dual-crossfade");
const { createStrictAutoMix } = await import("../../src/ncm/strict-automix");
const { ncmControls } = await import("../../src/ncm/controls");
void bootEnv;


const A: TrackSpec = { id: "A", audioId: "A_audio", duration: 30_000, playId: "A_1", albumId: "album-a" };
const B: TrackSpec = { id: "B", audioId: "B_audio", duration: 60_000, playId: "B_1", albumId: "album-b" };
const C: TrackSpec = { id: "C", audioId: "C_audio", duration: 30_000, playId: "C_1", albumId: "album-c" };
const D: TrackSpec = { id: "D", audioId: "D_audio", duration: 50_000, playId: "D_1", albumId: "album-d" };

function dual(strict = true, speed = false) {
  return startDualCrossfade({
    strictAutoMix: createStrictAutoMix,
    enabled: () => true,
    beatMatch: () => strict,
    speedMatch: () => speed,
    fadeMs: () => 3000,
    skipSameAlbum: () => false,
  });
}


function prepareStrictCut(env: Harness, strict: any, target: TrackSpec, master: number) {
  let aux = 1000;
  assert.equal(strict.observeAux(aux, 1, env.now, false), "wait");
  for (let i = 0; i < 2; i++) {
    env.advance(40);
    aux += 40;
    assert.notEqual(strict.observeAux(aux, 1, env.now, false), "invalid");
    strict.observeAuxOutput(true);
  }
  assert.ok(strict.gain(master * 0.5, env.now), "half gain accepted");
  env.advance(40); aux += 40; strict.observeAux(aux, 1, env.now, false); strict.observeAuxOutput(true);
  const zero = strict.gain(0, env.now);
  assert.ok(zero?.zero, "native reaches zero");
  env.advance(40); aux += 40; strict.observeAux(aux, 1, env.now, false); strict.observeAuxOutput(true);
  assert.equal(strict.cut(target.id, target.audioId, target.duration, aux, env.now), true, "cut accepted");
  assert.equal(strict.releaseBeforeNext(env.now), "ready", "strict ready for native next");
  return { strict, aux };
}


test("strict 过渡中手动下一首立即撤销旧自动交接，原生只执行用户这一下", async () => {
  const env = await newHarness(0.6);
  env.setHostTrack(A, { position: 18_000, volume: 0.6 });
  bridgeStub.automaticDecision = automaticDecision(A, B);
  env.onNextClick = () => {
    env.setHostTrack(B, { position: 0, volume: 0.6, freshTarget: true });
    bridgeStub.automaticDecision = { ...automaticDecision(A, B), action: "unknown", target: null, targetId: null };
  };
  const stop = dual();
  try {
    await env.advance(240);
    assert.equal((env.window as any).__AMS_MIX_STATE__?.phase, "out");
    assert.equal(env.audios.length, 1);
    assert.equal(ncmControls.next(), true);
    assert.equal(env.nativeClicks.length, 1);
    assert.equal((env.window as any).__AMS_STRICT_PROOF__?.stage, "unconfirmed-abort-manual-next");
    assert.equal((env.window as any).__AMS_MIX_FACT__?.event, "cancel");
    assert.ok((env.window as any).__AMS_MIX_FACT__?.heldProgress > 0, "visual layer retains current mix ratio");
    assert.equal(env.audios.length, 0);
    await env.advance(2000);
    assert.equal(env.nativeClicks.length, 1, "old auto ticket cannot issue a second next");
    assert.equal(env.adapterWrites("audioplayer.seek").length, 0);
    assert.equal(playback.volume, 0.6);
    assert.equal(storeStub.persisted, 0.6);
  } finally { stop(); env.dispose(); }
});

test("手动下一首落在自动交接边界前，仍由用户操作唯一执行", async () => {
  const env = await newHarness(0.6);
  env.setHostTrack(A, { position: 18_000, volume: 0.6 });
  bridgeStub.automaticDecision = automaticDecision(A, B);
  env.onNextClick = () => {
    env.setHostTrack(B, { position: 0, volume: 0.6, freshTarget: true });
    bridgeStub.automaticDecision = { ...automaticDecision(A, B), action: "unknown", target: null, targetId: null };
  };
  const stop = dual();
  try {
    await env.advance(8700);
    assert.equal(env.nativeClicks.length, 0, "still just before automatic dispatch");
    assert.equal((env.window as any).__AMS_MIX_STATE__?.phase, "out");
    assert.equal(ncmControls.next(), true);
    assert.equal(env.nativeClicks.length, 1, "user click wins at handoff boundary");
    assert.equal(env.audios.length, 0);
    await env.advance(1200);
    assert.equal(env.nativeClicks.length, 1);
    assert.equal(env.adapterWrites("audioplayer.seek").length, 0);
  } finally { stop(); env.dispose(); }
});

test("strict 自动交接完整收尾只切一次原生，辅助轨淡出且不提前或回写用户音量", async () => {
  const env = await newHarness(0.6);
  env.setHostTrack(A, { position: 18_000, volume: 0.6 });
  bridgeStub.automaticDecision = automaticDecision(A, B);
  let handoverPeak = 0;
  env.onNextClick = () => {
    env.setHostTrack(B, { position: 0, volume: 0, freshTarget: true });
    bridgeStub.automaticDecision = { ...automaticDecision(A, B), action: "unknown", target: null, targetId: null };
    env.onBeforeTimer = () => {
      const nativeLevel = env.clock?.level?.value ?? 0;
      const auxLevel = env.audios[0]?.volume ?? 0;
      handoverPeak = Math.max(handoverPeak, nativeAmplitude(nativeLevel) + auxLevel);
    };
  };
  const stop = dual();
  try {
    await env.advance(300);
    assert.equal((env.window as any).__AMS_MIX_STATE__?.phase, "out");
    assert.equal(env.nativeClicks.length, 0);
    assert.ok(env.audios[0]?.currentTime > 0 && env.audios[0]?.volume > 0);
    const midFact = (env.window as any).__AMS_MIX_FACT__;
    assert.equal(midFact?.v, 1);
    assert.equal(midFact?.autoActive, true);
    assert.ok(midFact?.progress > 0 && midFact?.progress < 1);
    assert.equal(midFact?.target?.coverUrl, "cover-B.jpg");
    assert.equal(midFact?.target?.lyricId, "B_audio");
    assert.equal(midFact?.aux?.playing, true);
    assert.equal(midFact?.aux?.audible, true);
    assert.equal(midFact?.native?.trackId, "A");
    await env.advance(9800);
    assert.equal(env.nativeClicks.length, 1);
    assert.ok(Math.abs(handoverPeak - nativeAmplitude(0.6)) < 1e-6, `same-source handover coherent peak observed and bounded: ${handoverPeak}`);
    assert.equal(bridgeStub.manualBeginCalls, 0, "automatic handover is not classified as manual");
    assert.equal(bridgeStub.manualFrom, "");
    assert.ok(env.adapterWrites("audioplayer.seek").length >= 1);
    assert.equal(env.audios.length, 0);
    assert.equal((env.window as any).__AMS_MIX_STATE__?.phase, "idle");
    const endFact = (env.window as any).__AMS_MIX_FACT__;
    assert.ok(["complete", "target"].includes(endFact?.event), "completion publishes target settlement");
    assert.equal(endFact?.autoActive, false);
    assert.equal(endFact?.native?.trackId, "B");
    assert.equal(playback.volume, 0.6);
    assert.equal(storeStub.persisted, 0.6);
    assert.equal(storeStub.dispatchCalls.filter((x: any) => x.type === "playing/setVolume").length, 0);
  } finally { stop(); env.dispose(); }
});


test("手动 seek 立即撤销过渡并阻止旧交接继续 seek 或切下一首", async () => {
  const env = await newHarness(0.6);
  env.setHostTrack(A, { position: 18_000, volume: 0.6 });
  bridgeStub.automaticDecision = automaticDecision(A, B);
  const stop = dual();
  try {
    await env.advance(240);
    assert.equal(ncmControls.seek(5), true);
    assert.equal(env.adapterWrites("audioplayer.seek").length, 1);
    assert.equal((env.window as any).__AMS_STRICT_PROOF__?.stage, "unconfirmed-abort-manual-seek");
    assert.equal((env.window as any).__AMS_MIX_FACT__?.event, "cancel");
    assert.ok((env.window as any).__AMS_MIX_FACT__?.heldProgress > 0, "visual layer retains current mix ratio");
    assert.equal(env.audios.length, 0);
    const calls = env.adapterWrites("audioplayer.seek").length;
    await env.advance(1200);
    assert.equal(env.adapterWrites("audioplayer.seek").length, calls);
    assert.equal(env.nativeClicks.length, 0);
  } finally { stop(); env.dispose(); }
});


for (const [label, bpmB, direction] of [["slower", 124, -1], ["faster", 116, 1], ["three over two", 174, 1], ["two over three", 83, -1]] as const) {
  test(`B-only ${label} tempo match integrates smoothly and reaches 1x before strict cut`, async () => {
    const env = await newHarness(.6);
    env.setHostTrack(A, {position: 18000, volume: .6});
    bridgeStub.automaticDecision = automaticDecision(A, B);
    mediaStub.tempo.set(`cur:${A.audioId}`, {bpm: 120, confidence: .98, beatOffset: 0});
    mediaStub.tempo.set(`nxt:${B.audioId}`, {bpm: bpmB, confidence: .98, beatOffset: 0});
    let deck: typeof env.audios[number] | undefined;
    env.onNextClick = () => {
      deck = env.audios[0];
      assert.ok(deck);
      assert.equal(deck.playbackRate, 1, "native cut sees restored B rate");
      env.setHostTrack(B, {position: 0, volume: 0, freshTarget: true});
      bridgeStub.automaticDecision = {...automaticDecision(B, C), action: "unknown", target: null, targetId: null};
    };
    const stop = dual(true, true);
    try {
      await env.advance(15000);
      assert.equal(env.nativeClicks.length, 1, JSON.stringify((env.window as any).__AMS_STRICT_PROOF__));
      assert.ok(deck);
      const history = deck.rateHistory.filter(x => direction < 0 ? x.rate < .999 : x.rate > 1.001);
      assert.ok(history.length > 15, "real changing-rate overlap was executed");
      for (let i = 1; i < history.length; i++) {
        assert.ok(Math.abs(history[i].rate - history[i-1].rate) < .003, "smooth rate commands");
        assert.ok(direction < 0 ? history[i].rate >= history[i-1].rate - 1e-9 : history[i].rate <= history[i-1].rate + 1e-9);
        assert.ok(history[i].position >= history[i-1].position, "rate integration never rewinds B");
      }
      assert.equal(deck.playbackRate, 1);
      assert.equal(env.adapterCalls.some(x => /rate|speed/i.test(x.name)), false, "native A rate is untouched");
      assert.equal((env.window as any).__AMS_STRICT_PROOF__?.stage?.startsWith("observed-"), true);
    } finally {stop(); env.dispose();}
  });
}


const verifiedSeam = {
  score: .97, lagMs: 777, barMs: 2222, matchMs: 7000,
  aStartMs: 20000, aEndMs: 24000, bStartMs: 3200, overlapMs: 4000,
  headTrimMs: 900, tailTrimMs: 600, spectralScore: .97, waveformScore: .98, timingUncertaintyMs: 4,
};

test("verified seam owns absolute coordinates over tempo, beat and trim hints", async () => {
  const env = await newHarness(.6);
  env.setHostTrack(A, {position: 10000, volume: .6});
  (env.window as any).__AMS_AUDIO_SRC__ = {latest: () => ({songId: A.audioId, url: "https://cdn.example.test/A.mp3"})};
  bridgeStub.automaticDecision = automaticDecision(A, B);
  mediaStub.seam = {...verifiedSeam};
  mediaStub.tempo.set(`cur:${A.audioId}`, {bpm:120, confidence:.98, beatOffset:.19});
  mediaStub.tempo.set(`nxt:${B.audioId}`, {bpm:124, confidence:.98, beatOffset:.31});
  let deck: typeof env.audios[number] | undefined;
  env.onNextClick = () => {deck = env.audios[0];};
  const stop = dual(true,true);
  try {
    await env.advance(1500);
    assert.ok(mediaStub.warmSeamPairCalls.length > 0, "pair computation starts only during early idle");
    assert.ok(mediaStub.warmSeamCalls.some((x: any[]) => x[2] === A.duration));
    await env.advance(8900);
    assert.equal((env.window as any).__AMS_MIX_STATE__?.phase, "out");
    const fact = (env.window as any).__AMS_MIX_FACT__;
    const aPosition = playback.position;
    const bPosition = env.audios[0].currentTime * 1000;
    assert.ok(Math.abs(bPosition - (verifiedSeam.bStartMs + aPosition - verifiedSeam.aStartMs)) < 120,
      `absolute seam mapping A=${aPosition} B=${bPosition}`);
    assert.equal(env.audios[0].playbackRate, 1, "verified PCM coordinates never time stretch");
    const warmCount = mediaStub.warmSeamPairCalls.length;
    assert.equal(fact?.phase,"out");
    await env.advance(3800);
    assert.equal(mediaStub.warmSeamPairCalls.length, warmCount, "analysis is not started during overlap");
    assert.ok(deck, JSON.stringify((env.window as any).__AMS_STRICT_PROOF__));
    assert.ok(Math.abs(deck.currentTime * 1000 - 7200) < 1000, "legacy lag/trim hints not applied");
  } finally {stop();env.dispose();}
});

test("low-score seam is rejected and repeat requires a verified repeated section", async () => {
  const env = await newHarness(.6);
  env.setHostTrack(A,{position:18000,volume:.6});
  (env.window as any).__AMS_AUDIO_SRC__={latest:()=>({songId:A.audioId,url:"https://cdn.example.test/A.mp3"})};
  bridgeStub.automaticDecision = {...automaticDecision(A,A),action:"repeat",repeat:"one"};
  mediaStub.seam={...verifiedSeam,score:.81};
  const stop=dual();
  try {
    await env.advance(2000);
    assert.equal(env.nativeClicks.length,0);
    assert.equal(env.adapterWrites("audioplayer.setVolume").length,0,"unverified repeat never fades A");
    assert.equal((env.window as any).__AMS_XFADE__?.skipReason,"repeat-unverified-seam");
  } finally {stop();env.dispose();}
});

test("same album uses a short natural boundary bridge and preserves source positions", async () => {
  const env=await newHarness(.6);
  const albumB={...B,albumId:A.albumId};
  env.setHostTrack(A,{position:18000,volume:.6});
  bridgeStub.automaticDecision=automaticDecision(A,albumB);
  mediaStub.plan={aStartMs:18000,aEndMs:23000,bStartMs:12000,fadeMs:5000};
  let cutAt=-1, deck: typeof env.audios[number] | undefined;
  env.onNextClick=()=>{cutAt=playback.position;deck=env.audios[0];env.setHostTrack(albumB,{position:0,volume:0,freshTarget:true});bridgeStub.automaticDecision={...automaticDecision(albumB,C),action:"unknown",target:null,targetId:null};};
  const stop=dual();
  try {
    await env.advance(7800);
    assert.equal((env.window as any).__AMS_MIX_STATE__?.phase,"idle","no generic long album overlap");
    assert.equal(env.adapterWrites("audioplayer.setVolume").length,0);
    await env.advance(6700);
    assert.equal(env.nativeClicks.length,1,JSON.stringify((env.window as any).__AMS_STRICT_PROOF__));
    assert.ok(cutAt>=A.duration-80,`complete A tail retained at ${cutAt}`);
    assert.ok(deck && deck.currentTime<6,"B begins from its intro, not engine bStart");
  } finally {stop();env.dispose();}
});


for (const refuse of [false, true]) {
  test(`225ms delayed auxiliary, no manual seek: ${refuse ? 'refused correction safely falls back' : 'audible phase is rechecked'}`, async () => {
    const env = await newHarness(.6);
    env.setHostTrack(A, {position:18000, volume:.6});
    bridgeStub.automaticDecision = automaticDecision(A,B);
    mediaStub.tempo.set(`cur:${A.audioId}`, {bpm:120,confidence:.98,beatOffset:0});
    mediaStub.tempo.set(`nxt:${B.audioId}`, {bpm:120,confidence:.98,beatOffset:.08});
    const make = env.document.createElement.bind(env.document);
    env.document.createElement = (tag: string) => {
      const audio = make(tag);
      if (tag !== 'audio') return audio;
      const play = audio.play.bind(audio);
      audio.play = () => audio.paused ? new Promise<void>((resolve,reject) =>
        env.window.setTimeout(() => play().then(resolve,reject), 225)) : play();
      if (refuse) {
        const clock = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(audio),'currentTime')!;
        Object.defineProperty(audio,'currentTime',{configurable:true,get:()=>clock.get!.call(audio),
          set:(value:number)=>{if(value<.18) clock.set!.call(audio,value);}});
      }
      return audio;
    };
    let first: any;
    env.window.addEventListener('ams:mix-fact',(event: any)=>{
      if(event.detail?.event==='start') first ??= event.detail;
    });
    const stop = dual(true,false);
    try {
      await env.advance(refuse ? 3800 : 1710);
      if (refuse) {
        assert.equal(first,undefined);
        assert.ok(env.adapterWrites('audioplayer.setVolume').every(w => Math.abs(w.args[2]-.6)<1e-7));
        assert.ok(!env.audios.some(a=>!a.paused&&!a.muted&&a.volume>0));
        assert.equal(env.nativeClicks.length,0);
      } else {
        assert.ok(first?.aux,JSON.stringify(first));
        const delta = first.native.positionMs - (first.aux.positionMs - 80);
        const residual = ((delta + 250) % 500 + 500) % 500 - 250;
        assert.ok(Math.abs(residual)<=38, `audible phase residual ${residual}ms`);
      }
    } finally { stop(); env.dispose(); }
  });
}

test("manual jump to 5s before the end cannot start a new strict overlap", async ()=>{
  const env=await newHarness(.6);
  env.setHostTrack(A,{position:10000,volume:.6});
  bridgeStub.automaticDecision=automaticDecision(A,B);
  const stop=dual();
  try {
    await env.advance(360);
    assert.equal(ncmControls.seek(25),true);
    // User seek is acknowledged separately by the actual host. The fixture
    // emulates that receipt and release while preserving the same play identity.
    env.setHostTrack(A,{position:25000,volume:.6});
    bridgeStub.seeking=false;
    await env.advance(4500);
    assert.notEqual((env.window as any).__AMS_MIX_STATE__?.phase,"out");
    assert.ok(env.adapterWrites("audioplayer.setVolume").every(w=>Math.abs(w.args[2]-.6)<1e-7));
    assert.equal(env.nativeClicks.length,0);
  } finally {stop();env.dispose();}
});

import { measuredTracks } from "./support/stub-media";
import {edgeOnsets} from "../../src/ncm/measured-pulse";
import {vocalTempo,incomingRateAt} from "../../src/ncm/tempo-envelope";

function clicks(bpm:number,secs=30){
 const pcm=new Float32Array(secs*4000);
 for(let ms=0;ms<secs*1000;ms+=60000/bpm){
  const at=Math.round(ms*4);
  for(let j=0;j<65&&at+j<pcm.length;j++)pcm[at+j]=Math.cos(j*.5)*Math.exp(-j/20);
 }
 return edgeOnsets({pcm,startMs:0});
}
for(const [bpm,rate,pitch,firstLine] of [[96,1.25,true,8000],[160,.75,true,15000],[96,1,false,15000],[96,1,true,1200],[96,1,true,null]] as const){
 test('measured intro/outro at '+bpm+' BPM: pitch '+pitch+', first line '+firstLine+' -> '+rate+'x',async()=>{
  const env=await newHarness(.6);
  env.setHostTrack(A,{position:18000,volume:.6}); bridgeStub.automaticDecision=automaticDecision(A,B);
  for(const [side,tempo,duration] of [['head',bpm,B.duration],['tail',120,A.duration]] as const)
   measuredTracks.set(side,{beats:clicks(tempo),bpm:tempo,duration});
  (env.window as any).__AMS_AUDIO_SRC__={latest:()=>({songId:A.audioId,url:'https://cdn.example.test/A.mp3'})};
  mediaStub.tempo.set('cur:'+A.audioId,{bpm:120,confidence:.98,beatOffset:0});mediaStub.tempo.set('nxt:'+B.audioId,{bpm,confidence:.98,beatOffset:0});
  let start:any;env.window.addEventListener('ams:mix-fact',(event:any)=>{if(event.detail.event==='start')start={...((env.window as any).__AMS_XFADE__??{})};});
  if(firstLine!==null)mediaStub.vocal.set(B.audioId,{startMs:firstLine,endMs:firstLine+1000});
  const make=env.document.createElement.bind(env.document);
  env.document.createElement=(tag:string)=>{ const e=make(tag);if(tag==='audio'&&!pitch)delete (e as any).preservesPitch;return e; };
  let deck:any;
  env.onNextClick=()=>{ deck=env.audios[0];env.setHostTrack(B,{position:0,volume:0,freshTarget:true});
   bridgeStub.automaticDecision={...automaticDecision(B,C),action:'unknown',target:null,targetId:null}; };
  const stop=startDualCrossfade({strictAutoMix:createStrictAutoMix,enabled:()=>true,fadeMs:()=>3000,
   beatMatch:()=>true,speedMatch:()=>true,wideTempo:()=>true,skipSameAlbum:()=>false});
  try{
   await env.advance(15000);
   assert.equal(env.nativeClicks.length,1,JSON.stringify((env.window as any).__AMS_STRICT_PROOF__)); assert.ok(deck);
   const rates=deck.rateHistory.map((r:any)=>r.rate);assert.ok(rates.some((r:number)=>Math.abs(r-rate)<1e-8),JSON.stringify({min:Math.min(...rates),max:Math.max(...rates),start}));
   if(rate===1)assert.ok(rates.every((r:number)=>r===1));
   if(firstLine!=null && rate!==1) assert.ok(deck.rateHistory.every((r:any)=>r.position*1000<firstLine || Math.abs(r.rate-1)<1e-8));
   assert.equal(deck.playbackRate,1);assert.equal(env.adapterCalls.some(x=>/rate|speed/i.test(x.name)),false);
  }finally{stop();env.dispose();}
 });
}

test("measured pulse grid does not extrapolate into silent or unsampled sections",async()=>{
 const {measuredNearBeat}=await import('../../src/ncm/measured-pulse');
 const ts=clicks(120,15);
 assert.ok(measuredNearBeat(ts,120,1000,60000));
 assert.equal(measuredNearBeat(ts,120,39000,60000),null);
 assert.equal(measuredNearBeat([0,535,970,1515,2030,2470,3015],120,1000,60000),null);
 assert.equal(measuredNearBeat(ts,0,1000,60000),null);
 assert.deepEqual(edgeOnsets({pcm:new Float32Array(80000),startMs:0}),[]);
});
test("vocal deadline and smooth return to studio rate before the source's first line",()=>{
 for(const rate of [.75,.96,1.05,1.25]){
  const plan=vocalTempo(rate,Math.abs(1-rate)>.06,8000,400,9500);
  assert.equal(plan.rate,rate);
  let position=400,prev=rate;
  for(let ms=0;ms<=9500;ms+=25){
   const r=incomingRateAt(rate,ms/9500,Math.abs(1-rate)>.06,plan.deadline);
   assert.ok(Math.abs(r-prev)<.01);prev=r;position+=r*25;
   if(position>=8000)assert.equal(r,1);
  }
 }
});
