import { json } from '@sveltejs/kit';
import { sourceCommitOf } from '#lib/server/env.js';

/** Prerendered at build time, so a build with an invalid SOURCE_COMMIT fails instead of shipping a wrong marker. */
export const prerender = true;
export const GET = () => json({ commit: sourceCommitOf() });
