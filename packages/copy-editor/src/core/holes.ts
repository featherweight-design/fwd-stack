/** Ratchet: the count may fall or hold, never grow. */
export function holeRatchet(
  current: number,
  baseline: number,
): { ok: boolean; message: string } {
  return current > baseline
    ? { ok: false, message: `count grew from ${baseline} to ${current}` }
    : { ok: true, message: `count ${current}, baseline ${baseline}` };
}
