import { removalAction } from '#lib/server/removal-page.js';
import type { Actions } from './$types';

export const actions: Actions = { default: removalAction('pt') };
