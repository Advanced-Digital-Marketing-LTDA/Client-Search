import { ownReport, shareAction } from '#lib/server/report-actions.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async event => {
  const { shareKey, ...report } = await ownReport(event);
  return { report, clientId: event.params.id, link: shareKey && new URL(`/reports?${new URLSearchParams({ token: shareKey }).toString()}`, event.url.origin).href };
};

export const actions: Actions = {
  share: event => shareAction(event, true),
  unshare: event => shareAction(event, false)
};
