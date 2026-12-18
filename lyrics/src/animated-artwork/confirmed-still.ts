/* SPDX-License-Identifier: GPL-3.0-only */
// Never reuse an <img> that can still display the old decoded surface while its new
// request loads. Every URL/track tuple owns a fresh hidden node and generation.
export function mountConfirmedStill(parent:HTMLElement){
  let serial=0, key="", current:HTMLImageElement|null=null;
  function clear(){
    serial++;key="";delete parent.dataset.artworkStatic;
    if(current){current.onload=current.onerror=null;current.removeAttribute("src");current.remove();current=null}
  }
  return { clear, set(id:string,url:string) {
    const next=id+"|"+url;
    if(key===next)return;
    clear();key=next;if(!id||!url)return;
    const owner=serial, img=new Image();
    img.alt="";img.hidden=true;img.referrerPolicy="no-referrer";img.decoding="async";img.className="amslp-cover amll-cover-layer";
    current=img;
    const isCurrent=()=>owner===serial && current===img && img.isConnected && img.currentSrc===url;
    img.onerror=()=>{if(isCurrent()){img.hidden=true;delete img.dataset.trackId;delete parent.dataset.artworkStatic}};
    img.onload=()=>{if(!isCurrent()||!img.complete||!img.naturalWidth)return;
      img.hidden=false;img.dataset.trackId=id;parent.dataset.artworkStatic="true";
      img.dispatchEvent(new Event("ams-artwork-still-ready",{bubbles:true}));
    };
    parent.prepend(img);img.src=url;
  }};
}
