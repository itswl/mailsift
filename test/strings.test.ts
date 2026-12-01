import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { STRINGS } from '../web/lib/strings.ts';

/**
 * The page's words. That every key is in both languages is the type's to
 * say (the Chinese table is a record of the English keys); what is checked
 * here is what a type cannot see: that both say the same blanks, and that
 * nothing is kept that the page never asks for.
 */

const blanks = (text: string): string[] => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]!).sort();

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(ts|tsx)$/.test(name) && !path.endsWith(join('lib', 'strings.ts')) ? [readFileSync(path, 'utf8')] : [];
  });
}

describe('the page’s words', () => {
  it('leave the same blanks in English and in Chinese', () => {
    const zh = STRINGS['zh-CN'] as Record<string, string>;
    for (const [key, english] of Object.entries(STRINGS.en)) {
      expect(blanks(zh[key] ?? ''), key).toEqual(blanks(english));
    }
  });

  it('are each asked for somewhere in the page, by name or under a prefix a value fills in', () => {
    const text = sources(join(import.meta.dirname, '..', 'web')).join('\n');
    // `ask.op.${...}`, t(`did.${op}` as Key): the words for values the server sends; and word('level', value), the same.
    const prefixes = [
      ...[...text.matchAll(/`([a-z][\w-]*(?:\.[\w-]+)*\.)\$\{/g)].map((match) => match[1]!),
      ...[...text.matchAll(/\bword\(\s*'([\w.-]+)'/g)].map((match) => `${match[1]!}.`),
    ];
    // count('inbox.needs', n) asks for 'inbox.needs.one' as well.
    const counted = new Set([...text.matchAll(/\bcount\(\s*'([\w.-]+)'/g)].map((match) => `${match[1]!}.one`));
    const unasked = Object.keys(STRINGS.en).filter((key) =>
      !text.includes(`'${key}'`) && !text.includes(`"${key}"`) && !counted.has(key) && !prefixes.some((prefix) => key.startsWith(prefix)));
    expect(unasked).toEqual([]);
  });
});
