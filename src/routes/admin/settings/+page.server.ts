import { appServices } from '#lib/server/app.js';
import { signedInAdmin } from '#lib/server/auth/requests.js';
import { webDatabase } from '#lib/server/db/web.js';
import { workerProblem } from '#lib/server/jobs/heartbeat.js';
import { failingServices, mismatches, workerSettings } from '#lib/server/settings.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async event => {
  const { adminEmails, keys, optional } = appServices();
  signedInAdmin(event, adminEmails);
  const { db } = webDatabase();
  const { log } = event.locals;
  const worker = await workerSettings(db, log);
  return {
    mode: keys.mode,
    web: optional,
    worker,
    workerDown: (await workerProblem(db, new Date())) !== undefined,
    mismatches: worker === null ? [] : mismatches({ mode: keys.mode, groups: optional }, worker),
    failing: await failingServices(db, log)
  };
};
