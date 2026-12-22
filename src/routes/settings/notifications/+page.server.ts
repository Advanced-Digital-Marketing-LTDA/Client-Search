import type { RequestEvent } from '@sveltejs/kit';
import { z } from 'zod';
import { devicesOf, onPushService, pushSubscription, removeDevice, saveDevice } from '#lib/server/alerts/devices.js';
import { appServices } from '#lib/server/app.js';
import { signedIn } from '#lib/server/auth/requests.js';
import { webDatabase } from '#lib/server/db/web.js';
import { formError, readForm } from '#lib/server/forms.js';
import { searchesOf } from '#lib/server/runner/searches.js';
import { ownWorkspace } from '#lib/server/workspaces.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async event => {
  const workspace = await ownWorkspace(event, 'finds');
  const { db } = webDatabase();
  const searches = await searchesOf(db, event.locals.log, workspace.id);
  return {
    publicKey: appServices().pushKey,
    devices: await devicesOf(db, event.locals.log, signedIn(event).session),
    searches: searches.length,
    notifying: searches.filter(search => search.notifySince !== null).map(search => search.name)
  };
};

/** The subscription a browser gave the page. No one types it, so what does not fit is not theirs to put right. */
const subscriptionForm = z.object({
  subscription: z.string().transform((text, context) => {
    try {
      return pushSubscription.parse(JSON.parse(text));
    } catch {
      context.addIssue({ code: 'custom', message: 'Your browser’s answer could not be read. Reload the page and try again.' });
      return z.NEVER;
    }
  })
});
const deviceForm = z.object({ device: z.uuid('Pick a device from the list.') });

/** Logs why a device was not changed and by whom, without its address, which is as good as a key to it. */
const refused = (event: RequestEvent, context: Record<string, unknown>) => event.locals.log.warn({ userId: signedIn(event).user.id, ...context }, 'Notifications not changed for a device');

export const actions: Actions = {
  on: async event => {
    await ownWorkspace(event, 'finds');
    const form = await readForm(event.request, subscriptionForm, ['subscription']);
    if (!form.ok) {
      refused(event, { fields: Object.keys(form.failure.data.errors) });
      return form.failure;
    }
    const { subscription } = form.data;
    if (!onPushService(subscription.endpoint, appServices().pushServices)) {
      refused(event, { service: new URL(subscription.endpoint).host });
      return formError(422, 'ClientSearch cannot reach this browser’s notification service. Turn them on in Chrome, Edge, Firefox or Safari.');
    }
    await saveDevice(webDatabase().db, event.locals.log, signedIn(event).session, event.request.headers.get('user-agent'), subscription, new Date());
    return { turnedOn: true };
  },
  off: async event => {
    const { user } = signedIn(event);
    const form = await readForm(event.request, deviceForm);
    if (!form.ok) {
      refused(event, { fields: Object.keys(form.failure.data.errors) });
      return form.failure;
    }
    if (!(await removeDevice(webDatabase().db, event.locals.log, user.id, form.data.device))) return formError(404, 'That device is not in the list any more.');
    return { turnedOff: true };
  }
};
