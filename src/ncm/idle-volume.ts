// The scoped callback may confirm a manual edit while Redux keeps its old
// playingVolume beyond the UI preference timeout. A new Load owns a new clock.
type Clock = {
	level?: { seq: number; value: number; at: number };
	manualVolume?: { value: number; baseline: number; at: number };
};
function currentClock() {
	return (window as Window & { __AMS_NATIVE_CLOCK__?: Clock }).__AMS_NATIVE_CLOCK__;
}
export function trackManualVolume(value: number, baseline: number) {
	const clock = currentClock();
	if (clock && Number.isFinite(baseline)) clock.manualVolume = { value, baseline, at: performance.now() };
}
export function idleVolume(mirror: number) {
	const clock = currentClock(), edit = clock?.manualVolume;
	if (!clock || !edit) return mirror;
	if (Math.abs(mirror - edit.baseline) > 1e-7) {
		delete clock.manualVolume;
		return mirror;
	}
	const level = clock.level;
	if (!level || level.at < edit.at || !Number.isFinite(level.value) || Math.abs(level.value - edit.value) > 1e-7) return mirror;
	return edit.value;
}
