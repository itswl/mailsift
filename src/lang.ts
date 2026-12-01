/**
 * The languages mailsift speaks to a person: the page, a notification on a
 * device, the words of a settings field. Message content is never translated;
 * subjects, summaries and reasons are shown as stored.
 */
export const LANGUAGES = ['en', 'zh-CN'] as const;
export type Language = (typeof LANGUAGES)[number];

export function isLanguage(value: string): value is Language {
  return (LANGUAGES as readonly string[]).includes(value);
}
