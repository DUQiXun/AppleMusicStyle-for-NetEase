/* SPDX-License-Identifier: GPL-3.0-only */
import { registerDefaultAnimatedArtworkProvider } from "./default-provider";
import type { ArtworkTrack } from "./provider";
import { mixMotionFrame, prepareNextArtwork, startArtworkSession } from "./session";
export type ArtSnapshot = {id: string; title: string; artists: string; albumTitle?: string; albumId?: string; cover: string; durationMs: number};
type Fact = {v:number; seq:number; event:string; manual:boolean; phase:string; mode:string; from?:{id:string}; target?:{id:string}; progress:number; native?:{seeking?:boolean;trackId?:string};aux?:{present?:boolean;playing?:boolean;targetId?:string}};
const pref = "ams.public.catalog-motion.v1";
const valid = (id: unknown): id is string => typeof id === "string" && /^[1-9]\d{0,19}$/.test(id);
const artwork = (s: ArtSnapshot): ArtworkTrack => ({trackId:s.id,title:s.title,artist:s.artists,albumId:s.albumId,albumTitle:s.albumTitle,durationMs:s.durationMs});
const identity = (s:ArtSnapshot) => [s.id,s.title,s.artists,s.albumId,s.albumTitle].join("|");
const text = (tag:string, label:string) => {const el=document.createElement(tag);el.textContent=label;return el};
export function mountMotion(cover: HTMLElement, header: HTMLElement, allowedCover:(v:string)=>string, readQueue:(id:string)=>ArtSnapshot|null) {
  let enabled = false;
  try { enabled=localStorage.getItem(pref)==="yes" } catch {}
  const control=document.createElement("details");control.className="amslp-motion-control";
  const summary=text("summary","动态封面");
  const popup=document.createElement("div");
  popup.append(text("p","联网匹配时会发送曲名、歌手、专辑及歌曲编号至 artwork.m8tec.top、music.op.wiki 与 Apple 曲库。不发送账号或播放列表。未匹配时显示静态封面。"));
  const toggle=text("button","") as HTMLButtonElement;toggle.type="button";
  popup.append(toggle);control.append(summary,popup);header.append(control);
  const show=()=>{toggle.textContent=enabled?"关闭联网动封":"启用联网动封";toggle.setAttribute("aria-pressed",String(enabled))};show();
  registerDefaultAnimatedArtworkProvider();
  let current: ArtSnapshot|null=null, compactKey="", paused=true, opened=false;
  let stop:ReturnType<typeof startArtworkSession>|null=null, work:AbortController|null=null, incoming="", paint=0, cursor=-1;
  let still:HTMLImageElement|null=null, fadingBase:HTMLVideoElement|null=null, handing="", fresh=0;
  const reduce=window.matchMedia("(prefers-reduced-motion: reduce)");
  const awake=()=>enabled && opened && !document.hidden && !reduce.matches && !document.body.classList.contains("ams-lyric-reduced");
  const renderable=()=>awake()&&!paused;
  function clearStandby(){fadingBase?.style.removeProperty("opacity");fadingBase=null;work?.abort();work=null;incoming="";still?.remove();still=null;paint=0;handing="";clearTimeout(fresh)}
  function sleep(){stop?.();stop=null;compactKey="";clearStandby()}
  function start(){
    if(!renderable()||!current||!valid(current.id)){sleep();return}
    const k=identity(current);if(stop&&compactKey===k)return;
    stop?.("track-change");stop=null;
    if(incoming && incoming!==current.id)clearStandby();
    // Ownership of the prewarmed decoder transfers asynchronously inside the R19 session.
    const id=current.id; compactKey=k;
    stop=startArtworkSession(cover,artwork(current),()=>renderable()&&current?.id===id);
    if(incoming===id){
      handing=id;
      clearTimeout(fresh);
      const settle=()=>{
        if(handing!==id||current?.id!==id)return;
        const next=cover.querySelector<HTMLVideoElement>('.amll-animated-artwork[data-ready="true"]');
        if(next?.dataset.trackId===id || (!still && !cover.querySelector(".amll-mix-motion")) || performance.now()>deadline)clearStandby();
        else fresh=window.setTimeout(settle,60);
      };const deadline=performance.now()+1400;fresh=window.setTimeout(settle,100);
    }
  }
  function warm(id:string) {
    if(!renderable()||!valid(id)||id===current?.id||!current)return false;
    if(id===incoming)return true;
    if(incoming)clearStandby();
    const snapshot=readQueue(id); if(!snapshot||snapshot.id!==id||!snapshot.title||!snapshot.artists)return false;
    clearStandby();incoming=id;work=new AbortController();
    prepareNextArtwork(artwork(snapshot),work.signal);
    const url=allowedCover(snapshot.cover);
    if(url){still=new Image();still.className="amslp-incoming-still";still.alt="";still.referrerPolicy="no-referrer";still.style.opacity="0";still.src=url;cover.append(still)}
    return true;
  }
  function draw(){
    if(!incoming||handing||!renderable()||paint<=0)return;
    const v=mixMotionFrame(incoming,cover);const op=String(paint*paint*(3-2*paint));
    if(v){
      v.style.opacity=op;if(still)still.style.opacity="0";
      // Native R19 fades the underlying moving subject at its translucent edges.
      // Otherwise its square silhouette can survive the incoming feathered mask.
      const base=cover.querySelector<HTMLVideoElement>('video.amll-animated-artwork[data-ready="true"]');
      if(base&&base.dataset.trackId===current?.id){
        const remain=1-Number(op);fadingBase=base;base.style.opacity=String(remain*(2-remain));
      }
    }
    else if(still&&still.complete&&still.naturalWidth>0)still.style.opacity=op;
  }
  const onPrefetch=(e:Event)=>warm((e as CustomEvent).detail?.id);
  const onFact=(e:Event)=>{
    const f=(e as CustomEvent<Fact>).detail;
    if(!f || f.v!==1 || !Number.isSafeInteger(f.seq) || f.seq<=cursor)return;
    cursor=f.seq;
    if(!renderable())return;
    // Direct skips/seeks/cancellations must not paint the old target. No visual runs ahead of the audio fact.
    if(f.manual||f.native?.seeking||f.event==="cancel"||f.event==="dispose"){clearStandby();return}
    if(handing)return;
    if(f.event==="complete" || f.phase==="idle"){
      if(incoming && (f.event==="complete" || paint>0)){
        const latest=window.amsPublicLyricsSource?.read();
        if(latest?.id===incoming){current=latest;paused=latest.paused;start()}else clearStandby()
      } return;
    }
    const id=f.target?.id;
    if(!current||!valid(id)||f.from?.id!==current.id||!(f.mode==="automix"||f.mode==="crossfade"||f.mode==="album-seam"))return;
    if(!f.aux?.present || !f.aux.playing || f.aux.targetId!==id || (f.native?.trackId && f.native.trackId!==current.id))return;
    if(!warm(id)||!Number.isFinite(f.progress))return;
    paint=Math.max(0,Math.min(1,f.progress));draw();
  };
  const onToggle=()=>{enabled=!enabled;try{localStorage.setItem(pref,enabled?"yes":"no")}catch{}show();control.open=false;start()};
  const onMotion=()=>start();
  toggle.addEventListener("click",onToggle);
  window.addEventListener("ams-ui-prefetch-next",onPrefetch);window.addEventListener("ams:mix-fact",onFact);
  reduce.addEventListener("change",onMotion);
  return {
    sync(s:(ArtSnapshot&{paused:boolean})|null){opened=true;current=s;paused=s?.paused??true;start();draw()},
    sleep(){opened=false;current=null;paused=true;sleep()},
    dispose(){opened=false;sleep();reduce.removeEventListener("change",onMotion);window.removeEventListener("ams-ui-prefetch-next",onPrefetch);window.removeEventListener("ams:mix-fact",onFact);control.remove()},
  };
}
