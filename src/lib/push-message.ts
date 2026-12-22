/** A notification of new finds as the worker sends it: what the service worker shows, and where a tap on it leads. */
export interface PushMessage {
  title: string;
  body: string;
  path: string;
  /** Another notification with the same tag takes its place, so one sent twice shows once. */
  tag: string;
}
