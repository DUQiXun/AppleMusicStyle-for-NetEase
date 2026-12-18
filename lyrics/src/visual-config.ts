/* SPDX-License-Identifier: GPL-3.0-only */
// This bridge deliberately accepts just the nine settings, not arbitrary keys or paths.
export const defaults = {
  "enable-background":true,"background-type":"liquid-eplor",
  "background-flow-speed":2,"background-max-fps":30,"background-render-scale":0.5,
  "background-static-mode":false,"lyric-blur-effect":true,"lyric-scale-effect":true,"lyric-spring-effect":true
};
type Values=typeof defaults;
type Key=keyof Values;
const key="ams-public-lyrics.visuals.v1";
const own=(name:unknown):name is Key=>typeof name==="string"&&Object.prototype.hasOwnProperty.call(defaults,name);
function valid(k:Key,v:unknown){
  if(typeof defaults[k]==="boolean")return typeof v==="boolean";
  if(k==="background-type")return ["liquid-eplor","mesh-liquid","new-liquid-eplor","custom-solid-color","fake-liquid","new-liquid-eplor-test"].includes(v as string);
  if(typeof v!=="number"||!Number.isFinite(v))return false;
  return k==="background-flow-speed"? v>=0.2&&v<=6 : k==="background-max-fps"? Number.isInteger(v)&&v>=15&&v<=60 : v>=0.25&&v<=1;
}
export function visualConfig(update:()=>void){
  const values={...defaults};
  try{
    const saved=JSON.parse(localStorage.getItem(key)||'{}');
    for(const k of Object.keys(defaults) as Key[])if(saved&&valid(k,saved[k]))Object.assign(values,{[k]:saved[k]});
  }catch{}
  const onGet=(e:Event)=>{
    const d=(e as CustomEvent).detail;
    if(!d||!own(d.key)||typeof d.replyId!=="string"||d.replyId.length>128)return;
    window.dispatchEvent(new CustomEvent("amll-config-reply",{detail:{replyId:d.replyId,value:values[d.key]}}));
  };
  const onSet=(e:Event)=>{
    const d=(e as CustomEvent).detail;
    if(!d||!own(d.key)||!valid(d.key,d.value)||values[d.key]===d.value)return;
    Object.assign(values,{[d.key]:d.value});try{localStorage.setItem(key,JSON.stringify(values))}catch{}update();
  };
  window.addEventListener("amll-config-get",onGet);window.addEventListener("amll-config-set",onSet);
  return {values,dispose(){window.removeEventListener("amll-config-get",onGet);window.removeEventListener("amll-config-set",onSet)}};
}
