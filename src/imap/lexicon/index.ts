/**
 * The lexicons the page reads mail with, and the one way text is made ready
 * for them. The recogniser (../message.ts) takes its words from here and
 * keeps only its logic.
 */
import { Converter } from 'opencc-js/t2cn';
import { en } from './en.js';
import { es } from './es.js';
import type { Lexicon } from './types.js';
import { zh } from './zh.js';

export type { Fixture, Lexicon } from './types.js';

export const LEXICONS: readonly Lexicon[] = [en, zh, es];

const toSimplified = Converter({ from: 'twp', to: 'cn' });

/**
 * Text as a lexicon is matched against it: fullwidth digits and letters made
 * halfwidth, lower case, accents off Latin letters, Traditional Chinese made
 * Simplified (with Taiwan's words: 登入 for 登录). Punctuation is left as
 * written, so a lexicon may write Chinese punctuation as Chinese. For matching
 * only: what is stored or shown is never touched. Its length may differ from
 * the text's, so the recogniser works inside this text and never beside it.
 */
export function forMatching(text: string): string {
  return toSimplified(text.replace(/[\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]/gu, (wide) => String.fromCharCode(wide.charCodeAt(0) - 0xFEE0)).toLowerCase())
    .normalize('NFD')
    .replace(/([a-z])\p{M}+/gu, '$1');
}

/** Every lexicon's pattern of one kind, as one pattern that matches any of them. */
const union = (parts: RegExp[], flags = 'i'): RegExp => new RegExp(parts.map((part) => `(?:${part.source})`).join('|'), flags);

/** A mail with one of these words in its subject or body is handled as carrying a code. */
export const CODE_WORDS: readonly string[] = LEXICONS.flatMap((lexicon) => lexicon.codeWords.map(forMatching));
/** A subject that reads as being about a code to sign in with. */
export const SUBJECT_CODE = union(LEXICONS.map((lexicon) => lexicon.subjectCode));
/** A subject that shows the code and says it is one: "482913 is your Instagram code". */
export const SUBJECT_WITH_CODE = union(LEXICONS.map((lexicon) => lexicon.subjectWithCode));
/** "Code" in senses that are no secret, taken out of a subject first. */
export const NOT_A_CODE = union(LEXICONS.flatMap((lexicon) => (lexicon.subjectNotCode ? [lexicon.subjectNotCode] : [])), 'gi');
/** Words that make a number beside them the code; words that only lean that way. */
export const STRONG_LABELS: readonly string[] = LEXICONS.flatMap((lexicon) => lexicon.strongLabels.map(forMatching));
export const WEAK_LABELS: readonly string[] = LEXICONS.flatMap((lexicon) => lexicon.weakLabels.map(forMatching));
/** A verb that announces the value that follows; how long a code is good for, as words and as an amount. */
export const ANNOUNCEMENT = union(LEXICONS.map((lexicon) => lexicon.announcement));
export const EXPIRY = union(LEXICONS.map((lexicon) => lexicon.expiry));
export const LIFETIMES: ReadonlyArray<{ pattern: RegExp; units: Record<string, number> }> = LEXICONS.map((lexicon) => lexicon.lifetime);
/** A subject announcing a sign-in or reset link; a subject that talks of one without carrying it. */
export const SUBJECT_LINK = union(LEXICONS.map((lexicon) => lexicon.subjectLink));
export const SUBJECT_NOT_LINK = union(LEXICONS.map((lexicon) => lexicon.subjectNotLink));
