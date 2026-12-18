/* SPDX-License-Identifier: GPL-3.0-only */
import { MeshGradientRenderer } from "../vendor/amll-mesh/src/bg-render/mesh-renderer";
import { visualConfig } from "./visual-config";
type Player={setEnableSpring(v:boolean):void;setEnableScale(v:boolean):void;setEnableBlur(v:boolean):void};
type State={id:string;paused:boolean};
export const visualsCSS=`
#amll-view[data-ams-public-lyrics] { isolation:isolate; background:#18181c; }
#amll-view[data-ams-public-lyrics] .amslp-bg {position:absolute;inset:0;z-index:-1;overflow:hidden;pointer-events:none;background:#222;isolation:isolate;}
#amll-view[data-ams-public-lyrics] .amslp-bg[hidden]{display:none}
#amll-view[data-ams-public-lyrics] .amslp-bg>canvas {display:block;width:100%;height:100%}
#amll-view[data-ams-public-lyrics] .amslp-bg>.amslp-backup {position:absolute;inset:-12%;width:124%;height:124%;object-fit:cover;filter:blur(42px) brightness(.64);pointer-events:none}
#amll-view[data-ams-public-lyrics][data-bg="off"] .amll-artwork-atmosphere,#amll-view[data-ams-public-lyrics][data-bg="solid"] .amll-artwork-atmosphere{display:none}
`;
export function createVisuals(root:HTMLElement){
  const host=document.createElement("div");
  host.className="amslp-bg amll-background-render-wrapper";host.setAttribute("aria-hidden","true");host.hidden=true;
  root.prepend(host);
  const reduce=matchMedia("(prefers-reduced-motion: reduce)");
  let engine:MeshGradientRenderer|null=null, open=false, state:State|null=null, player:Player|null=null;
  let id="",url="",job=0, probe:HTMLImageElement|null=null, applied="",pflags="", failed=false;
  let transitionFor="", transitionUntil=0;
  const config=visualConfig(refresh),prefs=config.values;
  function reduced(){return reduce.matches||document.body.classList.contains("ams-lyric-reduced")||document.body.dataset.amsMotion==="reduced"}
  function cancel(){job++;if(probe){probe.onload=probe.onerror=null;probe.removeAttribute("src");probe=null}}
  function release(){
    cancel();engine?.dispose();engine=null;host.replaceChildren();applied="";url="";id="";failed=false;
  }
  function setMode(mode:string){if(root.dataset.bg!==mode)root.dataset.bg=mode;}
  function backup(src:string){
    if(!src)return;
    engine?.dispose();engine=null;failed=true;
    host.replaceChildren();const i=new Image();i.className="amslp-backup";i.referrerPolicy="no-referrer";i.alt="";i.src=src;host.append(i);setMode("still-fallback");
  }
  function attachEngine(){
    if(engine)return;
    const c=document.createElement("canvas");host.replaceChildren(c);
    try{
      if(!c.getContext("webgl",{alpha:true,antialias:false,depth:false,stencil:false,preserveDrawingBuffer:false}))throw Error("webgl unavailable");
      engine=new MeshGradientRenderer(c);
      engine.readBass=()=>{const v=(window as any).__AMS_BEAT__;return typeof v==="number"&&Number.isFinite(v)?Math.max(0,Math.min(1,v)):0};
      c.addEventListener("webglcontextlost",()=>{if(c.isConnected && open && id)backup(url)},{once:true});
      applyEngine();
    }catch{c.remove();failed=true;}
  }
  function applyEngine(){
    if(!engine)return;
    const freeze=!!(prefs["background-static-mode"]||state?.paused||reduced());
    const signature=[prefs["background-max-fps"],prefs["background-render-scale"],prefs["background-flow-speed"],freeze].join("/");
    if(applied!==signature){applied=signature;engine.setFPS(prefs["background-max-fps"]);engine.setRenderScale(prefs["background-render-scale"]);engine.setFlowSpeed(prefs["background-flow-speed"]);engine.setStaticMode(freeze);}
    if(document.hidden||!open)engine.pause();else engine.resume();
  }
  function accept(img:HTMLImageElement){
    if(!open||document.hidden||root.dataset.bg==="off"||root.dataset.bg==="solid"||!img.complete||!img.naturalWidth||!state?.id||img.dataset.trackId!==state.id)return;
    const src=img.currentSrc;
    if(!src || (id===state.id && url===src))return;
    cancel();id=state.id;url=src;const generation=job;
    const valid=()=>job===generation&&open&&!document.hidden&&state?.id===id;
    if(failed){failed=false;applied="";}
    attachEngine();if(!engine){backup(src);return}
    const submit=(image:HTMLImageElement,canTryCors:boolean)=>{
      if(!valid()||!engine)return;
      const fade=reduced()?0:transitionFor===id&&performance.now()<transitionUntil?1000:280;
      engine.setAlbum(image,false,fade).then(()=>{if(valid())setMode("mesh")}).catch(()=>{
        if(!valid())return;
        if(!canTryCors){backup(src);return}
        // Retry the *same already confirmed* URL once as anonymous CORS. No proxy, credentials or CSP overrides.
        const cors=probe=new Image();cors.crossOrigin="anonymous";cors.referrerPolicy="no-referrer";
        cors.onload=()=>{if(probe===cors)probe=null;cors.onload=cors.onerror=null;submit(cors,false)};
        cors.onerror=()=>{if(probe===cors)probe=null;cors.onload=cors.onerror=null;if(valid())backup(src)};
        cors.src=src;
      });
    };
    if(new URL(src,document.baseURI).origin!==location.origin && !img.crossOrigin){
      const cors=probe=new Image();cors.crossOrigin="anonymous";cors.referrerPolicy="no-referrer";
      cors.onload=()=>{if(probe===cors)probe=null;cors.onload=cors.onerror=null;submit(cors,false)};
      cors.onerror=()=>{if(probe===cors)probe=null;cors.onload=cors.onerror=null;if(valid())backup(src)};cors.src=src;
    }else submit(img,true);
  }
  function refresh(){
    const flags=[prefs["lyric-blur-effect"],prefs["lyric-scale-effect"],prefs["lyric-spring-effect"]&&!reduced()].join("/");
    if(player && flags!==pflags){pflags=flags;player.setEnableBlur(prefs["lyric-blur-effect"]);player.setEnableScale(prefs["lyric-scale-effect"]);player.setEnableSpring(prefs["lyric-spring-effect"]&&!reduced())}
    const active=open&&prefs["enable-background"], solid=prefs["background-type"]==="custom-solid-color";
    host.hidden=!active;
    if(!active||solid||!state?.id){if(engine||url||probe)release();setMode(!active?"off":solid?"solid":"pending");return}
    if(document.hidden){if(probe){cancel();url="";}engine?.pause();return}
    if(root.dataset.bg==="off"||root.dataset.bg==="solid")setMode("pending");
    if(state.id!==id&&probe)cancel();
    applyEngine();
    const img=root.querySelector<HTMLImageElement>(".amslp-cover-frame>.amslp-cover");if(img)accept(img);
  }
  function onStill(e:Event){if(e.target instanceof HTMLImageElement)accept(e.target)}
  function onFact(e:Event){
    const f=(e as CustomEvent).detail;
    if(!f||f.v!==1)return;
    if(f.manual||f.native?.seeking||f.event==="cancel"||f.event==="dispose"){transitionFor="";return}
    if(f.from?.id===state?.id&&typeof f.target?.id==="string" && f.aux?.present && f.aux?.playing && f.aux.targetId===f.target.id && Number.isFinite(f.progress) && f.progress>0){transitionFor=f.target.id;transitionUntil=performance.now()+3000}
  }
  root.addEventListener("ams-artwork-still-ready",onStill);
  window.addEventListener("ams:mix-fact",onFact);
  document.addEventListener("visibilitychange",refresh);reduce.addEventListener("change",refresh);
  const bodyObserver=new MutationObserver(refresh);
  bodyObserver.observe(document.body,{attributes:true,attributeFilter:["class","data-ams-motion","data-ams-perf"]});
  return {player(p:Player|null){player=p;pflags="";refresh()},sync(s:State|null){
    const changed=s?.id!==state?.id||s?.paused!==state?.paused;if(changed||!open)state=s?{id:s.id,paused:s.paused}:null;
    if(!open||changed){open=true;refresh()}
  },close(){open=false;state=null;player=null;pflags="";release();host.hidden=true},dispose(){open=false;release();config.dispose();bodyObserver.disconnect();root.removeEventListener("ams-artwork-still-ready",onStill);window.removeEventListener("ams:mix-fact",onFact);
    document.removeEventListener("visibilitychange",refresh);reduce.removeEventListener("change",refresh);host.remove()}};
}
