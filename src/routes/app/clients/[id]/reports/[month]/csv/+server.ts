import { reportFile } from '#lib/server/report-actions.js';
import { reportCsv } from '#lib/server/report-files.js';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = event => reportFile(event, 'csv', 'text/csv; charset=utf-8', reportCsv);
