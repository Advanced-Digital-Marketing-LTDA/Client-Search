import { invalidateAll } from '$app/navigation';

const REFRESH_MS = 5_000;

/** Loads the page's data again every few seconds. Returns what ends that, so an effect can return it. */
export function keepFresh(): () => void {
  const timer = setInterval(() => void invalidateAll(), REFRESH_MS);
  return () => clearInterval(timer);
}
