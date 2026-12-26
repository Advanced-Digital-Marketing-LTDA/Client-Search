import type { RequestEvent } from '@sveltejs/kit';
import type { z } from 'zod';
import { MOST_WEBSITES } from '#lib/map.js';
import { appServices } from '#lib/server/app.js';
import { creditBalance } from '#lib/server/billing/credits.js';
import { webDatabase } from '#lib/server/db/web.js';
import { formError, readForm } from '#lib/server/forms.js';
import { checkForm, checkListed, checksOf, checkTyped, typedForm, WEBSITE_CREDITS, type NoCheck } from '#lib/server/map/checks.js';
import { contextOf, limited, loadList, markAction, notBegun, searchesOwner } from '#lib/server/map/requests.js';
import type { MapContext } from '#lib/server/map/searches.js';
import { websiteLeadsOf, websiteQuery } from '#lib/server/map/website-leads.js';
import { takesCredits } from '#lib/server/search-builder.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async event => {
  const workspace = await searchesOwner(event, 'google');
  const { db } = webDatabase();
  const list = await loadList(event, 'google', websiteQuery, ({ logger }, workspaceId, query) => websiteLeadsOf(db, logger, workspaceId, query));
  const credits = takesCredits(appServices().keys, workspace);
  return {
    ...list,
    checks: await checksOf(db, event.locals.log, workspace.id, new Date()),
    left: credits ? await creditBalance(db, workspace.id) : null,
    choices: MOST_WEBSITES.map(most => ({ most, credits: credits ? most * WEBSITE_CREDITS : null }))
  };
};

interface Begun<Shape extends z.ZodObject> {
  shape: Shape;
  /** What the form held, to show again. */
  valuesOf: (data: z.output<Shape>) => Record<string, string>;
  mostOf: (data: z.output<Shape>) => number;
  begin: (context: MapContext, workspaceId: string, data: z.output<Shape>) => Promise<{ websites: number } | 'nothing' | NoCheck>;
}

/** Begins a check of websites from a form. */
const checkAction = <Shape extends z.ZodObject>({ shape, valuesOf, mostOf, begin }: Begun<Shape>) => async (event: RequestEvent) => {
  const workspace = await searchesOwner(event, 'google');
  const form = await readForm(event.request, shape);
  if (!form.ok) return form.failure;
  const values = valuesOf(form.data);
  const refused = await limited(event, values);
  if (refused) return refused;
  const begun = await begin(contextOf(event), workspace.id, form.data);
  if (typeof begun !== 'string') return { checking: begun.websites };
  if (begun === 'busy') return formError(409, 'A check is still running. Begin the next one when it is done.', values);
  if (begun === 'nothing') return formError(409, 'There is no website left to check.', values);
  return notBegun(event, { workspace, providers: ['anthropic'], why: begun }, { values, most: mostOf(form.data) * WEBSITE_CREDITS });
};

export const actions: Actions = {
  mark: markAction('google'),
  check: checkAction({ shape: checkForm, valuesOf: ({ most, search }) => ({ most: String(most), search }), mostOf: ({ most }) => most, begin: checkListed }),
  add: checkAction({ shape: typedForm, valuesOf: ({ addresses }) => ({ addresses: addresses.join('\n') }), mostOf: ({ addresses }) => addresses.length, begin: (context, workspaceId, { addresses }) => checkTyped(context, workspaceId, addresses) })
};
