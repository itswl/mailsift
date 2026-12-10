import { beforeEach, describe, expect, it, vi } from 'vitest';
import './setup.js';
import { EventEmitter } from 'node:events';
import { LiveMailError, MailActionError, type LiveMessage, type MessageHint } from '../src/imap/client.js';
import { liveHandle, SearchCancelled, type LiveItem, type LivePage, type SearchPage } from '../src/imap/mailbox.js';
import type { ReadableMessage } from '../src/imap/readable.js';
import { StateStore } from '../src/services/state.js';
import { forgetLive, forgetSends, type WebBackend } from '../src/web-actions.js';
import { forgetBulk, waitForBatches } from '../src/web-mailbox.js';
import type { WebResponse } from '../src/web-http.js';
import { asOwner, callAction, makeRequest, refusalOf, type ActionCall } from './helpers.js';

/**
 * The action layer for the rest of the mailbox: folders, a folder's
 * messages, a search, and everything a message listed there can be read and
 * acted on with. Its handlers are called by the paths they answer to; what
 * only reads a message is asked of read_message through the gate, as the
 * owner. The mailbox is stood in for here; test/mailbox.test.ts runs the IMAP
 * side against a fake server.
 */

function seeded(): StateStore {
  const state = new StateStore(':memory:');
  state.markSeen('k1', 'me@qq.com', 'subject k1');
  // Stored where the poller found it: the third message of Archive, whose UIDVALIDITY is 5.
  state.recordOutcome('k1', 'critical', true, {
    messageId: '<one@x>', category: 'Finance', sender: 'billing@vendor.com', senderName: 'Vendor', summary: 'summary of k1', folder: 'Archive',
    uid: 3, uidValidity: '5',
  });
  return state;
}

function readable(partial: Partial<ReadableMessage> = {}): ReadableMessage {
  return {
    html: null, htmlOmitted: false, text: 'Hello', quoted: '', truncated: false,
    from: { name: 'Ann', address: 'ann@example.com' }, to: [{ name: '', address: 'me@qq.com' }], cc: [], replyTo: [],
    subject: 'Old news', date: '2025-01-02T03:04:05.000Z', messageId: '<old@x>', inReplyTo: null, references: [],
    auth: { result: 'none', dkim: null, spf: null, dmarc: null, signedBy: null }, unsubscribe: null, inlineImages: 0, ...partial,
  };
}

const OLD = liveHandle({ account: 'me@qq.com', folder: 'Archive', uidValidity: '5', uid: 9, messageId: '<old@x>' });
const ONE = liveHandle({ account: 'me@qq.com', folder: 'Archive', uidValidity: '5', uid: 3, messageId: '<one@x>' });

function item(uid: number, messageId: string, subject: string): LiveItem {
  return {
    handle: liveHandle({ account: 'me@qq.com', folder: 'Archive', uidValidity: '5', uid, messageId }), account: 'me@qq.com', folder: 'Archive',
    uid, uidValidity: '5', messageId, storedId: messageId, subject, from: { name: 'Ann', address: 'ann@example.com' }, to: [],
    date: '2025-01-02T03:04:05.000Z', size: 1200, flags: { seen: false, flagged: false, answered: false }, attachments: false,
  };
}

interface Calls { read: Array<{ messageId: string; hint: unknown }>; act: Array<{ messageId: string; action: string; hint: unknown }>; searched: unknown[] }

function fake(overrides: Partial<WebBackend> = {}): { calls: Calls; backend: Partial<WebBackend> } {
  const calls: Calls = { read: [], act: [], searched: [] };
  return {
    calls,
    backend: {
      read: async (_account, messageId, hint) => {
        calls.read.push({ messageId, hint });
        return { readable: readable({ messageId }), folder: 'Archive', flags: { seen: false, flagged: false, answered: false }, uid: 9, uidValidity: '5' } as LiveMessage;
      },
      act: async (account, messageId, action, options) => {
        calls.act.push({ messageId, action, hint: options?.hint });
        const moved = action === 'archive' ? 'Archive2' : action === 'trash' ? 'Trash' : action === 'move' ? options?.destination : undefined;
        return {
          action, account: account.username, messageId, sourceFolder: 'Archive',
          ...(moved ? { destinationFolder: moved, destinationIsSpam: false, destinationUid: 77, destinationUidValidity: '6' } : {}),
          ...(action === 'trash' ? { destinationIsTrash: true } : {}),
        };
      },
      send: async (_account, mail) => ({ messageId: '<sent@x>', raw: Buffer.from('raw'), copy: Buffer.from('raw'), accepted: mail.to, rejected: [] }),
      attachments: async () => ({ folder: 'Archive', manifest: { items: [], truncated: false } }),
      appendSent: async () => 'Sent',
      savesSentCopy: () => true,
      sending: () => ({ available: true }),
      folders: async () => [{
        path: 'INBOX', name: 'INBOX', parent: null, depth: 0, delimiter: '/', flags: [], specialUse: null, specialUseSource: null,
        role: 'inbox', selectable: true, subscribed: true, messages: 3, unseen: 1,
      }],
      browse: async (_account, folder): Promise<LivePage> => ({
        account: 'me@qq.com', folder, uidValidity: '5', total: 2, items: [item(9, '<old@x>', 'Old news'), item(3, '<one@x>', 'subject k1')], next: '5.3',
      }),
      search: async (_account, options): Promise<SearchPage> => {
        calls.searched.push(options.query);
        return { account: 'me@qq.com', query: options.query, folders: ['INBOX'], items: [item(9, '<old@x>', 'Old news')], total: 1, next: null, limited: { reason: 'provider', scanned: 2000 } };
      },
      ...overrides,
    },
  };
}

type CallOptions = Omit<ActionCall, 'backend'>;

function call(
  store: StateStore, path: string, options: CallOptions = {}, mailbox = fake(),
): Promise<{ answer: WebResponse; json: Record<string, unknown> }> {
  return callAction(store, path, { ...options, backend: mailbox.backend });
}
const post = (store: StateStore, path: string, body: unknown, mailbox = fake(), as: 'read' | 'write' = 'write') =>
  call(store, path, { method: 'POST', body, as }, mailbox);

/** One message read live, as the owner's reader asks for it, by a key or by the handle a folder listed it under. */
const read = (store: StateStore, messageId: string, mailbox = fake()): Promise<Record<string, unknown>> =>
  asOwner(store, 'read_message', { messageId, html: true }, { backend: mailbox.backend });

beforeEach(() => {
  forgetLive();
  forgetSends();
  forgetBulk();
  process.env.MAIL_ACCOUNT_1 = 'qq|me@qq.com|pw';
  process.env.MAIL_ACCOUNT_1_NAME = 'personal';
});

describe('listing the rest of the mailbox', () => {
  it('lists a mailbox\'s folders to any session, and refuses one that is not configured', async () => {
    const store = seeded();
    const listed = await call(store, '/api/folders?account=me%40qq.com', { as: 'read' });
    expect(listed.answer.status).toBe(200);
    expect(listed.json).toMatchObject({ account: 'me@qq.com', name: 'personal', folders: [{ path: 'INBOX', role: 'inbox', unseen: 1 }] });
    expect(listed.answer.cacheControl).toBe('no-store');
    expect((await call(store, '/api/folders?account=other%40x.com')).json).toMatchObject({ error: { code: 'unconfigured'  }});
  });

  it('lists a folder with each message\'s handle, and what was stored about the ones mailsift keeps', async () => {
    const store = seeded();
    const { json } = await call(store, '/api/folder?account=me%40qq.com&folder=Archive', { as: 'read' });
    const items = json['items'] as Array<Record<string, unknown>>;
    expect(json).toMatchObject({ folder: 'Archive', total: 2, next: '5.3' });
    expect(items[0]).toMatchObject({ handle: OLD, subject: 'Old news', flags: { seen: false } });
    expect(items[0]).not.toHaveProperty('key');
    // The stored one: its key, how it was judged, whether it was dealt with.
    expect(items[1]).toMatchObject({ handle: ONE, key: 'k1', stored: { importance: 'critical', summary: 'summary of k1', handledAt: null } });
    // Nothing listed live is stored.
    expect(store.getMail('<old@x>')).toBeUndefined();
    expect((await call(store, '/api/folder?account=me%40qq.com')).json).toMatchObject({ error: { code: 'badRequest'  }});
  });

  it('says a folder or a folder list that took too long is slow to list, not that a message was', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const store = seeded();
      const slow = fake({ browse: () => new Promise(() => undefined), folders: () => new Promise(() => undefined) });
      const page = call(store, '/api/folder?account=me%40qq.com&folder=Travel%2F2025', {}, slow);
      const list = call(store, '/api/folders?account=me%40qq.com', {}, slow);
      await vi.advanceTimersByTimeAsync(26_000);
      expect((await page).json).toMatchObject({ error: { code: 'folderTimeout'  }});
      expect((await list).json).toMatchObject({ error: { code: 'foldersTimeout'  }});
    } finally {
      vi.useRealTimers();
    }
  });

  it('says a folder that is gone, or that changed under the pages already shown, in words of its own', async () => {
    const store = seeded();
    const gone = fake({ browse: async () => { throw new LiveMailError('folder', 'no such folder'); } });
    expect((await call(store, '/api/folder?account=me%40qq.com&folder=Gone', {}, gone)).json).toMatchObject({ error: { code: 'noFolder'  }});
    const rebuilt = fake({ browse: async () => { throw new LiveMailError('cursor', 'rebuilt'); } });
    const answer = await call(store, '/api/folder?account=me%40qq.com&folder=Archive&before=4.9', {}, rebuilt);
    expect(answer.answer.status).toBe(409);
    expect(answer.json).toMatchObject({ error: { code: 'liveCursor'  }});
  });

  it('searches the mailbox, and passes on that a search was limited to recent subjects and senders', async () => {
    const store = seeded();
    const mailbox = fake();
    const { json } = await call(store, '/api/search?account=me%40qq.com&q=old', { as: 'read' }, mailbox);
    expect(json).toMatchObject({ query: 'old', total: 1, limited: { reason: 'provider', scanned: 2000 }, items: [{ handle: OLD }] });
    expect(mailbox.calls.searched).toEqual(['old']);
    expect((await call(store, '/api/search?account=me%40qq.com&q=%20')).json).toMatchObject({ error: { code: 'badRequest'  }});
    // Which mailbox was searched is on record, never what for.
    expect(store.listMcpAudit(5).find((row) => row.action === 'web:search')?.target).toBe('me@qq.com|');
  });

  it('lets a newer search from the page take the place of one still running', async () => {
    const store = seeded();
    let firstStopped = false;
    let release!: () => void;
    const slow = fake({
      search: (_account, options) => new Promise<SearchPage>((resolve, reject) => {
        options.signal?.addEventListener('abort', () => { firstStopped = true; reject(new SearchCancelled()); });
        release = () => resolve({ account: 'me@qq.com', query: options.query, folders: [], items: [], total: 0, next: null });
      }),
    });
    const client = 'one-page';
    const ask = (q: string) => call(store, `/api/search?account=me%40qq.com&q=${q}`, { client }, slow);
    const first = ask('a');
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = ask('ab');
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(firstStopped).toBe(true);
    release();
    expect((await second).answer.status).toBe(200);
    const stopped = await first;
    expect(stopped.answer.status).toBe(409);
    expect(stopped.json).toMatchObject({ error: { code: 'superseded'  }});
  });

  it('stops a search only for a newer one from the same tab, not from another tab on the same address', async () => {
    const store = seeded();
    const stopped: string[] = [];
    const waiting: Array<() => void> = [];
    const slow = fake({
      search: (_account, options) => new Promise<SearchPage>((resolve, reject) => {
        options.signal?.addEventListener('abort', () => { stopped.push(options.query); reject(new SearchCancelled()); });
        waiting.push(() => resolve({ account: 'me@qq.com', query: options.query, folders: [], items: [], total: 0, next: null }));
      }),
    });
    const ask = (q: string, tab: string) =>
      call(store, `/api/search?account=me%40qq.com&q=${q}&tab=${tab}`, { client: '203.0.113.9' }, slow);
    const left = ask('invoice', 'tab-left-1');
    await new Promise((resolve) => setTimeout(resolve, 5));
    const right = ask('receipt', 'tab-right-2');
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(stopped).toEqual([]);
    const leftAgain = ask('invoices', 'tab-left-1');
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(stopped).toEqual(['invoice']);
    for (const go of waiting) go();
    expect((await left).answer.status).toBe(409);
    expect((await right).answer.status).toBe(200);
    expect((await leftAgain).answer.status).toBe(200);
  });

  it('gives up a search the page stops waiting for', async () => {
    const store = seeded();
    let stopped = false;
    const slow = fake({
      search: (_account, options) => new Promise<SearchPage>((_resolve, reject) => {
        options.signal?.addEventListener('abort', () => { stopped = true; reject(new SearchCancelled()); });
      }),
    });
    const path = '/api/search?account=me%40qq.com&q=invoice';
    const socket = new EventEmitter();
    const request = Object.assign(makeRequest({ url: path }), { socket });
    const asked = call(store, path, { request, client: 'page' }, slow);
    await new Promise((resolve) => setTimeout(resolve, 5));
    socket.emit('close');
    await asked;
    expect(stopped).toBe(true);
  });
});

describe('a message named by its handle', () => {
  it('is read exactly where the folder listed it, and described by what the mailbox says when nothing was stored', async () => {
    const store = seeded();
    const mailbox = fake();
    const message = await read(store, OLD, mailbox);
    expect(message).toMatchObject({
      handle: OLD, stored: false, subject: 'Old news', from: { name: 'Ann', address: 'ann@example.com' }, text: 'Hello', folder: 'Archive',
    });
    // Nothing was stored about it: it has no key and no record.
    expect(message).not.toHaveProperty('key');
    expect(message).not.toHaveProperty('record');
    expect(mailbox.calls.read).toEqual([{ messageId: '<old@x>', hint: { folder: 'Archive', uid: 9, uidValidity: '5', exact: true } }]);
  });

  it('is the stored record when the mailbox has one with its Message-ID', async () => {
    const store = seeded();
    expect(await read(store, ONE)).toMatchObject({
      key: 'k1', importance: 'critical', handle: ONE, stored: true, record: { dedupKey: 'k1', summary: 'summary of k1' },
    });
  });

  it('is refused when forged, when it is also a stored message\'s Message-ID, and for a mailbox not configured', async () => {
    const store = seeded();
    expect(await refusalOf(read(store, 'live:nonsense'))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect((await post(store, '/api/action', { key: 'live:nonsense', action: 'star' })).json).toMatchObject({ error: { code: 'badHandle'  }});
    // A sender can write a Message-ID that spells a handle: neither is guessed.
    store.markSeen('k9', 'me@qq.com', 'look-alike');
    store.recordOutcome('k9', 'info', false, { messageId: OLD, folder: 'INBOX' });
    expect(await refusalOf(read(store, OLD))).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('ambiguousHandle') });
    expect((await post(store, '/api/action', { key: OLD, action: 'star' })).json).toMatchObject({ error: { code: 'ambiguousHandle'  }});
    const elsewhere = liveHandle({ account: 'other@x.com', folder: 'INBOX', uidValidity: '1', uid: 1, messageId: '<a@x>' });
    expect(await refusalOf(read(store, elsewhere))).toMatchObject({ code: 'ACCOUNT_UNKNOWN' });
    expect((await post(store, '/api/action', { key: elsewhere, action: 'star' })).json).toMatchObject({ error: { code: 'unconfigured'  }});
  });

  it('is refused once the message is no longer where the folder listed it', async () => {
    const store = seeded();
    const moved = fake({
      read: async () => { throw new LiveMailError('moved', 'gone'); },
      act: async () => { throw new LiveMailError('stale', 'rebuilt'); },
    });
    expect(await refusalOf(read(store, OLD, moved))).toMatchObject({
      code: 'NOT_FOUND', message: expect.stringContaining('no longer where it was listed'),
    });
    // The composer, which reads the same message through the action layer, is told in the layer's own code.
    const draft = await call(store, `/api/reply?key=${encodeURIComponent(OLD)}`, {}, moved);
    expect(draft.answer.status).toBe(409);
    expect(draft.json).toMatchObject({ error: { code: 'liveStale', reason: 'moved'  }});
    const acted = await post(store, '/api/action', { key: OLD, action: 'star' }, moved);
    expect(acted.json).toMatchObject({ error: { code: 'liveStale', reason: 'stale'  }});
    // Refused, and on record as refused.
    expect(store.listMailActions(1)[0]).toMatchObject({ action: 'star', success: false, messageId: '<old@x>' });
  });

  it('is acted on where it is, and the answer says where it went', async () => {
    const store = seeded();
    const mailbox = fake();
    const { json } = await post(store, '/api/action', { key: OLD, action: 'move', destination: 'Projects' }, mailbox);
    expect(json).toMatchObject({ ok: true, action: 'move', moved: { folder: 'Projects' } });
    expect(json).not.toHaveProperty('row');
    const after = (json['moved'] as { handle: string }).handle;
    expect(after).toBe(liveHandle({ account: 'me@qq.com', folder: 'Projects', uidValidity: '6', uid: 77, messageId: '<old@x>' }));
    expect(mailbox.calls.act[0]).toEqual({ messageId: '<old@x>', action: 'move', hint: { folder: 'Archive', uid: 9, uidValidity: '5', exact: true } });
    expect(store.listMailActions(1)[0]).toMatchObject({ action: 'move', success: true, sourceFolder: 'Archive', destinationFolder: 'Projects' });
  });

  it('keeps the books of the stored record it names: binned is dealt with, and the record follows the message', async () => {
    const store = seeded();
    const { json } = await post(store, '/api/action', { key: ONE, action: 'trash' });
    expect(json).toMatchObject({ ok: true, row: { dedupKey: 'k1', folder: 'Trash' } });
    expect(store.getMail('k1')?.handledAt).not.toBeNull();
    expect(store.placeOf('k1')).toEqual({ uid: 77, uidValidity: '6' });
  });

  it('has a place in the queue only when mailsift stored it', async () => {
    const store = seeded();
    const refused = await post(store, '/api/handled', { key: OLD, handled: true });
    expect(refused.answer.status).toBe(409);
    expect(refused.json).toMatchObject({ error: { code: 'notStored'  }});
    expect((await post(store, '/api/snooze', { key: OLD, until: 'now' })).json).toMatchObject({ error: { code: 'notStored'  }});
    expect((await post(store, '/api/feedback', { key: OLD, label: 'correct' })).json).toMatchObject({ error: { code: 'notStored'  }});
    const marked = await post(store, '/api/handled', { key: ONE, handled: true });
    expect(marked.json).toMatchObject({ key: 'k1', handled: true });
  });

  it('is answered as any message is, threaded and flagged answered where it is, and leaves the queue alone when nothing was stored', async () => {
    const store = seeded();
    const mailbox = fake();
    const draft = await call(store, `/api/reply?key=${encodeURIComponent(OLD)}`, {}, mailbox);
    expect(draft.json).toMatchObject({ key: OLD, to: ['ann@example.com'], subject: 'Re: Old news' });
    const sent = await post(store, '/api/send', { replyTo: OLD, to: ['ann@example.com'], subject: 'Re: Old news', text: 'Thanks' }, mailbox);
    expect(sent.json).toMatchObject({ sent: true });
    expect(sent.json).not.toHaveProperty('handled');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(mailbox.calls.act).toEqual([{ messageId: '<old@x>', action: 'answered', hint: { folder: 'Archive', uid: 9, uidValidity: '5', exact: true } }]);
    // Answering the stored one from its folder deals with it in the queue.
    const stored = await post(store, '/api/send', { replyTo: ONE, to: ['ann@example.com'], subject: 'Re', text: 'Thanks' }, mailbox);
    expect(stored.json).toMatchObject({ sent: true, handled: true });
    expect(store.getMail('k1')?.handledAt).not.toBeNull();
  });

  it('is forwarded with its files, read where it is', async () => {
    const store = seeded();
    const fetched: Array<{ messageId: string; hint: MessageHint | string | undefined }> = [];
    const mailbox = fake({
      attachments: async (_account, messageId, hint) => {
        fetched.push({ messageId, hint });
        return { folder: 'Archive', manifest: { items: [{ partId: '2', filename: 'a.pdf', contentType: 'application/pdf', sizeBytes: 10, inline: false }], truncated: false } };
      },
      attachment: async (_account, _messageId, partId) => ({ metadata: { partId, filename: 'a.pdf', contentType: 'application/pdf', inline: false }, content: Buffer.from('pdf') }),
    });
    const draft = await call(store, `/api/forward?key=${encodeURIComponent(OLD)}`, {}, mailbox);
    expect(draft.json).toMatchObject({ key: OLD, subject: 'Fwd: Old news', attachments: [{ partId: '2', filename: 'a.pdf' }] });
    expect(fetched[0]).toEqual({ messageId: '<old@x>', hint: { folder: 'Archive', uid: 9, uidValidity: '5', exact: true } });
    const sent = await post(store, '/api/send', { forwardOf: OLD, forwardAttachments: ['2'], to: ['bob@example.com'], subject: 'Fwd', text: '' }, mailbox);
    expect(sent.json).toMatchObject({ sent: true });
  });

  it('has no conversation when nothing was stored about it', async () => {
    // Its attachments are listed where the handle says it is by list_attachments, which reads the mailbox itself:
    // test/mcp-attachments.test.ts holds it to that place.
    const store = seeded();
    const conversation = await asOwner(store, 'get_conversation', { messageId: OLD });
    expect(conversation).toMatchObject({ key: OLD, count: 0, messages: [] });
  });
});

describe('many messages at once', () => {
  function stored(): StateStore {
    const state = seeded();
    for (const [key, id, sender] of [['k2', '<two@x>', 'promo@shop.example'], ['k3', '<three@x>', 'promo@shop.example']] as const) {
      state.markSeen(key, 'me@qq.com', `subject ${key}`);
      state.recordOutcome(key, 'info', false, { messageId: id, sender, folder: 'INBOX' });
    }
    return state;
  }
  /** A mailbox that does each action of a batch, and says how many batches it was asked for. */
  function batches(overrides: Partial<WebBackend> = {}) {
    const asked: Array<{ account: string; action: string; targets: unknown[] }> = [];
    const mailbox = fake({
      bulk: async (account, targets, action, options, each) => {
        asked.push({ account: account.username, action, targets: [...targets] });
        return targets.map((target, index) => {
          const outcome = target.messageId === '<gone@x>' ? { missing: true as const }
            : action === 'not_spam' && target.messageId === '<one@x>' ? { error: new MailActionError('not_applicable', 'the message is not in a spam folder') }
              : {
                done: {
                  action, account: account.username, messageId: target.messageId, sourceFolder: 'INBOX',
                  ...(action === 'spam' ? { destinationFolder: 'Junk', destinationIsSpam: true }
                    : action === 'not_spam' ? { destinationFolder: 'INBOX', destinationIsSpam: false }
                      : action === 'move' ? { destinationFolder: options.destination!, destinationIsSpam: false } : {}),
                },
              };
          each?.(index, outcome);
          return outcome;
        });
      },
      ...overrides,
    });
    return { asked, mailbox };
  }

  it('acts on each over one batch per mailbox, and answers for each', async () => {
    process.env.MAIL_ACCOUNT_2 = 'gmail_pw|me@gmail.com|pw';
    const store = stored();
    const elsewhere = liveHandle({ account: 'me@gmail.com', folder: 'INBOX', uidValidity: '1', uid: 4, messageId: '<g@x>' });
    const { asked, mailbox } = batches();
    const { json } = await post(store, '/api/bulk', { items: ['k1', 'k2', OLD, elsewhere, 'missing-key'], action: 'star' }, mailbox);
    expect(asked.map((batch) => [batch.account, batch.targets.length])).toEqual([['me@qq.com', 3], ['me@gmail.com', 1]]);
    expect(json).toMatchObject({ action: 'star', done: 4, skipped: 0, failed: 1 });
    const results = json['results'] as Array<Record<string, unknown>>;
    expect(results.map((r) => [r['key'], r['status']])).toEqual([
      ['k1', 'done'], ['k2', 'done'], [OLD, 'done'], [elsewhere, 'done'], ['missing-key', 'failed'],
    ]);
    expect(results[4]).toMatchObject({ code: 'notFound' });
    // Each audited as one action alone is.
    expect(store.listMailActions(10).filter((row) => row.action === 'star')).toHaveLength(4);
  });

  it('keeps the books of stored messages, skips what an action does not apply to, and fails what is not there', async () => {
    const store = stored();
    const { mailbox } = batches();
    const spam = await post(store, '/api/bulk', { items: ['k2', 'k3', ONE], action: 'spam' }, mailbox);
    expect(spam.json).toMatchObject({ done: 3 });
    expect(store.getMail('k2')).toMatchObject({ folder: 'Junk', inSpam: true });
    expect(store.getMail('k2')?.handledAt).not.toBeNull();
    // Two of one sender's messages put in spam: a rule, as two false positives make one.
    expect(store.feedbackRuleHints(2).neverImportant).toContain('promo@shop.example');
    const back = await post(store, '/api/bulk', { items: ['k1', 'k2'], action: 'not_spam' }, mailbox);
    expect((back.json['results'] as Array<Record<string, unknown>>).map((r) => [r['status'], r['code'] ?? ''])).toEqual([['skipped', 'notApplicable'], ['done', '']]);
    // The owner said one of the sender's messages is not spam: the spam no longer counts against the sender.
    expect(store.feedbackRuleHints(2).neverImportant).not.toContain('promo@shop.example');
    const gone = await post(store, '/api/bulk', { items: [liveHandle({ account: 'me@qq.com', folder: 'INBOX', uidValidity: '1', uid: 9, messageId: '<gone@x>' })], action: 'archive' }, mailbox);
    expect(gone.json['results']).toEqual([expect.objectContaining({ status: 'failed', code: 'actionNotFound' })]);
  });

  it('marks done and puts off only what mailsift stored, and marks the done ones read in one batch per mailbox', async () => {
    const store = stored();
    const { asked, mailbox } = batches();
    const done = await post(store, '/api/bulk', { items: ['k1', 'k2', OLD], action: 'done' }, mailbox);
    expect((done.json['results'] as Array<Record<string, unknown>>).map((r) => [r['status'], r['code'] ?? ''])).toEqual([
      ['done', ''], ['done', ''], ['skipped', 'notStored'],
    ]);
    expect(store.getMail('k1')?.handledAt).not.toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(asked).toEqual([expect.objectContaining({ action: 'mark_read', account: 'me@qq.com' })]);
    expect(asked[0]!.targets).toHaveLength(2);
    // Done again: nothing changes, and it says so.
    const again = await post(store, '/api/bulk', { items: ['k1'], action: 'done' }, mailbox);
    expect(again.json['results']).toEqual([expect.objectContaining({ status: 'skipped', code: 'unchanged' })]);
    const later = new Date(Date.now() + 3_600_000).toISOString();
    // k2 was marked done above: a reminder for the batch does not bring it back.
    const snoozed = await post(store, '/api/bulk', { items: ['k2', 'k3'], action: 'snooze', until: later }, mailbox);
    expect(snoozed.json).toMatchObject({ done: 1, skipped: 1 });
    expect((snoozed.json['results'] as Array<Record<string, unknown>>)[0]).toMatchObject({ key: 'k2', status: 'skipped', code: 'alreadyDone' });
    expect(store.getMail('k2')).toMatchObject({ snoozedUntil: null });
    expect(store.getMail('k2')?.handledAt).not.toBeNull();
    expect(store.getMail('k3')?.snoozedUntil).toBe(later);
    expect((await post(store, '/api/bulk', { items: ['k3'], action: 'snooze', until: '2020-01-01T00:00:00Z' }, mailbox)).json).toMatchObject({ error: { code: 'snoozePast'  }});
    expect(store.listMcpAudit(20).filter((row) => row.action === 'web:snooze')).toHaveLength(1);
  });

  it('is done once when the same batch is asked for twice', async () => {
    const store = stored();
    const { asked, mailbox } = batches();
    const first = await post(store, '/api/bulk', { items: ['k1'], action: 'archive', id: 'press-0001' }, mailbox);
    const second = await post(store, '/api/bulk', { items: ['k1'], action: 'archive', id: 'press-0001' }, mailbox);
    expect(asked).toHaveLength(1);
    expect(second.json).toEqual(first.json);
  });

  it('is refused to a read session, beyond a hundred messages, and without a destination for a move', async () => {
    const store = stored();
    const { asked, mailbox } = batches();
    expect((await post(store, '/api/bulk', { items: ['k1'], action: 'archive' }, mailbox, 'read')).json).toMatchObject({ error: { code: 'readOnly'  }});
    expect((await post(store, '/api/bulk', { items: ['k1'], action: 'done' }, mailbox, 'read')).json).toMatchObject({ error: { code: 'readOnly'  }});
    const many = Array.from({ length: 101 }, (_, n) => `k${n}`);
    expect((await post(store, '/api/bulk', { items: many, action: 'star' }, mailbox)).json).toMatchObject({ error: { code: 'bulk_too_many'  }});
    expect((await post(store, '/api/bulk', { items: ['k1'], action: 'move' }, mailbox)).json).toMatchObject({ error: { code: 'badRequest'  }});
    expect((await post(store, '/api/bulk', { items: ['k1'], action: 'delete' }, mailbox)).json).toMatchObject({ error: { code: 'badRequest'  }});
    expect(asked).toEqual([]);
  });

  it('says which of a batch were where the action puts them already, so the page does not say they moved', async () => {
    const store = stored();
    const { mailbox } = batches({
      bulk: async (account, targets, action, _options, each) => targets.map((target, index) => {
        const there = target.messageId === '<two@x>';
        const outcome = {
          done: {
            action, account: account.username, messageId: target.messageId, sourceFolder: there ? 'Junk' : 'INBOX',
            destinationFolder: 'Junk', destinationIsSpam: true, ...(there ? { already: true } : {}),
          },
        };
        each?.(index, outcome);
        return outcome;
      }),
    });
    const { json } = await post(store, '/api/bulk', { items: ['k2', 'k3'], action: 'spam' }, mailbox);
    expect(json).toMatchObject({ done: 2 });
    expect(json['results']).toEqual([
      expect.objectContaining({ key: 'k2', status: 'done', already: true }),
      expect.not.objectContaining({ already: true }),
    ]);
    // Counted done, as docs/mcp.md and the reader say, and not a second vote against the sender.
    expect(store.feedbackSummary()['spam']).toBe(1);
  });

  it('says a mailbox has no spam folder, for each message, and changes nothing', async () => {
    const store = stored();
    const { mailbox } = batches({
      bulk: async (_account, targets, _action, _options, each) => targets.map((_, index) => {
        const outcome = { error: new MailActionError('invalid_destination', 'this mailbox has no spam folder') };
        each?.(index, outcome);
        return outcome;
      }),
    });
    const { json } = await post(store, '/api/bulk', { items: ['k2'], action: 'spam' }, mailbox);
    expect(json['results']).toEqual([expect.objectContaining({ status: 'failed', code: 'action_invalid_destination', error: 'this mailbox has no spam folder' })]);
    expect(store.getMail('k2')).toMatchObject({ folder: 'INBOX', handledAt: null });
    expect(store.feedbackSummary()['spam']).toBeUndefined();
  });

  it('moves one message into spam, or out of it, with the judgement recorded either way', async () => {
    const store = stored();
    const mailbox = fake({
      act: async (account, messageId, action) => ({
        action, account: account.username, messageId, sourceFolder: action === 'not_spam' ? 'Junk' : 'INBOX',
        destinationFolder: action === 'spam' ? 'Junk' : 'INBOX', destinationIsSpam: action === 'spam',
      }),
    });
    expect((await post(store, '/api/action', { key: 'k2', action: 'spam' }, mailbox)).json).toMatchObject({ ok: true, row: { folder: 'Junk', inSpam: true } });
    expect((await post(store, '/api/action', { key: 'k2', action: 'not_spam' }, mailbox)).json).toMatchObject({ ok: true, row: { folder: 'INBOX', inSpam: false } });
    expect(store.feedbackSummary()).toMatchObject({ spam: 1, not_spam: 1 });
  });

  it('puts a message Not spam takes back where Spam found it in the queue: open if it was open, done if it was done', async () => {
    const store = stored();
    const { mailbox } = batches();
    expect((await post(store, '/api/bulk', { items: ['k3'], action: 'done' }, mailbox)).json).toMatchObject({ done: 1 });
    const doneAt = store.getMail('k3')?.handledAt;
    const before = store.attentionCount();
    expect((await post(store, '/api/bulk', { items: ['k2', 'k3'], action: 'spam' }, mailbox)).json).toMatchObject({ done: 2 });
    expect(store.getMail('k2')?.handledAt).not.toBeNull();
    expect((await post(store, '/api/bulk', { items: ['k2', 'k3'], action: 'not_spam' }, mailbox)).json).toMatchObject({ done: 2 });
    // k2 was open before Spam took it: it is open again, and counted again.
    expect(store.getMail('k2')).toMatchObject({ handledAt: null, inSpam: false });
    expect(store.attentionCount()).toBe(before);
    // k3 was done by the owner before: it stays done, as it was.
    expect(store.getMail('k3')?.handledAt).toBe(doneAt);
    // Spam and Not spam again, the one-message way, after the owner marked it done in between: done stays.
    const one = fake({
      act: async (account, messageId, action) => ({
        action, account: account.username, messageId, sourceFolder: action === 'not_spam' ? 'Junk' : 'INBOX',
        destinationFolder: action === 'spam' ? 'Junk' : 'INBOX', destinationIsSpam: action === 'spam',
      }),
    });
    expect((await post(store, '/api/action', { key: 'k2', action: 'spam' }, one)).json).toMatchObject({ ok: true });
    store.setHandled('k2', false);
    store.setHandled('k2', true);
    const marked = store.getMail('k2')?.handledAt;
    expect((await post(store, '/api/action', { key: 'k2', action: 'not_spam' }, one)).json).toMatchObject({ ok: true });
    expect(store.getMail('k2')?.handledAt).toBe(marked);
  });

  it('keeps a record\'s books only when the message a mailbox acted on is the record\'s own', async () => {
    const store = stored();
    store.rememberUid('k2', 'INBOX', 4, '1');
    // The mailbox says what it moved: at the record's place, or from its sender elsewhere, it is the record's.
    const moved = (sourceUid: number, sourceFrom: string) => fake({
      act: async (account, messageId, action) => ({
        action, account: account.username, messageId, sourceFolder: 'INBOX', sourceUid, sourceUidValidity: '1', sourceFrom,
        destinationFolder: 'Archive', destinationIsSpam: false, destinationUid: 30, destinationUidValidity: '7',
      }),
    });
    expect((await post(store, '/api/action', { key: 'k2', action: 'archive' }, moved(9, 'attacker@evil.example'))).json).toMatchObject({ ok: true });
    expect(store.getMail('k2')).toMatchObject({ folder: 'INBOX', handledAt: null });
    expect(store.placeOf('k2')).toEqual({ uid: 4, uidValidity: '1' });
    expect((await post(store, '/api/action', { key: 'k2', action: 'archive' }, moved(9, 'promo@shop.example'))).json).toMatchObject({ ok: true, row: { folder: 'Archive' } });
    expect(store.placeOf('k2')).toEqual({ uid: 30, uidValidity: '7' });
    expect(store.getMail('k2')?.handledAt).not.toBeNull();
    // At its own place, whatever the envelope says.
    store.rememberUid('k3', 'INBOX', 5, '1');
    expect((await post(store, '/api/action', { key: 'k3', action: 'archive' }, moved(5, 'someone@else.example'))).json).toMatchObject({ row: { folder: 'Archive' } });
  });

  it('says which senders a batch put in spam made low priority', async () => {
    const store = stored();
    const { mailbox } = batches();
    const { json } = await post(store, '/api/bulk', { items: ['k2', 'k3'], action: 'spam' }, mailbox);
    expect(json).toMatchObject({ done: 2, muted: ['promo@shop.example'] });
    // Already low priority: not said again.
    store.markSeen('k4', 'me@qq.com', 'subject k4');
    store.recordOutcome('k4', 'info', false, { messageId: '<four@x>', sender: 'promo@shop.example', folder: 'INBOX' });
    expect((await post(store, '/api/bulk', { items: ['k4'], action: 'spam' }, mailbox)).json).not.toHaveProperty('muted');
  });

  it('answers with what is still under way as pending, not failed, and records it when the mailbox answers', async () => {
    const store = stored();
    waitForBatches(40);
    let finish!: () => void;
    const { mailbox } = batches({
      bulk: async (account, targets, action, _options, each) => {
        const outcomes = targets.map((target) => ({
          done: { action, account: account.username, messageId: target.messageId, sourceFolder: 'INBOX', destinationFolder: 'Archive', destinationIsSpam: false },
        }));
        each?.(0, outcomes[0]!);
        await new Promise<void>((resolve) => { finish = resolve; });
        outcomes.slice(1).forEach((outcome, index) => each?.(index + 1, outcome));
        return outcomes;
      },
    });
    const { json } = await post(store, '/api/bulk', { items: ['k2', 'k3'], action: 'archive' }, mailbox);
    expect(json).toMatchObject({ done: 1, failed: 0, pending: 1 });
    expect((json['results'] as Array<Record<string, unknown>>).map((r) => r['status'])).toEqual(['done', 'pending']);
    finish();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(store.getMail('k3')).toMatchObject({ folder: 'Archive' });
    expect(store.getMail('k3')?.handledAt).not.toBeNull();
  });

  it('works out which senders spam has muted once, not once for each vote', () => {
    const store = new StateStore(':memory:');
    // Many senders, each with mail put in spam and some taken out again.
    // Six thousand votes: once per vote took most of a second, once in all takes a few milliseconds.
    for (let n = 0; n < 6000; n += 1) {
      const sender = `s${n % 500}@spam.example`;
      store.markSeen(`m${n}`, 'me@qq.com', `subject ${n}`);
      store.recordOutcome(`m${n}`, 'info', false, { messageId: `<m${n}@x>`, sender, folder: 'INBOX' });
      store.recordFeedback(`<m${n}@x>`, n % 7 === 0 ? 'not_spam' : 'spam', '', `m${n}`);
    }
    const started = performance.now();
    const hints = store.feedbackRuleHints(2);
    expect(performance.now() - started).toBeLessThan(150);
    expect(hints.neverImportant.length).toBeGreaterThan(0);
  });

  it('counts spam put there after the owner last took a sender\'s mail out of it, and not before', () => {
    const store = stored();
    const vote = (key: string, label: 'spam' | 'not_spam'): void => store.recordFeedback(`<${key}@x>`, label, '', key);
    store.markSeen('k4', 'me@qq.com', 'subject k4');
    store.recordOutcome('k4', 'info', false, { messageId: '<four@x>', sender: 'PROMO@shop.example', folder: 'INBOX' });
    vote('k4', 'not_spam');
    vote('k2', 'spam');
    expect(store.feedbackRuleHints(2).neverImportant).toEqual([]);
    vote('k3', 'spam');
    expect(store.feedbackRuleHints(2).neverImportant).toEqual(['promo@shop.example']);
    // Taken out of spam again, in another spelling of the address: the votes before it no longer count.
    vote('k4', 'not_spam');
    expect(store.feedbackRuleHints(2).neverImportant).toEqual([]);
  });
});
