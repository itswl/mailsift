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

/** A folder holding `uids`, none of them in the lookback; UIDNEXT given only when `uidNext` is. */
function folder(uids: number[], uidNext?: number): { client: ImapFlow; searches: unknown[]; fetched: () => number } {
  const searches: unknown[] = [];
  let fetches = 0;
  const client = {
    mailbox: { path: 'INBOX', uidValidity: 9n, ...(uidNext !== undefined ? { uidNext } : {}) },
    getMailboxLock: async () => ({ path: 'INBOX', release: () => undefined }),
    search: async (query: Record<string, unknown>) => {
      searches.push(query);
      if ('since' in query) return [];
      if (query['uid'] === '*') return uids.length ? [Math.max(...uids)] : [];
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

  it('keeps the cursor it was given when a later check finds nothing', async () => {
    const { client, searches } = folder([3, 17, 50], 51);
    expect((await fetchNew(client, ACCOUNT, INBOX, { uidValidity: '9', lastUid: 60 })).cursor).toEqual({ uidValidity: '9', lastUid: 60 });
    expect(searches).not.toContainEqual({ uid: '*' });
  });
});
