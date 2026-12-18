/* SPDX-License-Identifier: GPL-3.0-only */
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import fs from "node:fs/promises";
const js=await fs.readFile(new URL("../dist/ams-lyrics.js",import.meta.url),"utf8");
const browser=await chromium.launch({executablePath:process.env.CHROMIUM||chromium.executablePath(),args:["--use-angle=swiftshader","--enable-unsafe-swiftshader"]});
const page=await browser.newPage({viewport:{width:760,height:480},deviceScaleFactor:1});const errors=[],csp=[],requests=[];
page.on("pageerror",e=>errors.push(e.message));page.on("console",m=>{if(process.env.DEBUG_VISUALS)console.log(m.type(),m.text())});
try{
 await page.addInitScript(()=>{
   window.seen=0;window.samples=[];window.times=[];window.uniforms={};window.bytes=[];window.viol=[];
   document.addEventListener("securitypolicyviolation",e=>viol.push([e.violatedDirective,e.blockedURI]));
   const proto=WebGLRenderingContext.prototype,flush=proto.flush,loc=proto.getUniformLocation,one=proto.uniform1f,lookup=new WeakMap();
   proto.getUniformLocation=function(p,n){const x=loc.call(this,p,n);if(x)lookup.set(x,n);return x};
   proto.uniform1f=function(n,v){const key=lookup.get(n); if(key==="u_time"){times.push(v);if(times.length>150)times.shift()}if(key)uniforms[key]=v;return one.call(this,n,v)};
   proto.flush=function(){flush.call(this);window.seen++;if(window.seen%2===1){const p=new Uint8Array(4);this.readPixels(Math.floor(this.drawingBufferWidth*.41),Math.floor(this.drawingBufferHeight*.59),1,1,this.RGBA,this.UNSIGNED_BYTE,p);bytes=Array.from(p)}};
   window.track={id:"1",title:"One",artists:"artist",cover:"https://p1.music.126.net/red.svg",positionMs:1250,durationMs:64000,paused:false};
   window.amsPublicLyricsSource={read:()=>track,readLyrics:async()=>({lrc:"[00:01.00]first\n[00:03.00]second\n[00:05.00]third"})};
   window.setc=(key,value)=>window.dispatchEvent(new CustomEvent("amll-config-set",{detail:{key,value}}));
   window.getc=key=>{let got;const id="fixture";const listener=e=>{if(e.detail.replyId===id)got=e.detail.value};window.addEventListener("amll-config-reply",listener);window.dispatchEvent(new CustomEvent("amll-config-get",{detail:{key,replyId:id}}));window.removeEventListener("amll-config-reply",listener);return got};
 });
 await page.route("**/*",async route=>{const url=new URL(route.request().url());requests.push(url.href);if(url.hostname==="app.fixture"){
 if(url.pathname==="/plugin.js")return route.fulfill({body:js,contentType:"text/javascript"});
 return route.fulfill({body:'<!doctype html><meta charset=utf-8><body><script src="/plugin.js"></script>',contentType:"text/html",headers:{"Content-Security-Policy":"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src https://p1.music.126.net; connect-src 'none'; media-src 'none'; object-src 'none'; base-uri 'none'"}})}
 if(url.hostname==="p1.music.126.net")return route.fulfill({contentType:"image/svg+xml",headers:{"Access-Control-Allow-Origin":"*"},body:'<svg xmlns="http://www.w3.org/2000/svg" width="90" height="90"><rect width="90" height="90" fill="#ee8966"/><rect y="33" width="70" height="57" fill="#4557e0"/></svg>'});
 return route.abort()});
 await page.goto("https://app.fixture/");await page.waitForSelector("#amll-view",{state:"attached"});
 await page.evaluate(()=>{for(const [k,v] of Object.entries({"background-max-fps":15,"background-render-scale":.25,"background-flow-speed":4,"lyric-blur-effect":false,"lyric-scale-effect":false,"lyric-spring-effect":false}))setc(k,v);document.body.classList.add("amll-lyric-page-open");dispatchEvent(new Event("amll-lyric-page-opened"));});
 await page.waitForFunction(()=>document.querySelector("#amll-view")?.dataset.bg==="mesh"&&seen>=3&&bytes.some(x=>x>0),{},{timeout:15000});
 await page.waitForTimeout(350);const baseline=await page.evaluate(()=>({pixels:bytes,width:document.querySelector(".amslp-bg canvas").width,height:document.querySelector(".amslp-bg canvas").height,frames:seen,classes:[...document.querySelectorAll(".amslp-area *")].map(e=>e.className).filter(x=>typeof x==="string"&&/disableSpring/i.test(x)),speed:times.at(-1),cfg:["lyric-blur-effect","lyric-scale-effect","lyric-spring-effect"].map(getc)}));
 assert.deepEqual([baseline.width,baseline.height],[190,120]);assert.ok(baseline.pixels.slice(0,3).some(x=>x>8));assert.ok(baseline.classes.length);assert.deepEqual(baseline.cfg,[false,false,false]);
 await page.evaluate(()=>setc("background-static-mode",true));await page.waitForTimeout(300);
 const stable=await page.evaluate(()=>seen);await page.waitForTimeout(400);assert.equal(await page.evaluate(()=>seen),stable);
 await page.evaluate(()=>{setc("background-static-mode",false);setc("background-render-scale",.5);setc("background-max-fps",60);setc("background-flow-speed",.5);setc("lyric-spring-effect",true);setc("lyric-scale-effect",true);setc("lyric-blur-effect",true);window.__AMS_BEAT__=.7});
 await page.waitForFunction(()=>seen>10&&document.querySelector(".amslp-bg canvas").width===380&&uniforms.u_volume>.06);const live=await page.evaluate(()=>({f:seen,vol:uniforms.u_volume,frames:times.slice(-7)}));
 for(const value of ["mesh-liquid","new-liquid-eplor","liquid-eplor"])assert.equal(await page.evaluate(v=>{setc("background-type",v);return getc("background-type")},value),value);
 // Check runtime time uniforms, not just persisted configuration; the same system clock
 // must yield the requested 8x difference in visual speed.
 const sampleRate=async speed=>{
   const a=await page.evaluate(v=>{setc("background-flow-speed",v); return [performance.now(),times.at(-1)]},speed);
   await page.waitForTimeout(630);
   const b=await page.evaluate(()=>[performance.now(),times.at(-1)]);
   return (b[1]-a[1])/(b[0]-a[0]);
 };
 const slow=await sampleRate(.5),fast=await sampleRate(4);assert.ok(fast>slow*4 && fast<slow*13,`slow ${slow} fast ${fast}`);
 await page.evaluate(()=>{Object.defineProperty(document,"hidden",{value:true,configurable:true});document.dispatchEvent(new Event("visibilitychange"))});
 const hidden=await page.evaluate(()=>seen);await page.waitForTimeout(350);assert.equal(await page.evaluate(()=>seen),hidden);
 await page.evaluate(()=>{delete document.hidden;document.dispatchEvent(new Event("visibilitychange"))});
 await page.waitForFunction(n=>seen>n,hidden);
 await page.evaluate(()=>{track.paused=true});await page.waitForTimeout(450);const paused=await page.evaluate(()=>seen);await page.waitForTimeout(350);assert.equal(await page.evaluate(()=>seen),paused);
 await page.evaluate(()=>setc("background-type","custom-solid-color"));assert.equal(await page.locator(".amslp-bg canvas").count(),0);assert.equal(await page.locator("#amll-view").getAttribute("data-bg"),"solid");
 await page.evaluate(()=>{setc("enable-background",false);setc("background-max-fps",9999);setc("background-render-scale","0.25");setc("__proto__",{});});assert.equal(await page.locator(".amslp-bg").isVisible(),false);
 assert.deepEqual(await page.evaluate(()=>[getc("enable-background"),getc("background-render-scale"),getc("background-max-fps"),getc("__proto__")]),[false,.5,60,undefined]);
 await page.reload();await page.waitForFunction(()=>getc("background-type")==="custom-solid-color");assert.equal(await page.evaluate(()=>getc("enable-background")),false);
 assert.deepEqual(errors,[]);assert.deepEqual(await page.evaluate(()=>viol),[]);assert.ok(requests.every(u=>/https:\/\/(app.fixture|p1.music.126.net)\//.test(u)));
 console.log("visuals: PASS",JSON.stringify({baseline,live,pausedFrames:paused,speedRatio:fast/slow,hiddenFrames:hidden}));
}finally{await browser.close()}
