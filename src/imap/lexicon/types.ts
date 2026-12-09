/**
 * A lexicon is how one language words the mail that carries a code to sign
 * in with, or a link that does. The recogniser (../message.ts) owns the
 * logic: a number beside a label, a code alone on its line, a link after an
 * action and a colon, a button's words. Every lexicon is read at once, so
 * mail in any language listed is read without first guessing its language.
 * Adding a language is adding a lexicon here and its sample mails under
 * fixtures/, which the test runs through the recogniser.
 *
 * Everything in a lexicon is written as `forMatching` (index.ts) leaves text:
 * lower case, accents off Latin letters, fullwidth made halfwidth, Traditional
 * Chinese made Simplified. The test holds each lexicon to that, so a word
 * written any other way is caught before it silently never matches.
 */
export interface Lexicon {
  /** The language, by its code. */
  lang: string;
  /** A mail with one of these words in its subject or body is handled as carrying a code. */
  codeWords: readonly string[];
  /** A subject that matches reads as being about a code to sign in with. */
  subjectCode: RegExp;
  /** A subject that shows the code and says it is one, without the words above: "482913 is your Instagram code". */
  subjectWithCode: RegExp;
  /** "Code" in senses that are no secret, taken out of a subject before the words above are looked for. */
  subjectNotCode?: RegExp;
  /** Words that make a number beside them the code. */
  strongLabels: readonly string[];
  /** Words that only lean that way: they need the code alone on its line, or in the subject. */
  weakLabels: readonly string[];
  /** A verb that announces the value that follows: "use the code below". */
  announcement: RegExp;
  /** How long a code is good for: the words that say it is, and the amount as the mail writes it, "<n> <unit>" in named groups, with what each unit is in minutes. */
  expiry: RegExp;
  lifetime: { pattern: RegExp; units: Record<string, number> };
  /** A subject announcing a sign-in or password-reset link. */
  subjectLink: RegExp;
  /** A subject that talks of a sign-in or a reset without carrying one: a reply, a confirmation. */
  subjectNotLink: RegExp;
}

/** A sample mail a lexicon is tested with: what the recogniser is to make of it, by name. */
export interface Fixture {
  name: string;
  subject: string;
  /** The text the body is read as, links as written. */
  text: string;
  /** The kind of sensitive mail it is, or undefined for ordinary mail. */
  kind: 'code' | 'link' | undefined;
  /** The code to find, when kind is code. */
  code?: string;
  /** Whether a sign-in or reset link is to be found. */
  link?: boolean;
}
