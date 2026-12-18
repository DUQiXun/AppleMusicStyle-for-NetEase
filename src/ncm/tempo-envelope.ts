// A is the host-owned outgoing deck. Change only the incoming deck, not the native clock.
export function incomingRateAt(start:number, progress:number, wide=false, deadline=1):number {
 if(!Number.isFinite(start)||!Number.isFinite(progress)||!Number.isFinite(deadline)||deadline<=0)return 1;
 const limit=Math.min(1,deadline), end=Math.min(wide ? .87 : .85,limit);
 const hold=Math.min(wide ? .43 : .2,end*(wide ? .43/.87 : .2/.85));
 const t=Math.min(1,Math.max(0,(progress-hold)/(end-hold)));
 return start+(1-start)*t*t*(3-2*t);
}
// Source and overlap times are ms. Reserve time for alignment nudges and scheduler
// latency. Never speed up an unclassified voice by 25%. Wide is opt-in, not forced.
export function vocalTempo(start:number,wide:boolean,firstLine:number|undefined,sourceMs:number,fadeMs:number) {
 if(!Number.isFinite(start)||!Number.isFinite(sourceMs)||sourceMs<0||!Number.isFinite(fadeMs)||fadeMs<=0)
  return {rate:1,deadline:1};
 if(firstLine==null||!Number.isFinite(firstLine)||firstLine<0)
  return {rate:wide?1:start,deadline:1};
 const deadline=Math.max(0,Math.min(1,(firstLine-sourceMs-600)/(Math.max(1,start)*fadeMs)));
 // Don't squeeze a 25% change into a few hundred ms. Keep the ordinary overlap at 1x instead.
 const minMs=wide?Math.max(2600,Math.abs(start-1)*16000):Math.max(900,Math.abs(start-1)*12000);
 if(deadline*fadeMs<minMs)return {rate:1,deadline:1};
 return {rate:start,deadline};
}
