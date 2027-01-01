/** What a post is: someone asking for work done, an ad for an employee, a project for a freelancer or an agency, talk about the subject, or someone selling. */
export const FIND_TYPES = ['request', 'job', 'gig', 'discussion', 'seller'] as const;
export type FindType = (typeof FIND_TYPES)[number];
