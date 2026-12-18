// The public build uses its own tempo, seam and crossfade paths only.
export interface OptionalMixPlan {
  strategy: string;
  aStartMs: number;
  aEndMs: number;
  bStartMs: number;
  fadeMs: number;
  aVolTimes?: number[];
  aVolValues?: number[];
  bVolTimes?: number[];
  bVolValues?: number[];
  bEqTimes?: number[];
  bEqValues?: number[];
}

export function getOptionalMixPlan(_currentId: string, _nextId: string): OptionalMixPlan | null {
  return null;
}
