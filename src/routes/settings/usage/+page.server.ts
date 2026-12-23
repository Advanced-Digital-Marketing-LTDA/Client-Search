import { appServices } from '#lib/server/app.js';
import { creditBalance } from '#lib/server/billing/credits.js';
import { webDatabase } from '#lib/server/db/web.js';
import { takesCredits } from '#lib/server/search-builder.js';
import { usageOf } from '#lib/server/usage.js';
import { ownWorkspace } from '#lib/server/workspaces.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async event => {
  const workspace = await ownWorkspace(event, 'usage');
  const { db } = webDatabase();
  const usage = await usageOf(db, event.locals.log, workspace.id, new Date());
  // Searches on the workspace's own keys use no credits.
  return { workspace: workspace.name, usage, left: takesCredits(appServices().keys, workspace) ? await creditBalance(db, workspace.id) : null };
};
