/* SPDX-License-Identifier: GPL-3.0-only
 * No recordings or third-party imagery. Generates two independent geometric test videos.
 * All catalog/CDN responses are intercepted inside the local browser fixture.
 */
import {chromium} from 'playwright-core';
import fs from 'node:fs/promises';import {execFileSync} from 'node:child_process';
import path from 'node:path';import os from 'node:os';import assert from 'node:assert/strict';
const dir=await fs.mkdtemp(path.join(os.tmpdir(),'ams-motion-'));let browser;
const shell='https://fixture.invalid', catalog='https://artwork.m8tec.top', media='https://mvod.itunes.apple.com';
const script=await fs.readFile(new URL('../dist/ams-lyrics.js',import.meta.url));
const fixture=`
window.fx={id:"101",paused:false,seq:0, violations:[], tracks:{101:"Alpha",202:"Beta",303:"Missing",404:"Late",505:"Confirmed"}, read(id){const album=this.tracks[id]; return album?{id,title:"Track "+id,artists:"Geometry Ensemble",albumId:id,albumTitle:album,cover:id==="404"||id==="505"?"https://p1.music.126.net/fixture-"+id+".svg":"",durationMs:60000,positionMs:1200,paused:this.paused}:null},
open(){document.body.classList.add("amll-lyric-page-open");dispatchEvent(new Event("amll-lyric-page-opened"))},close(){document.body.classList.remove("amll-lyric-page-open");dispatchEvent(new Event("amll-lyric-page-closed"))},warm(){dispatchEvent(new CustomEvent("ams-ui-prefetch-next",{detail:{id:"202"}}))},
fact(event,progress,ext={}){dispatchEvent(new CustomEvent("ams:mix-fact",{detail:{v:1,seq:++this.seq,event,phase:"in",mode:"automix",from:{id:"101"},target:{id:"202"},aux:{present:true,playing:true,targetId:"202"},native:{trackId:this.id},progress,...ext}}))}};
document.addEventListener("securitypolicyviolation",e=>fx.violations.push([e.effectiveDirective,e.blockedURI]));
window.amsPublicLyricsSource={read:()=>fx.read(fx.id),artworkForQueued:id=>fx.read(id),readLyrics:async()=>({lrc:"[00:00.00]fixture",yrc:"",tlyric:""})};
`;
try{
 for(const [album,pattern] of [['Alpha','testsrc2'],['Beta','testsrc']]){
   const dest=path.join(dir,album);await fs.mkdir(dest);execFileSync('ffmpeg',['-nostdin','-hide_banner','-loglevel','error','-y','-f','lavfi','-i',pattern+'=size=256x256:rate=15','-t','4','-an','-threads','1','-c:v','libx264','-profile:v','baseline','-pix_fmt','yuv420p','-g','15','-sc_threshold','0','-f','hls','-hls_segment_type','fmp4','-hls_time','1','-hls_list_size','0','index.m3u8'],{cwd:dest})
 }
 browser=await chromium.launch({executablePath:process.env.CHROMIUM||chromium.executablePath()});
 let releaseStale;const staleDone=new Promise(r=>{releaseStale=r});
 const p=await browser.newPage();const requests=[],errors=[];
 p.on('pageerror',e=>errors.push(e.message));if(process.env.DEBUG_MOTION)p.on('console',m=>console.log('browser',m.type(),m.text()));
 // Allow only the two exact services needed by the synthetic happy path. No cookie or proxy used.
 await p.route('**/*',async route=>{
  const u=new URL(route.request().url()),hdr={'access-control-allow-origin':'*','cache-control':'no-store'};
  if(u.origin===shell){
    if(u.pathname==='/plugin.js')return route.fulfill({contentType:'text/javascript',body:script});
    if(u.pathname==='/fixture.js')return route.fulfill({contentType:'text/javascript',body:fixture});
    return route.fulfill({contentType:'text/html',headers:{'content-security-policy':"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src https://artwork.m8tec.top https://itunes.apple.com https://music.op.wiki https://mvod.itunes.apple.com; media-src blob:; img-src https://p1.music.126.net; worker-src 'none'; object-src 'none'; base-uri 'none'"},body:'<!doctype html><html><head><meta charset="utf-8"></head><body><script src="/fixture.js"></script><script src="/plugin.js"></script></body></html>'});
  }
  requests.push(u.href);
  if(u.origin==="https://p1.music.126.net"&&/^\/fixture-(404|505)\.svg$/.test(u.pathname)){
    if(u.pathname.includes("404"))await staleDone;
    return route.fulfill({contentType:"image/svg+xml",headers:hdr,body:'<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="'+(u.pathname.includes("404")?"red":"blue")+'"/></svg>'}).catch(()=>{});
  }
  if(u.origin===catalog && u.pathname==='/api/v1/artwork/search'){
    const album=u.searchParams.get('album');if(album==="Late"||album==="Confirmed"){
      if(album==="Late")await staleDone;
      return route.fulfill({contentType:"application/json",headers:hdr,body:JSON.stringify({album,artist:"Geometry Ensemble",url:media+"/"+(album==="Late"?"Alpha":"Beta")+"/master.m3u8"})}).catch(()=>{});
    }
    if(!['Alpha','Beta'].includes(album))return route.fulfill({status:404,headers:hdr,body:''});
    return route.fulfill({contentType:'application/json',headers:hdr,body:JSON.stringify({album,artist:'Geometry Ensemble',url:media+'/'+album+'/master.m3u8'})});
  }
  if(u.origin===media && /^\/(Alpha|Beta)\/(?:master\.m3u8|index\.m3u8|init\.mp4|index\d+\.m4s)$/.test(u.pathname)){
    const [_,album,file]=u.pathname.split('/');
    const body=file==='master.m3u8'?'#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=230000,RESOLUTION=256x256,CODECS="avc1.42c00d"\nindex.m3u8\n':await fs.readFile(path.join(dir,album,file));
    return route.fulfill({contentType:file.endsWith('m3u8')?'application/vnd.apple.mpegurl':'video/mp4',headers:hdr,body})
  } return route.fulfill({status:404,headers:hdr,body:''});
 });
 await p.goto(shell);await p.evaluate(()=>fx.open());await p.waitForTimeout(330);assert.equal(requests.length,0,'no network before consent');
 await p.locator('.amslp-motion-control summary').click();await p.getByRole('button',{name:'启用联网动封'}).click();
 const wait=(fn,arg)=>p.waitForFunction(fn,arg,{timeout:12000});
 await wait(()=>document.querySelector('video[data-track-id="101"][data-ready="true"]')?.currentTime>.05);
 assert.equal(await p.locator('.amll-artwork-atmosphere').count(),1);
 await p.evaluate(()=>fx.warm());await wait(()=>!!document.querySelector('[data-ams-artwork-prewarm] video')?.videoWidth);
 await p.evaluate(()=>fx.fact('progress',0.5));
 await wait(()=>document.querySelector('.amll-mix-motion')?.style.opacity==='0.5');
 const hand=await p.evaluate(()=>{window.testBorrowed=document.querySelector('.amll-mix-motion');window.testBorrowedRect=testBorrowed.getBoundingClientRect().toJSON(); return [testBorrowed.muted,testBorrowed.videoWidth,testBorrowed.paused]});
 assert.deepEqual(hand,[true,256,false]);await p.evaluate(()=>{fx.id='202';fx.fact('complete',1,{phase:'idle'})});
 await wait(()=>document.querySelector('video[data-track-id="202"][data-ready="true"]')===window.testBorrowed);
 const geometry=await p.evaluate(()=>{const r=testBorrowed.getBoundingClientRect();return ["x","y","width","height"].map(k=>Math.abs(testBorrowedRect[k]-r[k]))});assert.ok(geometry.every(d=>d<1),'no spatial jump across handoff: '+geometry);
 assert.equal(await p.locator('video').count(),1);
 await p.evaluate(()=>{fx.paused=true});await wait(()=>!document.querySelector('video'));await p.evaluate(()=>{fx.paused=false});
 await wait(()=>document.querySelector('video[data-track-id="202"]')?.dataset.ready==='true');
 await p.evaluate(()=>{fx.id='101'});await wait(()=>document.querySelector('video[data-track-id="101"]')?.dataset.ready==='true');
 await p.evaluate(()=>{fx.warm();fx.fact('progress',.6)});await wait(()=>!!document.querySelector('.amll-mix-motion'));await p.evaluate(()=>fx.fact('cancel',0,{manual:true}));
 await wait(()=>!document.querySelector('.amll-mix-motion')&&!document.querySelector('[data-ams-artwork-prewarm]'));
 await p.evaluate(()=>{fx.id='303'});await p.waitForTimeout(700);assert.equal(await p.locator('video').count(),0);
 await p.evaluate(()=>fx.close());assert.equal(await p.locator('video').count(),0);
 // Replay a late response over the 40.4167 s–41.1667 s regression interval.
 await p.evaluate(()=>{fx.id="404";fx.open()});await wait(()=>!!document.querySelector('.amslp-cover[src*="404"]'));
 await p.evaluate(()=>{const n=document.querySelector(".amslp-cover");window.lateCallbacks=[n.onload,n.onerror].filter(Boolean);fx.id="505"});
 await wait(()=>document.querySelector(".amslp-cover")?.dataset.trackId==="505"&&!!document.querySelector('video[data-track-id="505"][data-ready="true"]'));
 const observed=p.evaluate(()=>new Promise(resolve=>{
   const wrong=[],start=performance.now();let frames=0;
   const inspect=(at)=>{frames++;const c=document.querySelector(".amslp-cover");
     const videos=[...document.querySelectorAll(".amll-cover-image video")].filter(v=>v.dataset.trackId!=="505");
     if(!c||c.hidden||c.dataset.trackId!=="505"||!c.currentSrc.endsWith("fixture-505.svg")||videos.length)
       wrong.push([Math.round(at-start),c?.dataset.trackId,c?.currentSrc,videos.length]);
     if(at-start<800)requestAnimationFrame(inspect);else resolve({wrong,frames})
   };requestAnimationFrame(inspect)
 }));
 releaseStale();await p.evaluate(()=>{for(const cb of lateCallbacks)cb(new Event("load")); fx.fact("progress",.9,{seq:1})});
 const race=await observed;assert.ok(race.frames>3);assert.deepEqual(race.wrong,[]);
 await p.emulateMedia({reducedMotion:"reduce"});await wait(()=>!document.querySelector("video"));assert.equal(await p.locator('.amslp-cover[data-track-id="505"]').count(),1);
 await p.emulateMedia({reducedMotion:"no-preference"});await wait(()=>document.querySelector('video[data-track-id="505"]')?.dataset.ready==="true");
 await p.locator('.amslp-motion-control summary').click();await p.getByRole('button',{name:'关闭联网动封'}).click();await wait(()=>!document.querySelector('video'));
 const count=requests.length;await p.evaluate(()=>{fx.id="101"});await p.waitForTimeout(220);assert.equal(requests.length,count,'no catalog requests after consent revoked');
 console.log('PASS: no old still, metadata response, stale callback, old fact or video resurfaced in '+race.frames+' successive animation frames (>0.75 s) after new artwork confirmation. Pre/post handoff rectangles match under 1px; reduced motion and opt-out clean up active decoder.');
 assert.deepEqual(errors,[]);assert.deepEqual(await p.evaluate(()=>fx.violations),[]);
 assert.ok(requests.some(x=>/Beta\/index0\.m4s/.test(x)));
 console.log('PASS: no pre-consent networking; two independent, decoded H.264 media sources; actual R19 scene; incoming 0.5 blend; identical prewarmed video object transferred; pause, resume, skip/cancel, miss, close teardown; no CSP violations or browser errors.');
}catch(e){console.error(e);throw e}finally{await browser?.close();await fs.rm(dir,{recursive:true,force:true})}
