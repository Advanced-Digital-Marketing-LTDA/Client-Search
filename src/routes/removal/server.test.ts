import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { finds, removals, workspaceFinds } from '#lib/server/db/schema.js';
import { urlHash } from '#lib/server/finds/url.js';
import { sha256Hex } from '#lib/server/hash.js';
import { newFind, newWorkspace } from '#lib/server/testing/finds.js';
import { outcomeOf, startWebApp, testAddress, webEvent, type WebApp } from '#lib/server/testing/web.js';
import { actions as portuguese } from '../pt/remocao/+page.server.js';
import { actions as english } from './+page.server.js';

let app: WebApp;
beforeAll(async () => {
  app = await startWebApp();
});
afterAll(() => app.close());

type PageActions = { default?: (event: never) => unknown };

const submit = async (target: string, { actions = english as PageActions, ip = testAddress() }: { actions?: PageActions; ip?: string } = {}) =>
  outcomeOf(async () => actions.default!((await webEvent(app.connection, '/removal', { method: 'POST', form: { target }, ip })) as never));

describe('the removal page', () => {
  it('holds a link for review without an account, keeping its find, saved or not, until an admin decides', async () => {
    const normalized = `https://reddit.com/r/realestate/comments/${crypto.randomUUID()}`;
    const find = await newFind(app.connection.db, { urlHash: urlHash(normalized) });
    const workspace = await newWorkspace(app.connection.db);
    await app.connection.db.insert(workspaceFinds).values({ workspaceId: workspace.id, findId: find.id, savedAt: new Date() });
    expect(await submit(`${normalized.replace('https://', 'https://www.')}/?utm_source=share#top`)).toEqual({ data: { removed: { kind: 'url', alreadyListed: false } } });
    expect(await app.connection.db.select({ status: removals.status, target: removals.target }).from(removals).where(eq(removals.hash, find.urlHash))).toEqual([{ status: 'pending', target: normalized }]);
    expect(await app.connection.db.select({ id: finds.id }).from(finds).where(eq(finds.id, find.id))).toEqual([{ id: find.id }]);
    expect(await submit(normalized)).toEqual({ data: { removed: { kind: 'url', alreadyListed: true } } });
  });

  it('lists a handle, in either language', async () => {
    const handle = `pool-owner-${crypto.randomUUID().slice(0, 8)}`;
    expect(await submit(`@${handle.toUpperCase()}`, { actions: portuguese })).toEqual({ data: { removed: { kind: 'handle', alreadyListed: false } } });
    expect(await app.connection.db.select({ kind: removals.kind }).from(removals).where(eq(removals.hash, sha256Hex(handle)))).toEqual([{ kind: 'handle' }]);
    expect(await submit(handle)).toEqual({ data: { removed: { kind: 'handle', alreadyListed: true } } });
  });

  it('refuses input it cannot read, in the page’s language, and keeps what was typed', async () => {
    expect(await submit('two words')).toEqual({
      failure: { status: 400, data: { errors: { target: 'Enter a link such as https://www.reddit.com/r/… or a handle such as @yourname.' }, values: { target: 'two words' } } }
    });
    expect(await submit('two words', { actions: portuguese })).toEqual({
      failure: { status: 400, data: { errors: { target: 'Informe um link como https://www.reddit.com/r/… ou um perfil como @seunome.' }, values: { target: 'two words' } } }
    });
    const longest = `https://example.org/${'a'.repeat(2048 - 'https://example.org/'.length)}`;
    expect(await submit(longest)).toMatchObject({ data: { removed: { kind: 'url' } } });
    const long = `${longest}a`;
    expect(await submit(long, { actions: portuguese })).toEqual({ failure: { status: 400, data: { errors: { target: 'Use no máximo 2.048 caracteres.' }, values: { target: long } } } });
    expect(await submit('')).toMatchObject({ failure: { status: 400, data: { errors: { target: 'Enter a link such as https://www.reddit.com/r/… or a handle such as @yourname.' } } } });
  });

  it('refuses a form without the field', async () => {
    const outcome = await outcomeOf(async () => english.default!((await webEvent(app.connection, '/removal', { method: 'POST', form: {} })) as never));
    expect(outcome).toMatchObject({ failure: { status: 400, data: { errors: { target: 'Enter a link such as https://www.reddit.com/r/… or a handle such as @yourname.' } } } });
  });

  it('allows 20 requests from one address in 15 minutes, then answers 429 in the page’s language and lists nothing', async () => {
    const ip = testAddress();
    for (let hit = 0; hit < 20; hit += 1) expect(await submit(`someone-${hit}-${ip}`.replaceAll(':', ''), { ip })).toMatchObject({ data: { removed: { kind: 'handle' } } });
    const handle = `late-${crypto.randomUUID()}`;
    expect(await submit(handle, { ip, actions: portuguese })).toEqual({ failure: { status: 429, data: { errors: { form: 'Muitas solicitações da sua rede. Tente de novo em 15 minutos.' }, values: { target: handle } } } });
    expect(await submit(handle, { ip })).toEqual({ failure: { status: 429, data: { errors: { form: 'Too many requests from your network. Try again in 15 minutes.' }, values: { target: handle } } } });
    expect(await app.connection.db.select().from(removals).where(eq(removals.hash, sha256Hex(handle)))).toEqual([]);
    expect(await submit(handle)).toMatchObject({ data: { removed: { kind: 'handle', alreadyListed: false } } });
  });

  it('does not count input it refuses toward the limit', async () => {
    const ip = testAddress();
    for (let hit = 0; hit < 25; hit += 1) expect(await submit('two words', { ip })).toMatchObject({ failure: { status: 400 } });
    expect(await submit(`counted-${crypto.randomUUID()}`, { ip })).toMatchObject({ data: { removed: { kind: 'handle', alreadyListed: false } } });
  });
});
