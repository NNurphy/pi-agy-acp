/**
 * A tiny counter of turns that are currently streaming.
 *
 * Why it exists: leaving a session may stop the egress (that is the user's expectation), but it must
 * not cut the exit out from under a turn that is still producing output. One counter answers that.
 */
let busy = 0;

export function beginTurn(): void {
  busy += 1;
}

export function endTurn(): void {
  busy = Math.max(0, busy - 1);
}

export function isBusy(): boolean {
  return busy > 0;
}

/** Test seam only. */
export function resetActivity(): void {
  busy = 0;
}
