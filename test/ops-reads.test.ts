import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import './setup.js';
import { invoke, shown } from '../src/ops/gate.js';
import { owner } from '../src/agents/principal.js';
import { closeSettingsStore } from '../src/services/settings-store.js';
import { StateStore } from '../src/services/state.js';
import { HEARTBEAT_KEY, type PollStats } from '../src/services/watcher.js';
import { forgetLive, type WebBackend } from '../src/web-actions.js';
import { agentEnv, asAgent, asOwner, refusalOf } from './helpers.js';

/**
 * What is stored, read through the gate: the lists, the queue, the summary,
 * the digest that waits, one record, and a check of the mailboxes asked for
 * by hand. These are what the page reads now, and what an agent reads; the
 * owner is given each stored message with its provider and its link out.
 */

function seeded(): StateStore {
  const state = new StateStore(':memory:');
  const rows: Array<[string, string, string, string, boolean, boolean]> = [
    ['k1', '<one@x>', 'critical', 'Security', true, false],
    ['k2', '<two@x>', 'info', 'Marketing', false, true],
    ['k3', '<three@x>', 'warning', 'Finance', true, false],
  ];
  for (const [key, messageId, importance, category, pushed, inSpam] of rows) {
    state.markSeen(key, 'me@qq.com', `subject ${key}`);
    state.recordOutcome(key, importance, pushed, {
      messageId, category, inSpam, sender: 'billing@vendor.com', senderName: 'Vendor',
      summary: `summary of ${key}`, reason: 'because', snippet: 'body text', folder: 'INBOX',
    });
  }
  return state;
}

/** An agent that is granted nothing: it reads, and nothing more. */
const READER = { name: 'reader', grants: {} };

const stats: PollStats = {
  accountsOk: 2, accountsFailed: 0, fetched: 9, fresh: 2, pushed: 1, queued: 1, spamRescued: 0, held: 0, failures: [],
};

beforeEach(() => {
  forgetLive();
  // The overview says whether setup is finished and what the server is doing: read from a store of its own.
  process.env.STATE_DB_PATH = ':memory:';
});

afterEach(() => {
  closeSettingsStore();
});

describe('the lists of what was judged', () => {
  it('lists mail and applies every filter', async () => {
    const store = seeded();
    const list = (args: Record<string, unknown> = {}) => asOwner(store, 'list_mail', args);
    expect(await list()).toMatchObject({ count: 3, windowHours: 24 });
    expect(await list({ importance: 'critical' })).toMatchObject({ count: 1 });
    expect(await list({ category: 'Finance' })).toMatchObject({ count: 1 });
    expect(await list({ pushedOnly: true })).toMatchObject({ count: 2 });
    expect(await list({ spamOnly: true })).toMatchObject({ count: 1 });
    expect(await list({ account: 'me@qq.com' })).toMatchObject({ count: 3 });
    expect(await list({ account: 'someone@else.example' })).toMatchObject({ count: 0 });
    expect(await asOwner(store, 'search_mail', { query: 'vendor' })).toMatchObject({ query: 'vendor', count: 3 });
    expect(await asOwner(store, 'search_mail', { query: 'nothing' })).toMatchObject({ count: 0 });
    // The threads view honours the same switches, so turning one on there is not a no-op.
    expect(await asOwner(store, 'list_threads', { spamOnly: true })).toMatchObject({ count: 1 });
    expect(await asOwner(store, 'list_threads', { pushedOnly: true })).toMatchObject({ count: 2 });
    expect(await asOwner(store, 'list_threads', { query: 'vendor' })).toMatchObject({ count: 3 });
  });

  it('searches what a person reads of a message, for the words as typed', async () => {
    const store = seeded();
    store.markSeen('k4', 'me@qq.com', 'first_last report');
    store.recordOutcome('k4', 'info', false, { messageId: '<four@x>', threadKey: 'me@qq.com|<four@x>', sender: 'club@example.com', folder: 'INBOX' });
    const found = async (query: string): Promise<unknown> => (await asOwner(store, 'search_mail', { query }))['count'];
    // % and _ are characters, not wildcards: each matched every message.
    expect(await found('_')).toBe(1);
    expect(await found('%')).toBe(0);
    expect(await found('first_last')).toBe(1);
    expect(await found('firstxlast')).toBe(0);
    // The mailbox's own address is in every thread key, and a piece of a Message-ID is the sender's machine text.
    expect(await found('qq')).toBe(0);
    expect(await found('four')).toBe(0);
    // A Message-ID is found whole, with or without its angle brackets.
    expect(await found('<four@x>')).toBe(1);
    expect(await found('four@x')).toBe(1);
  });

  it('refuses a window or a page size out of its bounds, naming which, rather than answering another question', async () => {
    const store = seeded();
    const huge = await refusalOf(asOwner(store, 'list_mail', { limit: 99999, hours: -5 }));
    expect(huge.code).toBe('INVALID_ARGUMENT');
    expect(huge.message).toContain('limit');
    expect(huge.message).toContain('hours');
    // The widest it takes is answered.
    expect(await asOwner(store, 'list_mail', { limit: 200, hours: 24 * 90 })).toMatchObject({ count: 3 });
    // Read from a query string, a number is a number: the HTTP door takes hours=48 as it is written (test/api.test.ts).
    expect(await refusalOf(asOwner(store, 'list_mail', { hours: '48' }))).toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('pages through a list with the cursor it gave, and refuses one it did not give', async () => {
    const store = seeded();
    const first = await asOwner(store, 'list_mail', { limit: 2 });
    expect(first['count']).toBe(2);
    expect(first['nextCursor']).toEqual(expect.any(String));
    const second = await asOwner(store, 'list_mail', { limit: 2, cursor: first['nextCursor'] });
    expect(second['count']).toBe(1);
    expect(second).not.toHaveProperty('nextCursor');
    const keys = [...(first['mail'] as Array<{ dedupKey: string }>), ...(second['mail'] as Array<{ dedupKey: string }>)].map((row) => row.dedupKey);
    expect(keys.sort()).toEqual(['k1', 'k2', 'k3']);
    expect(await refusalOf(asOwner(store, 'list_mail', { cursor: 'not-a-cursor' }))).toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('gives the owner each row with its provider and its link out, and an agent the record as it is stored', async () => {
    process.env.MAIL_ACCOUNT_1 = 'gmail_pw|me@qq.com|pw';
    const store = seeded();
    const mine = (await asOwner(store, 'list_mail'))['mail'] as Array<Record<string, unknown>>;
    expect(mine[0]).toMatchObject({ provider: 'gmail_pw', link: { exact: true, url: expect.stringContaining('mail.google.com') } });
    // Wherever a row stands in an answer: in a thread, as its latest and among its messages.
    const threads = (await asOwner(store, 'list_threads'))['threads'] as Array<{ latest: Record<string, unknown>; messages: Array<Record<string, unknown>> }>;
    expect(threads[0]!.latest).toHaveProperty('link');
    expect(threads[0]!.messages[0]).toHaveProperty('provider', 'gmail_pw');
    // A link to a web mailbox is of use to a person at a browser.
    const theirs = (await asAgent(store, READER, 'list_mail'))['mail'] as Array<Record<string, unknown>>;
    expect(theirs[0]).toMatchObject({ dedupKey: expect.any(String), account: 'me@qq.com' });
    expect(theirs[0]).not.toHaveProperty('link');
    expect(theirs[0]).not.toHaveProperty('provider');
  });

  it('carries on each row who has it, who handed it over and who settled it', async () => {
    const store = seeded();
    const row = ((await asOwner(store, 'list_mail', { importance: 'critical' }))['mail'] as Array<Record<string, unknown>>)[0]!;
    expect(row).toMatchObject({
      dedupKey: 'k1', notifyAt: null, takenBy: null, takenUntil: null, handedAt: null, handedBy: null, handedReason: null,
      handledBy: null, handledNote: null,
    });
    store.setHandled('k1', true, false, { actor: 'agent:hermes', note: 'a receipt; nothing to do' });
    const after = ((await asOwner(store, 'list_mail', { importance: 'critical' }))['mail'] as Array<Record<string, unknown>>)[0]!;
    expect(after).toMatchObject({ handledAt: expect.any(String), handledBy: 'agent:hermes', handledNote: 'a receipt; nothing to do' });
  });

  it('keeps a verification code in the list, and lists the verification mail whose code was never stored', async () => {
    const store = seeded();
    store.markSeen('k4', 'me@qq.com', '验证码邮件');
    store.recordOutcome('k4', 'warning', true, {
      messageId: '<code@x>', category: 'Security', summary: '收到验证码邮件。',
      verificationCode: '227857', folder: 'INBOX', sender: 'no-reply@cursor.sh',
    });
    const answer = await asOwner(store, 'list_mail', { importance: 'warning' });
    const row = (answer['mail'] as Array<Record<string, unknown>>).find((m) => m['messageId'] === '<code@x>');
    expect(row).toMatchObject({ verificationCode: '227857' });
    // The owner is shown it; an agent only when it is granted codes (test/ops-gate.test.ts goes through who is).
    expect(shown(answer, owner())).toContain('227857');
    expect(shown(answer, agentEnv(store, 'reader', {}).principal)).not.toContain('227857');
    // The "only verification codes" switch sees only that row, in either view.
    expect(await asOwner(store, 'list_mail', { codesOnly: true })).toMatchObject({ count: 1 });
    expect(await asOwner(store, 'list_threads', { codesOnly: true })).toMatchObject({ count: 1 });
    // It also keeps verification mail whose code was never stored: filed before
    // codes were kept, or with a code that could not be extracted.
    store.markSeen('k5', 'me@qq.com', 'old code');
    store.recordOutcome('k5', 'warning', true, { messageId: '<old@x>', category: 'Security', summary: '收到验证码邮件。' });
    store.markSeen('k6', 'me@qq.com', 'unreadable code');
    store.recordOutcome('k6', 'warning', true, {
      messageId: '<unreadable@x>', category: 'Security', summary: '收到验证码邮件，但未能自动提取验证码。',
    });
    expect(await asOwner(store, 'list_mail', { codesOnly: true })).toMatchObject({ count: 3 });
  });
});

describe('the queue, and what is put off', () => {
  it('lists what is put off with the queue, soonest first, and shows it nowhere in the queue', async () => {
    const store = seeded();
    store.setSnoozed('k3', new Date(Date.now() + 2 * 3_600_000).toISOString());
    store.setSnoozed('k1', new Date(Date.now() + 3_600_000).toISOString());
    const queue = await asOwner(store, 'needs_you', { includeSnoozed: true });
    expect(queue['count']).toBe(0);
    expect(queue['mail']).toEqual([]);
    expect(queue['snoozedCount']).toBe(2);
    expect((queue['snoozed'] as Array<{ dedupKey: string }>).map((m) => m.dedupKey)).toEqual(['k1', 'k3']);
    expect((queue['snoozed'] as Array<Record<string, unknown>>)[0]).toHaveProperty('provider');
    // Asked for the queue alone, what is put off is left out of the answer.
    expect(await asOwner(store, 'needs_you')).not.toHaveProperty('snoozed');
    // The list itself still has them, each carrying when it comes back.
    const mail = (await asOwner(store, 'list_mail'))['mail'] as Array<{ dedupKey: string; snoozedUntil: string | null }>;
    expect(mail.find((m) => m.dedupKey === 'k1')?.snoozedUntil).toEqual(expect.any(String));
  });

  it('gives an agent the same queue the owner has, counted whole when it is cut at a limit', async () => {
    const store = seeded();
    const queue = await asAgent(store, READER, 'needs_you', { limit: 1 });
    expect(queue['count']).toBe(2);
    expect(queue['mail']).toHaveLength(1);
  });
});

describe('where the mailbox stands', () => {
  it('summarizes the window, and says when mail was last checked against the interval that is set', async () => {
    const store = seeded();
    expect(await asOwner(store, 'mail_summary')).toMatchObject({ windowHours: 24, total: 3, pushed: 2 });
    const overview = await asOwner(store, 'overview');
    expect(overview).toMatchObject({
      needsYou: 2, summary: { total: 3, pushed: 2 }, lastPollAt: null, pollIntervalSeconds: 300, outboxPending: 0,
      handed: 0, held: 0, taken: 0, proposals: 0, snoozed: 0, doneRecently: 0,
    });
    expect((overview['queue'] as Array<{ dedupKey: string }>).map((row) => row.dedupKey).sort()).toEqual(['k1', 'k3']);
    // Once a poll has completed, a caller can say how fresh the view is, and
    // judge staleness against the interval actually configured.
    store.setMeta(HEARTBEAT_KEY, '2026-11-02T08:00:00.000Z');
    process.env.POLL_INTERVAL_SECONDS = '900';
    expect(await asOwner(store, 'overview')).toMatchObject({ lastPollAt: '2026-11-02T08:00:00.000Z', pollIntervalSeconds: 900 });
    // The window is the caller's to choose, and the queue can be left out of the answer.
    expect(await asOwner(store, 'overview', { hours: 48, queue: 0 })).toMatchObject({ summary: { windowHours: 48 }, queue: [], needsYou: 2 });
  });

  it('names the vocabulary the filters take where a caller reads what an operation takes', async () => {
    const operations = (await asOwner(seeded(), 'list_operations'))['operations'] as Array<{ name: string; description: string }>;
    const listMail = operations.find((operation) => operation.name === 'list_mail')!;
    for (const category of ['Security', 'Finance', 'Marketing']) expect(listMail.description).toContain(category);
  });

  it('carries each mailbox\'s own state, since the heartbeat vouches for none of them', async () => {
    process.env.MAIL_ACCOUNT_1 = 'gmail|me@gmail.com|pw';
    process.env.MAIL_ACCOUNT_1_NAME = 'work';
    const store = seeded();
    store.setMeta('account_fail_count:me@gmail.com', '4');
    store.setMeta('account_last_error:me@gmail.com', 'Error: invalid_grant');
    store.setMeta('account_last_success:me@gmail.com', '2026-11-01T01:14:00.000Z');
    const failing = [expect.objectContaining({
      name: 'work', address: 'me@gmail.com', failing: true, consecutiveFailures: 4, fix: 'google',
      lastSuccessAt: '2026-11-01T01:14:00.000Z',
    })];
    const overview = await asOwner(store, 'overview');
    expect(overview['mailboxes']).toEqual(failing);
    expect(overview).toMatchObject({ outboxPending: 0 });
    expect(overview['accounts']).toEqual([expect.objectContaining({ address: 'me@gmail.com', name: 'work', provider: 'gmail' })]);
    // The same to an agent, and beside the accounts where those are listed.
    expect((await asAgent(store, READER, 'overview'))['mailboxes']).toEqual(failing);
    expect((await asAgent(store, READER, 'list_accounts'))['mailboxes']).toEqual(failing);
  });

  it('gives the owner who the agents are and the newest codes, and an agent neither', async () => {
    const store = seeded();
    store.markSeen('code', 'me@qq.com', 'Your code');
    store.recordOutcome('code', 'warning', true, { messageId: '<code@x>', summary: '收到验证码邮件。', verificationCode: '481516', sender: 'no-reply@bank.example' });
    const mine = await asOwner(store, 'overview');
    expect(mine).toMatchObject({ agents: [], anyAgent: false, firstLook: { holdSeconds: 120, held: false } });
    expect((mine['codes'] as Array<Record<string, unknown>>).map((row) => row['verificationCode'])).toEqual(['481516']);
    const theirs = await asAgent(store, READER, 'overview');
    expect(theirs).not.toHaveProperty('agents');
    expect(theirs).not.toHaveProperty('anyAgent');
    expect(theirs['codes']).toEqual([]);
    // One granted codes is given them.
    const trusted = await asAgent(store, { name: 'vault', grants: { codes: 'on' } }, 'overview');
    expect((trusted['codes'] as unknown[])).toHaveLength(1);
  });
});

describe('the digest that waits', () => {
  it('previews the digest queue', async () => {
    const store = seeded();
    store.queueDigest('k2', { subject: 'queued', importance: 'info', category: 'Marketing', threadCount: 1, date: '', summary: 'x', accountLabel: 'a', folder: 'INBOX', inSpam: false, from: 'f@x', fromName: 'F', deadline: '', actionRequired: false });
    const digest = await asOwner(store, 'list_digest');
    expect(digest).toMatchObject({ count: 1, pending: 1, enabled: true });
    // The send time is an instant, so a browser in another timezone shows it in its own clock.
    expect(new Date(String(digest['nextAt'])).getHours()).toBe(9);
    // Structured items travel with the rendered text, so a caller can lay the
    // queue out as a list rather than showing markdown source; each carries
    // its key so a line opens that message.
    expect(digest['items']).toEqual([expect.objectContaining({ subject: 'queued', category: 'Marketing', key: 'k2' })]);
    expect(digest['last']).toBeUndefined();
    // The text as the channel that sends it will show it, for a caller that asks.
    expect(digest).not.toHaveProperty('preview');
    expect(String((await asOwner(store, 'list_digest', { preview: true }))['preview'])).toContain('**Marketing (1)**\n- **F**: x');
    store.recordDigestLog(new Date().toISOString(), [{ dedupKey: 'k1', payload: { subject: 'sent', fromName: 'S' } }]);
    expect(await asOwner(store, 'list_digest')).toMatchObject({ last: { count: 1, items: [expect.objectContaining({ key: 'k1' })] } });
    process.env.DIGEST_ENABLED = 'false';
    expect(await asOwner(store, 'list_digest')).toMatchObject({ enabled: false, nextAt: null });
    expect(await asOwner(store, 'overview')).toMatchObject({ digest: { enabled: false, nextAt: null, pending: 1 } });
  });
});

describe('one stored record', () => {
  it('returns a stored record without touching the mailbox', async () => {
    const store = seeded();
    let reads = 0;
    const backend: Partial<WebBackend> = { read: async () => { reads += 1; return undefined; } };
    const one = await asOwner(store, 'get_mail', { messageId: '<one@x>' }, { backend });
    expect(one).toMatchObject({ found: true, dedupKey: 'k1', messageId: '<one@x>', importance: 'critical', snippet: 'body text' });
    expect(await asOwner(store, 'get_mail', { messageId: '<absent@x>' }, { backend })).toEqual({ found: false, messageId: '<absent@x>' });
    expect(reads).toBe(0);
  });

  it('links a message opened on its own like a row of the list', async () => {
    // A shared link opens a message outside the loaded window; it should still
    // offer the provider's client.
    process.env.MAIL_ACCOUNT_1 = 'gmail_pw|me@qq.com|pw';
    const one = await asOwner(seeded(), 'get_mail', { messageId: '<one@x>' });
    expect(one).toMatchObject({ provider: 'gmail_pw', link: { exact: true } });
  });

  it('names a live read of a mailbox that is no longer configured by a code a caller can word', async () => {
    // The one failure reachable without a mailbox: the record's account is no longer configured.
    process.env.MAIL_ACCOUNT_1 = 'qq|someone-else@qq.com|pw';
    const refused = await refusalOf(asOwner(seeded(), 'read_message', { messageId: '<one@x>' }));
    expect(refused).toMatchObject({ code: 'ACCOUNT_UNKNOWN', message: expect.stringContaining('unconfigured') });
    // The record itself needs no mailbox to be read.
    expect(await asOwner(seeded(), 'get_mail', { messageId: '<one@x>' })).toMatchObject({ found: true });
  });
});

describe('a check of the mailboxes asked for by hand', () => {
  it('is no operation where there is no poller to run', async () => {
    // Without a watcher a check could only fail, so it is not defined at all, and the overview says so.
    const store = seeded();
    expect(await refusalOf(asOwner(store, 'refresh'))).toMatchObject({
      code: 'INVALID_ARGUMENT', message: 'there is no operation named refresh',
    });
    expect((await asOwner(store, 'overview'))['can']).toMatchObject({ refresh: false });
    const operations = (await asOwner(store, 'list_operations'))['operations'] as Array<{ name: string }>;
    expect(operations.map((operation) => operation.name)).not.toContain('refresh');
  });

  it('asks the poller for new mail, answers with what it found, and is on record under the caller\'s name', async () => {
    const store = seeded();
    const onRefresh = async (): Promise<PollStats> => stats;
    expect((await asOwner(store, 'overview', {}, { onRefresh }))['can']).toMatchObject({ refresh: true });
    expect(await asOwner(store, 'refresh', {}, { onRefresh })).toMatchObject({ fresh: 2, fetched: 9, held: 0 });
    expect(store.listMcpAudit(10)).toContainEqual(expect.objectContaining({ action: 'refresh', client: 'owner', success: true }));
    // A check reads mail and changes nothing: any caller that reads may ask for one, and none is in the ledger.
    expect(await asAgent(store, { name: 'clicker-ok', grants: {} }, 'refresh', {}, { onRefresh })).toMatchObject({ fresh: 2 });
    expect(store.listMcpAudit(10)).toContainEqual(expect.objectContaining({ action: 'refresh', client: 'agent:clicker-ok', success: true }));
    expect(store.testSql.prepare('SELECT COUNT(*) AS n FROM ledger').get()).toEqual({ n: 0 });
  });

  it('does not let one caller hammer the mailboxes, and leaves another its own budget', async () => {
    const store = seeded();
    let polls = 0;
    const onRefresh = async (): Promise<PollStats> => { polls += 1; return stats; };
    const flood = { name: 'clicker-flood', grants: {} };
    for (let n = 0; n < 6; n += 1) expect(await asAgent(store, flood, 'refresh', {}, { onRefresh })).toMatchObject({ fresh: 2 });
    const refused = await refusalOf(asAgent(store, flood, 'refresh', {}, { onRefresh }));
    expect(refused).toMatchObject({ code: 'ACTION_REFUSED', message: expect.stringContaining('refresh_rate_limited') });
    expect(refused.hint).toContain('Wait a minute');
    expect(polls).toBe(6);
    // Somebody else is not shut out by it.
    expect(await asAgent(store, { name: 'clicker-other', grants: {} }, 'refresh', {}, { onRefresh })).toMatchObject({ fresh: 2 });
  });

  it('reports a failed poll without pretending it fetched anything', async () => {
    const store = seeded();
    const failing = async (): Promise<never> => { throw new Error('imap down'); };
    const refused = await refusalOf(invoke(agentEnv(store, 'clicker-fail', {}, { onRefresh: failing }), 'refresh', {}));
    expect(refused).toMatchObject({ code: 'MAILBOX_UNAVAILABLE', message: expect.stringContaining('refresh_failed') });
    // What went wrong in a mailbox is the server's to log, not a caller's to read.
    expect(JSON.stringify(refused)).not.toContain('imap down');
    expect(store.listMcpAudit(10)).toContainEqual(expect.objectContaining({ action: 'refresh', client: 'agent:clicker-fail', success: false }));
  });
});
