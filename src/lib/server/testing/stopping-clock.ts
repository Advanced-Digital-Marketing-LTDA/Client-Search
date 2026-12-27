/** A clock that stands still and stops at its nth reading, or never for 0, and how often it was read. Each step of a run reads the time, so the run breaks there. */
export function stoppingClock(now: Date, step: number): { clock: () => Date; reads: () => number } {
  let reads = 0;
  const clock = () => {
    if ((reads += 1) === step) throw new Error('The clock stopped');
    return now;
  };
  return { clock, reads: () => reads };
}
