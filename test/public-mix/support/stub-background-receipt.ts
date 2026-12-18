export function createBackgroundStepReceipt() {
  return {
    run(_direction: string, action: () => boolean) { return action(); },
    reset() {},
  };
}
