/**
 * The mail category vocabulary and its one canonicalisation.
 *
 * A leaf module on purpose: triage speaks the vocabulary, the decider maps a
 * model's answer onto it, and neither may reach the other for it (that was a
 * load-bearing import cycle). What a model returned is not trusted to be one
 * of these words; anything unrecognized becomes Other.
 */

export const CATEGORIES = [
  'Security', 'Finance', 'Delivery', 'Travel', 'Health', 'Legal',
  'Work', 'Personal', 'Social', 'Marketing', 'System', 'Other',
] as const;
export type Category = (typeof CATEGORIES)[number];

const CATEGORY_BY_NAME = new Map<string, Category>(CATEGORIES.map((c) => [c.toLowerCase(), c]));

/** Map whatever the model returned onto the vocabulary; anything unrecognized becomes Other. */
export function canonicalCategory(raw: unknown): Category {
  return CATEGORY_BY_NAME.get(String(raw ?? '').trim().toLowerCase()) ?? 'Other';
}
