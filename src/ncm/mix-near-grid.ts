// Use validated, exact-song beat data already fetched by the mixer; no new requests.
export type MixBeatGrid = { timesMs: readonly number[]; confidence: number; bpm: number; durationMs: number };
export type NearMixBeat = { bpm:number; beatOffset:number; confidence:number; nearestMs:number };
export function nearMixBeat(grid: MixBeatGrid | undefined, posMs: number, durationMs: number): NearMixBeat | null {
 if (!grid || !Number.isFinite(posMs) || !Number.isFinite(durationMs) ||
   !Number.isFinite(grid.durationMs) || Math.abs(durationMs - grid.durationMs) > 1000 ||
   !Number.isFinite(grid.confidence) || grid.confidence < .65 || grid.confidence > 1 ||
   !Number.isFinite(grid.bpm) || grid.bpm < 40 || grid.bpm > 260 || !Array.isArray(grid.timesMs)) return null;
 const beats = grid.timesMs;
 if (beats.length < 5 || beats.length > 8192 || posMs < 0 || posMs >= durationMs) return null;
 let lo=0, hi=beats.length;
 while (lo<hi) { const m=(lo+hi)>>>1; if (beats[m]<posMs) lo=m+1; else hi=m; }
 const at=lo===0 ? 0 : lo===beats.length ? lo-1 : posMs-beats[lo-1] <= beats[lo]-posMs ? lo-1 : lo;
 const anchor=beats[at], expected=60000/grid.bpm;
 if (!Number.isFinite(anchor) || anchor<0 || anchor>durationMs || Math.abs(anchor-posMs)>expected*.7) return null;
 const start=Math.max(0,Math.min(at-2,beats.length-5)), intervals:number[]=[];
 for (let i=start;i<start+4;i++) {
   const delta=beats[i+1]-beats[i];
   if (!Number.isFinite(delta) || delta < expected*.82 || delta > expected*1.18) return null;
   intervals.push(delta);
 }
 const ordered=intervals.sort((a,b)=>a-b), local=(ordered[1]+ordered[2])*.5;
 if (ordered[3]-ordered[0]>Math.max(24,local*.05)) return null;
 return {bpm:60000/local,beatOffset:anchor/1000,confidence:grid.confidence,nearestMs:anchor};
}
export function readNearMixBeat(id: string, posMs: number, durationMs: number): NearMixBeat | null {
 if (!id || typeof window==="undefined") return null;
 const grids=(window as Window & {__AMS_BEAT_GRIDS__?: Record<string,MixBeatGrid>}).__AMS_BEAT_GRIDS__;
 return nearMixBeat(grids && Object.prototype.hasOwnProperty.call(grids,id) ? grids[id] : undefined,posMs,durationMs);
}
export function alignNearGrids(a:NearMixBeat,b:NearMixBeat,aPosMs:number,bPosMs:number,rate:number,windowMs=180) {
 const reject={accepted:false,offsetMs:bPosMs,phaseErrorMs:0};
 if (![aPosMs,bPosMs,rate,windowMs].every(Number.isFinite) || rate<=0 || bPosMs<0 || windowMs<0) return reject;
 const p=60000/a.bpm,q=60000/b.bpm/rate;
 const stable=[[1,1],[1,2],[2,1],[2,3],[3,2],[3,4],[4,3]]
   .map(([m,n])=>[m*p,n*q])
   .find(([x,y])=>Math.abs(x-y)<=Math.min(18,Math.min(x,y)*.025));
 if (!stable) return reject;
 const cycle=stable[1], phaseErrorMs=(aPosMs-a.nearestMs)-(bPosMs-b.nearestMs)/rate;
 const mod=(x:number,m:number)=>((x%m)+m)%m;
 const delta=mod(phaseErrorMs+cycle/2,cycle)-cycle/2;
 const out=bPosMs+delta*rate;
 return out>=0 && Math.abs(delta)<=Math.min(windowMs,180,Math.min(p,q)*.5) ?
   {accepted:true,offsetMs:out,phaseErrorMs:delta} : reject;
}
