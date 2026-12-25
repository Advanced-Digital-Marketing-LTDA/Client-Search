import { vi } from 'vitest';

/** How long one call to Claude may take, as the app sets it. */
const CALL_TIMEOUT_MS = 60_000;
/** How long a call may take while `impatient` runs. */
const SHORT_TIMEOUT_MS = 100;
/** An answer this late is too late while `impatient` runs. */
export const TOO_SLOW_MS = 1_000;

/** Runs `work` with the minute a call to Claude has cut short, so a test of a slow answer need not wait it out. */
export async function impatient<T>(work: () => Promise<T>): Promise<T> {
  const real = globalThis.setTimeout;
  const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number, ...rest: []) => real(run, ms === CALL_TIMEOUT_MS ? SHORT_TIMEOUT_MS : ms, ...rest)) as typeof setTimeout);
  try {
    return await work();
  } finally {
    timer.mockRestore();
  }
}
