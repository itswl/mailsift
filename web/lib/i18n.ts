/**
 * What the page says, in each language it speaks.
 *
 * Every word a person reads in the page lives in strings.ts, once per
 * language. Message content is never translated: subjects, summaries and
 * reasons are shown as stored, and what an agent said is shown as it said it.
 */
import { signal } from '@preact/signals';
import { STRINGS, type Key } from './strings.ts';

export type Lang = 'en' | 'zh-CN';

function initialLang(): Lang {
  try {
    const kept = localStorage.getItem('ms-lang');
    if (kept === 'en' || kept === 'zh-CN') return kept;
  } catch { /* no storage: what the browser asks for */ }
  return /^zh/i.test(navigator.language || '') ? 'zh-CN' : 'en';
}

export const lang = signal<Lang>(initialLang());

export function setLang(next: Lang): void {
  lang.value = next;
  document.documentElement.lang = next;
  try { localStorage.setItem('ms-lang', next); } catch { /* not remembered */ }
  // The server words a few things itself (the install manifest, a notification): it reads this.
  document.cookie = `mailsift_lang=${next}; Path=/; Max-Age=31536000; SameSite=Lax`;
}

/**
 * One string, with its blanks filled. A key missing from a language falls
 * back to English, and one missing from both to the key itself, so a gap
 * shows as a gap instead of as nothing.
 */
export function t(key: Key, vars?: Record<string, string | number>): string {
  const table = STRINGS[lang.value] as Record<string, string>;
  let text = table[key] ?? (STRINGS.en as Record<string, string>)[key] ?? key;
  if (vars) {
    for (const [name, value] of Object.entries(vars)) text = text.split(`{${name}}`).join(String(value));
  }
  return text;
}

/** A string that may not have a key: a value from the server (a category, a level) worded when it is known, shown as sent otherwise. */
export function word(prefix: string, value: string | null | undefined): string {
  if (!value) return '';
  const table = STRINGS[lang.value] as Record<string, string>;
  return table[`${prefix}.${value}`] ?? (STRINGS.en as Record<string, string>)[`${prefix}.${value}`] ?? value;
}

/** "1 message" or "3 messages": English counts, Chinese does not. */
export function count(key: Key, n: number, vars: Record<string, string | number> = {}): string {
  const one = `${key}.one` as Key;
  const table = STRINGS[lang.value] as Record<string, string>;
  return t(n === 1 && table[one] !== undefined ? one : key, { n, ...vars });
}
