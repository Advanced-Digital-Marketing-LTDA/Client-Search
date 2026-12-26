/** The languages a search can look for posts in. */
export const LANGUAGES = ['en', 'es', 'pt'] as const;
export type Language = (typeof LANGUAGES)[number];
/** What a workspace searches in until its owner picks, and the one every search saved before there was a choice was given. */
export const DEFAULT_LANGUAGE: Language = 'en';
export const LANGUAGE_NAMES: Record<Language, string> = { en: 'English', es: 'Spanish', pt: 'Portuguese' };
/** The languages as a user picks one. */
export const LANGUAGE_OPTIONS = LANGUAGES.map(id => ({ id, label: LANGUAGE_NAMES[id] }));
