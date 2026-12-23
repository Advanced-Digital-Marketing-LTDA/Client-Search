import { reportFile } from '#lib/server/report-actions.js';
import { reportPdf } from '#lib/server/report-files.js';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = event => reportFile(event, 'pdf', 'application/pdf', report => reportPdf(event.locals.log, report));
