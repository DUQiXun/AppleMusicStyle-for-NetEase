export function createBackgroundStepReceipt(readHost, decide, identify, eligible, clock = () => Date.now()) {
  const ACK_LIMIT = 1150, SLOW_VISUAL_ACK_LIMIT = 1750, CUE_LIMIT = 5000;
  let pending = null, ambiguous = null, cue = null;
  const snapshot = () => {
    const host = readHost();
    const playing = host?.state?.playing;
    const row = playing?.curPlaying;
    const queue = host?.state?.playingList?.curPlayingList;
    const {resource, audio} = identify(row);
    const playId = String(playing?.playId ?? "");
    if (!host?.store || !resource || resource === "0" || !audio || audio === "0" ||
        !playId || playId === "0" || !Array.isArray(queue)) return null;
    return {store: host.store, playId, resource, audio, queue, state: host.state, playing, mode: String(playing?.playingMode ?? "")};
  };
  const sameSource = (a,b) => !!a && !!b && a.store === b.store &&
    a.resource === b.resource && a.audio === b.audio && a.playId === b.playId;
  const unique = (queue, resource, audio) =>
    queue.filter(row => { const keys = identify(row); return keys.resource === resource || keys.audio === audio; }).length === 1;
  const fingerprint = rows => JSON.stringify(rows.map(row => [identify(row), row?.id, row?.displayOrder, row?.randomOrder]));
  const close = owner => {
    if (pending === owner) pending = null;
    clearTimeout(owner.timer);
    try { owner.off?.(); } catch { /* no visual ownership remains */ }
  };
  const reset = () => {
    const owner = pending;
    pending = cue = ambiguous = null;
    if (owner) close(owner);
  };
  const hasConfirmation = id => {
    if (!cue || clock() >= cue.until) return false;
    const now = snapshot();
    return sameSource(cue.target,now) && (id === now.resource || id === now.audio ||
      id === String(now.playing.resourceTrackId ?? ""));
  };
  const run = (direction, action) => {
    if (direction !== "next" && direction !== "prev") return action();
    let owner;
    try {
      const before = snapshot();
      if (pending) {
        // Two commands may be queued against one unchanged native session.
        // Do not assign its first acknowledgement to either request.
        if (sameSource(pending.before,before)) ambiguous = {before, limit:pending.limit, until:clock()+pending.limit};
        close(pending);
      }
      const racing = !!(ambiguous && clock() < ambiguous.until && sameSource(ambiguous.before,before));
      if (racing) ambiguous.until = clock()+ambiguous.limit;
      const permission = before && !racing ? eligible(before) : false;
      if (permission && unique(before.queue,before.resource,before.audio)) {
        const limit = permission === "slow-visual-ack" ? SLOW_VISUAL_ACK_LIMIT : ACK_LIMIT;
        const target = identify(decide(direction,before));
        if (target.resource && target.audio && target.resource !== before.resource && target.audio !== before.audio &&
            unique(before.queue,target.resource,target.audio)) {
          owner = {before,target,limit,end:clock()+limit,queue:fingerprint(before.queue),accepted:false};
          const observe = () => {
            if (!owner.accepted || pending !== owner) return;
            const now = snapshot();
            if (!now || now.store !== before.store || clock() >= owner.end) { close(owner); return; }
            if (now.resource === before.resource && now.audio === before.audio) return;
            if (now.resource !== target.resource || now.audio !== target.audio) { close(owner); return; }
            if (!now.playId || now.playId === before.playId) return;
            // Queue/mode replacement or a racing known AutoMix advance is not
            // a confirmed outcome of this particular user step.
            if (now.mode === before.mode &&
                fingerprint(now.queue) === owner.queue && eligible(before, now)) {
              cue = {target:now,until:clock()+CUE_LIMIT};
            }
            close(owner);
          };
          pending = owner;
          owner.observe = observe;
          owner.off = before.store.subscribe(() => { try { observe(); } catch { close(owner); } });
          owner.timer = setTimeout(() => close(owner),limit);
        }
      }
    } catch {
      if (owner) close(owner);
      owner = undefined;
    }
    try {
      const accepted = action();
      if (owner) {
        if (accepted === true) {
          owner.accepted = true;
          try { owner.observe(); } catch { close(owner); }
        } else close(owner);
      }
      return accepted;
    } catch (error) {
      if (owner) close(owner);
      throw error;
    }
  };
  return Object.freeze({run,hasConfirmation,reset});
}
