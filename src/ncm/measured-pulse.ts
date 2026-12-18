// Only actual, nearby transients in decoded audio may authorize a wide tempo match.
// No onsets are extrapolated from the beginning of the track into its ending.
import type { NearMixBeat } from "./mix-near-grid";
type Edge = { pcm: Float32Array; startMs: number };
export function edgeOnsets(edge: Edge): number[] {
 const {pcm,startMs} = edge;
 if (!Number.isFinite(startMs) || startMs < 0 || pcm.length > 180000) return [];
 // seam-features supplies mono 4 kHz, at most 45 s. Five-ms onset resolution.
 const n=Math.floor(pcm.length/20), flux=new Float32Array(n);
 let prev=0, floor=0, peak=0;
 for(let f=0;f<n;f++) {
  let power=0;
  for(let j=0;j<20;j++) power+=pcm[20*f+j]**2;
  const level=Math.sqrt(power/20);
  if(!Number.isFinite(level)) return [];
  const rise=Math.max(0,level-prev);
  // Ignore small ripples on sustained tones.
  flux[f]=Math.max(0,rise-Math.max(.0005,floor*2.8,level*.06));
  floor=.97*floor+.03*rise; prev=level; peak=Math.max(peak,flux[f]);
 }
 if(peak < .002) return [];
 const pts:number[]=[], strengths:number[]=[];
 for(let f=0;f<n;f++) {
  const s=flux[f]; if(s<peak*.09 || s<(flux[f-1]??0) || s<=(flux[f+1]??0)) continue;
  const t=startMs+f*5, last=pts.length-1;
  if(last>=0 && t-pts[last]<100){
   if(s>strengths[last]) {pts[last]=t;strengths[last]=s;}
  } else {pts.push(t);strengths.push(s);}
 }
 return pts;
}
function closest(ts:readonly number[],x:number):number{
 let lo=0,hi=ts.length;
 while(lo<hi){const m=(lo+hi)>>>1;if(ts[m]<x)lo=m+1;else hi=m;}
 return lo===0?0:lo===ts.length?lo-1:x-ts[lo-1]<=ts[lo]-x?lo-1:lo;
}
export function measuredNearBeat(ts:readonly number[],hintBpm:number,pos:number,duration:number):NearMixBeat|null {
 if(!Number.isFinite(pos)||!Number.isFinite(duration)||pos<0||pos>=duration||ts.length<7||
    !Number.isFinite(hintBpm)||hintBpm<40||hintBpm>260) return null;
 const expected=60000/hintBpm,near=closest(ts,pos);
 let best:NearMixBeat|null=null;
 // Prefer the nearest **supported** phase; an isolated offbeat must not become a new grid.
 for(let i=Math.max(0,near-2);i<=Math.min(ts.length-1,near+2);i++){
  const anchor=ts[i],distance=Math.abs(anchor-pos);
  if(distance>expected*.7 || (best && distance>=Math.abs(best.nearestMs-pos))) continue;
  const times=[anchor];
  for(const dir of [-1,1]){
   let at=anchor;
   for(let k=1;k<=6;k++){
    const want=at+dir*expected, t=ts[closest(ts,want)];
    if(Math.abs(want-t)>Math.min(expected*.1,38))break;
    if(dir<0)times.unshift(t);else times.push(t);
    at=t;
   }
  }
  if(times.length<7)continue;
  const iv=times.slice(1).map((t,k)=>t-times[k]).sort((a,b)=>a-b);
  // Fit measured intervals, not the coarse intro BPM. Reject unstable phase and tempo.
  const period=(times[times.length-1]-times[0])/(times.length-1);
  if(iv[iv.length-1]-iv[0]>Math.min(30,period*.055))continue;
  const i0=times.indexOf(anchor);
  let err=0;for(let k=0;k<times.length;k++)err=Math.max(err,Math.abs(times[k]-anchor-(k-i0)*period));
  const lim=Math.min(23,period*.045);if(err>lim)continue;
  const confidence=.98-.12*err/lim;
  best={bpm:60000/period,beatOffset:anchor/1000,nearestMs:anchor,confidence};
 }
 return best;
}
