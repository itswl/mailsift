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

/**
 * A folder holding `uids`, whose look back finds `recent` (nothing unless given; false is a refusal). The server
 * gives UIDNEXT only when `uidNext` is given; asked for its newest message, it answers with the last UID it holds
 * at that moment, or false, or fails (`last`). `arrives` lands in the folder while the look back runs, and imapflow's
 * mailbox object moves with it: its message count, as an EXISTS moves it, and its UIDNEXT, as a FETCH or STATUS
 * that names the new UID does.
 */
function folder(
  uids: number[], uidNext?: number,
  options: { recent?: number[] | false; last?: false | 'fails'; arrives?: number } = {},
): { client: ImapFlow; searches: unknown[]; asked: () => number; fetched: () => number } {
  const searches: unknown[] = [];
  const held = [...uids];
  let fetches = 0;
  let asks = 0;
  const mailbox: Record<string, unknown> = { path: 'INBOX', uidValidity: 9n, exists: held.length, ...(uidNext !== undefined ? { uidNext } : {}) };
  const client = {
    mailbox,
    getMailboxLock: async () => ({ path: 'INBOX', release: () => undefined }),
    // imapflow answers a search the server refused with false.
    search: async (query: Record<string, unknown>) => {
      searches.push(query);
      if ('since' in query) {
        if (options.arrives !== undefined) {
          held.push(options.arrives);
          mailbox['exists'] = held.length;
          if (uidNext !== undefined) mailbox['uidNext'] = options.arrives + 1;
        }
        return options.recent ?? [];
      }
      const from = Number(String(query['uid']).split(':')[0]);
      return held.filter((uid) => uid >= from);
    },
    fetchOne: async () => {
      asks += 1;
      if (options.last === 'fails') throw new Error('read ECONNRESET');
      return options.last === false || !held.length ? false : { uid: Math.max(...held) };
    },
    fetch: async function* () { fetches += 1; },
  };
  return { client: client as unknown as ImapFlow, searches, asked: () => asks, fetched: () => fetches };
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

  it('asks for the newest message when the server gave no UIDNEXT', async () => {
    const { client, asked } = folder([4, 8], undefined);
    const first = await fetchNew(client, ACCOUNT, INBOX, undefined);
    expect(first.cursor).toEqual({ uidValidity: '9', lastUid: 8 });
    expect(asked()).toBe(1);
  });

  it('starts at 0 in an empty folder, so its first message is new, without asking the server anything more', async () => {
    // A server may refuse `*` in an empty folder: the folder must not fail its check for being empty.
    for (const empty of [folder([], 1, { last: false }), folder([], undefined, { last: false })]) {
      expect((await fetchNew(empty.client, ACCOUNT, INBOX, undefined)).cursor).toEqual({ uidValidity: '9', lastUid: 0 });
      expect(empty.asked()).toBe(0);
      expect(empty.searches).toEqual([expect.objectContaining({ since: expect.any(Date) })]);
    }
  });

  it('makes no cursor when the server refused the search, so the next poll looks back again', async () => {
    const { client } = folder([3, 17, 50], 51, { recent: false });
    await expect(fetchNew(client, ACCOUNT, INBOX, undefined)).rejects.toThrow('look back for recent mail was refused');
  });

  it('makes no cursor when mail was found but the poll had nothing left to take it with', async () => {
    const { client } = folder([3, 17, 50], 51, { recent: [50] });
    const first = await fetchNew(client, ACCOUNT, INBOX, undefined, { remaining: 0 });
    expect(first).toMatchObject({ messages: [], cursor: undefined });
  });

  it('fails rather than start at 0 when the folder will not say where it ends', async () => {
    const { client } = folder([3, 17, 50], undefined, { last: false });
    await expect(fetchNew(client, ACCOUNT, INBOX, undefined)).rejects.toThrow('did not say which message is its newest');
  });

  it('starts where the folder ended as it was opened, so mail arriving during the look back is read next', async () => {
    // With UIDNEXT, with none, and in a folder that was empty: the message that came meanwhile is past the cursor.
    for (const [box, expected] of [
      [folder([3, 17, 50], 51, { arrives: 51 }), 50],
      [folder([3, 17, 50], undefined, { arrives: 51 }), 50],
      [folder([], undefined, { arrives: 1 }), 0],
    ] as const) {
      expect((await fetchNew(box.client, ACCOUNT, INBOX, undefined)).cursor).toEqual({ uidValidity: '9', lastUid: expected });
    }
  });

  it('does not trust a UIDNEXT too small for the messages the folder holds', async () => {
    const { client, asked } = folder([3, 17, 50], 1);
    expect((await fetchNew(client, ACCOUNT, INBOX, undefined)).cursor).toEqual({ uidValidity: '9', lastUid: 50 });
    expect(asked()).toBe(1);
  });

  it('fails, saying why, when asking for the newest message fails and the look back found nothing', async () => {
    const { client } = folder([3, 17, 50], undefined, { last: 'fails' });
    await expect(fetchNew(client, ACCOUNT, INBOX, undefined)).rejects.toThrow(/newest: read ECONNRESET/);
  });

  it('takes no notice of where the folder ends when the look back found mail', async () => {
    const { client } = folder([3, 17, 50], undefined, { last: 'fails', recent: [17, 50] });
    expect((await fetchNew(client, ACCOUNT, INBOX, undefined)).cursor).toEqual({ uidValidity: '9', lastUid: 50 });
  });

  it('keeps the cursor it was given when a later check finds nothing', async () => {
    const { client, asked } = folder([3, 17, 50], 51);
    expect((await fetchNew(client, ACCOUNT, INBOX, { uidValidity: '9', lastUid: 60 })).cursor).toEqual({ uidValidity: '9', lastUid: 60 });
    expect(asked()).toBe(0);
  });
});
