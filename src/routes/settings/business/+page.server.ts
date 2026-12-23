import type { RequestEvent } from '@sveltejs/kit';
import { signedIn } from '#lib/server/auth/requests.js';
import { businessForm, businessOf, deleteBusiness, saveBusiness, type Business } from '#lib/server/business.js';
import { webDatabase } from '#lib/server/db/web.js';
import { formError, readForm } from '#lib/server/forms.js';
import { ownedWorkspaceOf } from '#lib/server/workspaces.js';
import type { Actions, PageServerLoad } from './$types';

/** The workspace whose profile the signed-in user may see and change: the one they own, or null for a member of another's. */
const workspaceOf = (event: Pick<RequestEvent, 'locals'>) => ownedWorkspaceOf(webDatabase().db, event.locals.log, signedIn(event).user.id);

/** The profile as its form's fields hold it. */
const asTyped = ({ industry, services, rates, area, portfolio }: Business) => ({ industry, services, rates: rates ?? '', area: area ?? '', portfolio: portfolio.join('\n') });

export const load: PageServerLoad = async event => {
  const workspace = await workspaceOf(event);
  const business = workspace && (await businessOf(webDatabase().db, event.locals.log, workspace.id));
  return { owner: workspace !== null, business: business && asTyped(business) };
};

/** Refuses, logged, a member who owns no workspace. */
function notOwner(event: RequestEvent) {
  event.locals.log.warn({ userId: signedIn(event).user.id }, 'Business profile change refused: the user owns no workspace');
  return formError(403, 'Only the workspace’s owner can change its business profile.');
}

export const actions: Actions = {
  save: async event => {
    const workspace = await workspaceOf(event);
    if (!workspace) return notOwner(event);
    const form = await readForm(event.request, businessForm);
    if (!form.ok) {
      event.locals.log.info({ workspaceId: workspace.id, fields: Object.keys(form.failure.data.errors) }, 'Business profile not saved: some fields are not valid');
      return form.failure;
    }
    await saveBusiness(webDatabase().db, event.locals.log, workspace.id, form.data, new Date());
    return { saved: true };
  },
  delete: async event => {
    const workspace = await workspaceOf(event);
    if (!workspace) return notOwner(event);
    if (!(await deleteBusiness(webDatabase().db, event.locals.log, workspace.id))) {
      event.locals.log.warn({ workspaceId: workspace.id }, 'Business profile not deleted: there was none');
      return formError(404, 'There is no business profile to delete.');
    }
    return { deleted: true };
  }
};
