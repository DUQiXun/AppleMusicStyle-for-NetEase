import {test} from 'node:test';
import assert from 'node:assert/strict';
import {getMeasuredEdgeBeat,warmSeam} from '../../src/ncm/seam';
// Container and PCM are generated, not recordings. Fake only the network and decoder boundary;
// signature building, trimming, onset extraction, eviction scope and live lookup are production.
test('bounded decoded head/tail cache provides both measured grids, no private or global publisher',async()=>{
 const sr=8000,seconds=12, n=sr*seconds, pcm=new Float32Array(n);
 for(let i=0;i<n;i+=sr/2)for(let j=0;j<200&&i+j<n;j++)pcm[i+j]=Math.exp(-j/25)*Math.cos(j/4);
 const bytes=new Uint8Array(44+n*2),v=new DataView(bytes.buffer), t=new TextEncoder();
 for (const [at,s] of [[0,'RIFF'],[8,'WAVE'],[12,'fmt '],[36,'data']] as const)bytes.set(t.encode(s),at);
 v.setUint32(4,n*2+36,true);v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,1,true);
 v.setUint32(24,sr,true);v.setUint32(28,sr*2,true);v.setUint16(32,2,true);v.setUint16(34,16,true);v.setUint32(40,n*2,true);
 const w={OfflineAudioContext:class{async decodeAudioData(payload:ArrayBuffer){assert.equal(payload.byteLength,bytes.length);return {length:n,sampleRate:sr,numberOfChannels:1,getChannelData:()=>pcm};}}};
 const oldWindow=globalThis.window,oldFetch=globalThis.fetch;Object.assign(globalThis,{window:w});
 let requests=0;
 globalThis.fetch=async()=>{requests++;return new Response(bytes,{status:200,headers:{'Content-Length':String(bytes.length)}});};
 try {
  const url='https://audio.example.test/synthetic.wav';
  warmSeam(url,120,12000);
  let tail=null;
  for(let i=0;i<100 && !tail;i++){await new Promise(r=>setTimeout(r,10));tail=getMeasuredEdgeBeat(url,'tail',10000,12000,120);}
  assert.ok(tail);assert.ok(Math.abs(tail.bpm-120)<1);
  assert.ok(getMeasuredEdgeBeat(url,'head',0,12000,120));assert.equal(requests,1);
  assert.equal(getMeasuredEdgeBeat(url,'head',0,18000,120),null);
  assert.equal(getMeasuredEdgeBeat('https://audio.example.test/other.wav','tail',10000,12000,120),null);
 }finally{globalThis.fetch=oldFetch;if(oldWindow===undefined)delete (globalThis as any).window;else globalThis.window=oldWindow;}
});
