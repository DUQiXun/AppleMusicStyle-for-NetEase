export const mediaStub: any = {
  urlCalls: 0,
  url: "https://cdn.example.test/audio/next.mp3",
  tempo: new Map<string, any>(),
  seam: null,
  vocal: new Map<string, any>(),
  warmSeamCalls: [] as Array<[string, number, number]>,
  warmSeamPairCalls: [] as Array<[string, string]>,
};
export function resetMediaStub() {
  measuredTracks.clear();
  mediaStub.urlCalls = 0;
  mediaStub.url = "https://cdn.example.test/audio/next.mp3";
  mediaStub.tempo = new Map<string, any>();
  mediaStub.seam = null;
  mediaStub.vocal = new Map<string, any>();
  mediaStub.warmSeamCalls = [];
  mediaStub.warmSeamPairCalls = [];
}
export async function getSongUrl(..._args: any[]) { mediaStub.urlCalls++; return mediaStub.url; }
export function getCachedTempo(key: string) { return mediaStub.tempo.get(key) ?? null; }
export function warmTempo() {}
export function getSeamMatch(..._args: any[]) { return mediaStub.seam; }
export function warmSeam(url: string, bpm = 0, durationMs = 0) { mediaStub.warmSeamCalls.push([url, bpm, durationMs]); }
export function warmSeamPair(urlA: string, urlB: string) { mediaStub.warmSeamPairCalls.push([urlA, urlB]); }
export function getVocalCue(key: string) { return mediaStub.vocal.get(key) ?? null; }
export function warmVocal() {}
export const measuredTracks=new Map<string,{beats:number[],bpm:number,duration:number}>();
import {measuredNearBeat} from "../../../src/ncm/measured-pulse";
export function getMeasuredEdgeBeat(url:string,side:string,position:number,duration:number) {
 const fixture=measuredTracks.get(side);
 return fixture?.duration===duration && url ? measuredNearBeat(fixture.beats,fixture.bpm,position,duration) : null;
}

export function tempoUnavailable() { return false; }
