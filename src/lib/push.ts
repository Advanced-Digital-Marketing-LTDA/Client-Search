/** Why a browser cannot show notifications: it has to run from the Home Screen first, or it never can. */
export type NoPush = 'home-screen' | 'unsupported';

/** What this browser lacks for notifications, or null when it can show them. iPhones and iPads show them only for apps on their Home Screen. */
export function missingForPush({ userAgent, touchPoints, hasPush }: { userAgent: string; touchPoints: number; hasPush: boolean }): NoPush | null {
  if (hasPush) return null;
  // An iPad calls itself a Mac, which has no touch screen.
  return /iPhone|iPad/.test(userAgent) || (userAgent.includes('Mac OS X') && touchPoints > 1) ? 'home-screen' : 'unsupported';
}

export interface PushState {
  missing: NoPush | null;
  /** Whether the user blocked this site's notifications. */
  blocked: boolean;
  /** The address its push service gave this browser, or null when it takes no notifications. */
  endpoint: string | null;
}

/** Where this browser stands with notifications. */
export async function pushState(): Promise<PushState> {
  const missing = missingForPush({ userAgent: navigator.userAgent, touchPoints: navigator.maxTouchPoints, hasPush: 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window });
  if (missing) return { missing, blocked: false, endpoint: null };
  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = await registration?.pushManager.getSubscription();
  return { missing, blocked: Notification.permission === 'denied', endpoint: subscription?.endpoint ?? null };
}

/** Asks the user to allow notifications and signs this browser up for them, with the app's public key. Returns its subscription as JSON, or null when they did not allow it. */
export async function turnOnPush(publicKey: string): Promise<string | null> {
  // Asked first: Safari lets a page ask only straight after a press.
  if ((await Notification.requestPermission()) !== 'granted') return null;
  await navigator.serviceWorker.register('/service-worker.js');
  const { pushManager } = await navigator.serviceWorker.ready;
  // One made with an earlier key of the app would be refused.
  await (await pushManager.getSubscription())?.unsubscribe();
  return JSON.stringify(await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey }));
}
