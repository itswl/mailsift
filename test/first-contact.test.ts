import { describe, expect, it } from 'vitest';
import './setup.js';
import type { ImapFlow } from 'imapflow';
import type { Account } from '../src/config.js';
import type { Folder } from '../src/imap/folders.js';
import { fetchNew } from '../src/imap/client.js';

/**
 * A folder's first check (fetchNew without a cursor): mail is looked for a
 * few days back, and when there is none, the cursor must start at the newest
 * message the folder already holds. Started at 0, the next check's `UID 1:*`
 * took the folder's oldest mail for new, a batch a poll, through its history.
 */

const ACCOUNT: Account = {
  name: 'qq', provider: 'qq', username: 'me@qq.com', host: 'imap.qq.com', port: 993,
  auth: 'password', password: 'x', folders: ['INBOX'], useSsl: true,
};
const INBOX: Folder = { path: 'INBOX', rawPath: 'INBOX', flags: new Set(), isSpam: false, selectable: true };

/** A folder holding `uids`, whose look back finds `recent` (nothing unless given; false is a refusal); UIDNEXT only when given. */
function folder(
  uids: number[], uidNext?: number, options: { recent?: number[] | false; last?: false } = {},
): { client: ImapFlow; searches: unknown[]; fetched: () => number } {
  const searches: unknown[] = [];
  let fetches = 0;
  const client = {
    mailbox: { path: 'INBOX', uidValidity: 9n, ...(uidNext !== undefined ? { uidNext } : {}) },
    getMailboxLock: async () => ({ path: 'INBOX', release: () => undefined }),
    // imapflow answers a search the server refused with false.
    search: async (query: Record<string, unknown>) => {
      searches.push(query);
      if ('since' in query) return options.recent ?? [];
      if (query['uid'] === '*') return options.last ?? (uids.length ? [Math.max(...uids)] : []);
      const from = Number(String(query['uid']).split(':')[0]);
      return uids.filter((uid) => uid >= from);
    },
    fetch: async function* () { fetches += 1; },
  };
  return { client: client as unknown as ImapFlow, searches, fetched: () => fetches };
}

describe('a folder with nothing new on its first check', () => {
  it('starts at the newest message the folder holds, so its old mail is never taken for new', async () => {
    const { client, fetched } = folder([3, 17, 50], 51);
    const first = await fetchNew(client, ACCOUNT, INBOX, undefined);
    expect(first.messages).toEqual([]);
    expect(first.cursor).toEqual({ uidValidity: '9', lastUid: 50 });
    // The next check looks only past it, and finds nothing to fetch.
    const next = await fetchNew(client, ACCOUNT, INBOX, first.cursor);
    expect(next.cursor).toEqual({ uidValidity: '9', lastUid: 50 });
    expect(fetched()).toBe(0);
  });

  it('asks for the last UID when the server gave no UIDNEXT', async () => {
    const { client, searches } = folder([4, 8], undefined);
    const first = await fetchNew(client, ACCOUNT, INBOX, undefined);
    expect(first.cursor).toEqual({ uidValidity: '9', lastUid: 8 });
    expect(searches).toContainEqual({ uid: '*' });
  });

  it('starts at 0 in an empty folder, so its first message is new', async () => {
    const { client } = folder([], 1);
    expect((await fetchNew(client, ACCOUNT, INBOX, undefined)).cursor).toEqual({ uidValidity: '9', lastUid: 0 });
  });

  it('makes no cursor when the server refused the search, so the next poll looks back again', async () => {
    const { client } = folder([3, 17, 50], 51, { recent: false });
    await expect(fetchNew(client, ACCOUNT, INBOX, undefined)).rejects.toThrow('refused to search INBOX');
  });

  it('makes no cursor when mail was found but the poll had nothing left to take it with', async () => {
    const { client } = folder([3, 17, 50], 51, { recent: [50] });
    const first = await fetchNew(client, ACCOUNT, INBOX, undefined, { remaining: 0 });
    expect(first).toMatchObject({ messages: [], cursor: undefined });
  });

  it('fails rather than start at 0 when the folder will not say where it ends', async () => {
    const { client } = folder([3, 17, 50], undefined, { last: false });
    await expect(fetchNew(client, ACCOUNT, INBOX, undefined)).rejects.toThrow('refused to say where the folder ends');
  });

  it('keeps the cursor it was given when a later check finds nothing', async () => {
    const { client, searches } = folder([3, 17, 50], 51);
    expect((await fetchNew(client, ACCOUNT, INBOX, { uidValidity: '9', lastUid: 60 })).cursor).toEqual({ uidValidity: '9', lastUid: 60 });
    expect(searches).not.toContainEqual({ uid: '*' });
  });
});
