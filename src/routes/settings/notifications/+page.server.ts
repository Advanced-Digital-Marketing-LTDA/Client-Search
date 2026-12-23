import { fail, type RequestEvent } from '@sveltejs/kit';
import { z } from 'zod';
import { devicesOf, onPushService, pushSubscription, removeDevice, saveDevice, type PushSubscription } from '#lib/server/alerts/devices.js';
import { TelegramRefused, type Bot } from '#lib/server/alerts/telegram-bot.js';
import { addressOf, botOf, chatOf, LINK_MINUTES, linkWaits, newLink, removeChat, takeStarts, telegramLink, type TelegramLink } from '#lib/server/alerts/telegram-chats.js';
import { appServices } from '#lib/server/app.js';
import { signedIn } from '#lib/server/auth/requests.js';
import { clientsOf } from '#lib/server/clients.js';
import { webDatabase } from '#lib/server/db/web.js';
import { formError, readForm, type FormFailure } from '#lib/server/forms.js';
import { LIMITS, limitForm } from '#lib/server/limits.js';
import { providerKeyStatus } from '#lib/server/providers/keys.js';
import { searchesOf } from '#lib/server/runner/searches.js';
import { whyUnread } from '#lib/server/unread.js';
import { ownWorkspace } from '#lib/server/workspaces.js';
import type { Actions, PageServerLoad } from './$types';

/** Whether a workspace has a bot for its Telegram alerts, and whose it is. */
async function botStatus(event: RequestEvent, workspaceId: string) {
  const status = (await providerKeyStatus(webDatabase().db, event.locals.log, appServices().keys, workspaceId)).find(({ provider }) => provider === 'telegram');
  if (!status) throw new Error('Telegram is not among the providers');
  return { ready: status.on, own: status.source === 'workspace', unreadable: status.unreadable };
}

export const load: PageServerLoad = async event => {
  const workspace = await ownWorkspace(event, 'finds');
  const { db } = webDatabase();
  const searches = await searchesOf(db, event.locals.log, workspace.id);
  return {
    publicKey: appServices().pushKey,
    devices: await devicesOf(db, event.locals.log, signedIn(event).session),
    telegram: { ...(await botStatus(event, workspace.id)), chat: await chatOf(db, event.locals.log, signedIn(event).user.id) },
    searches: searches.length,
    notifying: searches.filter(search => search.notifySince !== null).map(({ name, pausedAt }) => ({ name, paused: pausedAt !== null })),
    clients: (await clientsOf(db, event.locals.log, workspace.id)).filter(client => client.notify).map(client => client.name)
  };
};

const deviceForm = z.object({ device: z.uuid('Pick a device from the list.') });

/** Logs why a device was not changed and by whom, without its address, which is as good as a key to it. */
const refused = (event: RequestEvent, context: Record<string, unknown>) => event.locals.log.warn({ userId: signedIn(event).user.id, ...context }, 'Notifications not changed for a device');

/** The subscription a browser gave the page, or null, after logging why, when it cannot be read. */
async function subscriptionIn(event: RequestEvent): Promise<PushSubscription | null> {
  const form = await event.request.formData();
  try {
    return pushSubscription.parse(JSON.parse(String(form.get('subscription'))));
  } catch (err) {
    refused(event, { reason: whyUnread(err) });
    return null;
  }
}

/** What went wrong with a bot, as its user can fix it. Only the owner of the bot can mend its token or stop another program. */
function botProblem({ status }: TelegramRefused, own: boolean): FormFailure {
  if (own && (status === 401 || status === 404)) return formError(422, 'Telegram does not know this bot token. Copy it again from @BotFather and save it under Provider keys.');
  if (own && status === 409) return formError(409, 'Another program reads this bot’s messages. Stop it, or make a new bot for ClientSearch and save its token under Provider keys.');
  return formError(502, 'Telegram did not answer as it should. Try again in a few minutes.');
}

/** Runs a step with the bot of the caller's workspace, and turns a refusal by Telegram into a failure they see. */
async function withBot<Result>(event: RequestEvent, step: (bot: Bot) => Promise<Result>): Promise<Result | FormFailure> {
  const workspace = await ownWorkspace(event, 'finds');
  const { log } = event.locals;
  const limited = await limitForm(event, [[LIMITS.telegram, signedIn(event).user.id]]);
  if (limited) return limited;
  const { ready, own } = await botStatus(event, workspace.id);
  const { telegram: endpoint, keys } = appServices();
  const bot = ready ? await botOf(webDatabase().db, log, { endpoint, keys }, workspace.id) : null;
  if (!bot) {
    log.warn({ workspaceId: workspace.id, own }, 'Telegram not connected: the workspace has no bot');
    return formError(409, own ? 'Save your bot’s token under Provider keys first.' : 'Telegram alerts are off on this server.');
  }
  try {
    return await step(bot);
  } catch (err) {
    if (!(err instanceof TelegramRefused)) throw err;
    log.error({ err, workspaceId: workspace.id, status: err.status, description: err.description }, 'Telegram not connected: its bot could not be used');
    return botProblem(err, own);
  }
}

const LINK_OVER = 410;
const shown = (link: TelegramLink) => ({ ...link, address: addressOf(link) });

export const actions: Actions = {
  connect: event => withBot(event, async bot => ({ link: shown(await newLink(webDatabase().db, event.locals.log, bot, signedIn(event).user.id, new Date())), waiting: false })),
  check: async event => {
    const form = await readForm(event.request, telegramLink, ['code']);
    const result = await withBot(event, async bot => {
      const { db } = webDatabase();
      const { user } = signedIn(event);
      if (!form.ok) {
        event.locals.log.warn({ userId: user.id, fields: Object.keys(form.failure.data.errors) }, 'Telegram chat not looked for: the form does not fit');
        return form.failure;
      }
      const now = new Date();
      await takeStarts(db, event.locals.log, bot, now);
      if (await linkWaits(db, event.locals.log, user.id, form.data.code, now)) return { link: shown(form.data), waiting: true };
      const chat = await chatOf(db, event.locals.log, user.id);
      return chat?.endedAt === null ? { connected: true } : formError(LINK_OVER, `That link does not work any more. Each one works once, for ${LINK_MINUTES} minutes. Connect Telegram again.`);
    });
    // Any other failure leaves the link working, so the page goes on showing it.
    if (form.ok && 'status' in result && result.status !== LINK_OVER) return fail(result.status, { ...result.data, link: shown(form.data), waiting: false });
    return result;
  },
  disconnect: async event => {
    if (!(await removeChat(webDatabase().db, event.locals.log, signedIn(event).user.id))) return formError(404, 'Telegram is not connected any more.');
    return { disconnected: true };
  },
  on: async event => {
    await ownWorkspace(event, 'finds');
    const subscription = await subscriptionIn(event);
    if (!subscription) return formError(400, 'Your browser’s answer could not be read. Reload the page and try again.');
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
