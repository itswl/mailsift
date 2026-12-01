import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './setup.js';
import { activity } from '../src/agents/ledger.js';
import { agentPrincipal, owner, type Principal } from '../src/agents/principal.js';
import { listProposals } from '../src/agents/proposals.js';
import { routeApi } from '../src/api.js';
import * as imap from '../src/imap/client.js';
import { liveHandle } from '../src/imap/mailbox.js';
import { SENSITIVE_WORDS } from '../src/imap/message.js';
import { MCP_MAX_REQUEST_BODY_BYTES } from '../src/ops/catalogue.js';
import { closeSettingsStore } from '../src/services/settings-store.js';
import { StateStore } from '../src/services/state.js';
import type { PollStats } from '../src/services/watcher.js';
import { forgetLive, type WebBackend } from '../src/web-actions.js';
import type { WebResponse } from '../src/web-http.js';
import { liveHub } from '../src/web-live.js';
import { jsonOf, localUrl, makeRequest } from './helpers.js';

/**
 * An attachment is read from the mailbox itself, not through the page's
 * backend; here that read is stood in for, so what a caller is handed of a
 * file can be checked without a mail server.
 */
vi.mock('../src/imap/client.js', async (original) => {
  const real = await original<typeof import('../src/imap/client.js')>();
  return { ...real, fetchAttachmentByMessageId: vi.fn() };
});

/**
 * The HTTP door: the catalogue of operations under /v1, for a caller the
 * site has already named. POST with a JSON object runs one operation; one
 * that only reads may be asked with GET. An answer is { ok: true, result }
 * or { ok: false, error } under the status that goes with the error's code.
 */

let store: StateStore;
let acted: Array<{ messageId: string; action: string }>;

const OWNER = owner('page');
const ASSISTANT = agentPrincipal('hermes', { triage: 'on', organize: 'on', escalate: 'on', delete: 'ask', send: 'ask', rules: 'ask' }, 'http');
const READER = agentPrincipal('reader', {}, 'http');

/** The mailbox, stood in for: nothing here reaches a mail server. */
function mailbox(): Partial<WebBackend> {
  return {
    act: async (account, messageId, action) => {
      acted.push({ messageId, action });
      return { action, account: account.username, messageId, sourceFolder: 'INBOX', ...(action === 'archive' ? { destinationFolder: 'Archive', destinationIsSpam: false } : {}) };
    },
    openStore: () => Object.create(store, { close: { value: () => undefined } }) as StateStore,
    // Read as the reader reads it, for whether a file may go to an agent not granted codes: a plain message.
    read: async (_account, messageId) => (messageId === '<quoted-key@x>' ? {
      folder: 'INBOX', flags: { seen: false, flagged: false, answered: false }, uid: 22, uidValidity: '9',
      readable: {
        html: null, htmlOmitted: false, text: 'Here it is again.', truncated: false,
        quoted: '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZWQyNTUxOQAAACDx\n-----END OPENSSH PRIVATE KEY-----',
        from: { name: 'Ops', address: 'ops@vendor.com' }, to: [], cc: [], replyTo: [], subject: 'Re: the server',
        date: null, messageId, inReplyTo: null, references: [], auth: { result: 'none' }, unsubscribe: null, inlineImages: 0,
      },
    } : {
      folder: 'INBOX', flags: { seen: false, flagged: false, answered: false }, uid: 17, uidValidity: '9',
      readable: {
        html: null, htmlOmitted: false, text: 'The report is attached.', quoted: '', truncated: false,
        from: { name: 'Vendor', address: 'billing@vendor.com' }, to: [], cc: [], replyTo: [], subject: 'Q3 report',
        date: null, messageId, inReplyTo: null, references: [], auth: { result: 'none' }, unsubscribe: null, inlineImages: 0,
      },
    }) as never,
  };
}

interface Asked {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  origin?: string;
  onRefresh?: () => Promise<PollStats>;
}

async function api(principal: Principal, path: string, asked: Asked = {}): Promise<{ answer: WebResponse; json: Record<string, unknown> }> {
  const req = makeRequest({
    method: asked.method ?? (asked.body !== undefined ? 'POST' : 'GET'), url: path,
    headers: { host: '127.0.0.1:8410', ...(asked.headers ?? {}) },
    ...(asked.body !== undefined ? { body: asked.body } : {}),
  });
  const answer = await routeApi(req, localUrl(path), principal, store, {
    backend: mailbox(), origin: asked.origin ?? 'a-fingerprint', ...(asked.onRefresh ? { onRefresh: asked.onRefresh } : {}),
  });
  if (!answer) throw new Error(`${path} is not an address of this door`);
  return { answer, json: jsonOf(answer) };
}

const resultOf = (json: Record<string, unknown>): Record<string, unknown> => json['result'] as Record<string, unknown>;
const errorOf = (json: Record<string, unknown>): Record<string, unknown> => json['error'] as Record<string, unknown>;

function seeded(): StateStore {
  const state = new StateStore(':memory:');
  const rows: Array<[string, string, string, boolean]> = [
    ['k1', '<one@x>', 'critical', true],
    ['k2', '<two@x>', 'warning', true],
    ['k3', '<three@x>', 'info', false],
  ];
  for (const [key, messageId, importance, pushed] of rows) {
    state.markSeen(key, 'me@qq.com', `subject ${key}`);
    state.recordOutcome(key, importance, pushed, {
      messageId, sender: 'billing@vendor.com', category: 'Finance', summary: `summary ${key}`, snippet: 'body', folder: 'INBOX',
    });
  }
  return state;
}

beforeEach(() => {
  store = seeded();
  acted = [];
  forgetLive();
  process.env.MAIL_ACCOUNT_1 = 'gmail_pw|me@qq.com|pw';
  // The live line watches the database through a handle of its own; here that is an empty one.
  process.env.STATE_DB_PATH = ':memory:';
});

afterEach(() => {
  vi.mocked(imap.fetchAttachmentByMessageId).mockReset();
  store.close();
  closeSettingsStore();
});

describe('one operation, asked for over HTTP', () => {
  it('runs it by POST with a JSON object, and answers with its result under ok', async () => {
    const { answer, json } = await api(ASSISTANT, '/v1/mark_handled', { body: { messageId: 'k1', reason: 'a receipt; nothing to do' } });
    expect(answer.status).toBe(200);
    expect(answer.contentType).toBe('application/json; charset=utf-8');
    expect(json).toMatchObject({ ok: true, result: { messageId: 'k1', handled: true, needsYou: 1 } });
    // It is the same operation the MCP tool of that name runs, through the same gate: done, and written down
    // under the caller's name with its reason, by the door it came through.
    expect(store.getMail('k1')).toMatchObject({ handledAt: expect.any(String), handledBy: 'agent:hermes', handledNote: 'a receipt; nothing to do' });
    expect(activity(store, { key: 'k1' })[0]).toMatchObject({
      actor: 'agent:hermes', op: 'mark_handled', outcome: 'done', reason: 'a receipt; nothing to do', via: 'http',
    });
    expect(store.listMcpAudit(5)[0]).toMatchObject({ action: 'mark_handled', client: 'agent:hermes', success: true });
    // An operation that takes nothing is asked with no body at all, or an empty one.
    expect((await api(ASSISTANT, '/v1/whoami', { method: 'POST' })).json).toMatchObject({ ok: true, result: { you: 'agent:hermes' } });
    expect((await api(ASSISTANT, '/v1/whoami', { method: 'POST', body: '  ' })).json).toMatchObject({ ok: true });
  });

  it('takes an operation that only reads by GET too, its arguments read from the query as what they are', async () => {
    const listed = await api(READER, '/v1/list_mail?hours=48&importance=critical&limit=5&pushedOnly=true');
    expect(listed.answer.status).toBe(200);
    expect(resultOf(listed.json)).toMatchObject({ count: 1, windowHours: 48 });
    // A value that is text stays text, a Message-ID with its angle brackets included.
    const one = await api(READER, `/v1/get_mail?messageId=${encodeURIComponent('<one@x>')}`);
    expect(resultOf(one.json)).toMatchObject({ found: true, dedupKey: 'k1' });
    const found = await api(READER, '/v1/search_mail?query=vendor');
    expect(resultOf(found.json)).toMatchObject({ query: 'vendor', count: 3 });
    // A list, or an object, is written as JSON.
    const some = await api(OWNER, `/v1/list_operations?detail=true`);
    expect(resultOf(some.json)['count']).toBeGreaterThan(40);
    // HEAD is asked as GET is.
    expect((await api(READER, '/v1/needs_you', { method: 'HEAD' })).answer.status).toBe(200);
    // What it reads as is still held to what the operation takes.
    const refused = await api(READER, '/v1/list_mail?hours=soon');
    expect(refused.answer.status).toBe(400);
    expect(errorOf(refused.json)).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('hours') });
  });

  it('refuses by GET whatever changes something, and changes nothing', async () => {
    for (const path of [
      '/v1/mark_handled?messageId=k1', '/v1/manage_mail?messageId=k1&action=trash', '/v1/snooze?messageId=k1&until=now',
      '/v1/send_mail?account=me%40qq.com&to=%5B%22a%40b.co%22%5D&subject=s&text=t', '/v1/update_settings?values=%7B%7D',
      '/v1/make_agent?name=another', '/v1/withdraw_proposal?id=1',
    ]) {
      for (const principal of [OWNER, ASSISTANT]) {
        const { answer, json } = await api(principal, path);
        expect(answer.status, path).toBe(400);
        expect(errorOf(json), path).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('call it with POST and a JSON body') });
      }
    }
    expect(store.getMail('k1')).toMatchObject({ handledAt: null, snoozedUntil: null, folder: 'INBOX' });
    expect(acted).toEqual([]);
    expect(activity(store)).toEqual([]);
    expect(listProposals(store, { status: 'all' })).toEqual([]);
    // Neither GET nor POST: said with the two it takes.
    const put = await api(OWNER, '/v1/mark_handled', { method: 'PUT', body: { messageId: 'k1' } });
    expect(put.answer.status).toBe(405);
    expect(put.answer.headers?.['allow']).toBe('GET, POST');
    expect((await api(OWNER, '/v1/list_mail', { method: 'DELETE' })).answer.status).toBe(405);
  });

  it('refuses a body that is not one JSON object', async () => {
    for (const body of ['not json', '[1, 2]', '"k1"', '42', 'null', '{"messageId": "k1"']) {
      const { answer, json } = await api(ASSISTANT, '/v1/mark_handled', { method: 'POST', body });
      expect(answer.status, body).toBe(400);
      expect(errorOf(json), body).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'the body must be one JSON object' });
    }
    expect(store.getMail('k1')?.handledAt).toBeNull();
  });

  it('refuses a POST another site started from the owner’s page, whatever cookie came with it', async () => {
    // A browser's session is carried by a cookie, which another site's page could try to spend.
    const crossSite = await api(OWNER, '/v1/mark_handled', { body: { messageId: 'k1' }, headers: { 'sec-fetch-site': 'cross-site' } });
    expect(crossSite.answer.status).toBe(409);
    expect(errorOf(crossSite.json)).toMatchObject({ code: 'ACTION_REFUSED', message: 'a request from another site is refused' });
    const foreignOrigin = await api(OWNER, '/v1/mark_handled', { body: { messageId: 'k1' }, headers: { origin: 'https://evil.example', host: 'mail.example' } });
    expect(foreignOrigin.answer.status).toBe(409);
    expect(store.getMail('k1')?.handledAt).toBeNull();
    const sameOrigin = await api(OWNER, '/v1/mark_handled', { body: { messageId: 'k1' }, headers: { 'sec-fetch-site': 'same-origin' } });
    expect(sameOrigin.answer.status).toBe(200);
    expect(store.getMail('k1')?.handledAt).toBeTruthy();
    // An agent's token is in a header no other site can set, and is not held to this.
    const agent = await api(ASSISTANT, '/v1/mark_handled', { body: { messageId: 'k2' }, headers: { 'sec-fetch-site': 'cross-site' } });
    expect(agent.answer.status).toBe(200);
  });

  it('says the limit when a request is larger than it reads, and reads more of the owner’s page than of an agent', async () => {
    const padded = (bytes: number): string => JSON.stringify({ note: 'x'.repeat(bytes) });
    const over = await api(ASSISTANT, '/v1/whoami', { method: 'POST', body: padded(MCP_MAX_REQUEST_BODY_BYTES) });
    expect(over.answer.status).toBe(413);
    expect(errorOf(over.json)).toMatchObject({ code: 'ATTACHMENT_UNSUPPORTED', message: expect.stringContaining(String(MCP_MAX_REQUEST_BODY_BYTES)) });
    // Just inside it, the call is read to its end and answered.
    expect((await api(ASSISTANT, '/v1/whoami', { method: 'POST', body: padded(MCP_MAX_REQUEST_BODY_BYTES - 4096) })).answer.status).toBe(200);
    // The owner's page sends letters with their files: the same size is read from it.
    expect((await api(OWNER, '/v1/whoami', { method: 'POST', body: padded(MCP_MAX_REQUEST_BODY_BYTES) })).answer.status).toBe(200);
  });

  it('answers an address that is no operation as that, and is not asked about one outside /v1', async () => {
    for (const path of ['/v1/Nope', '/v1/x', '/v1/list-mail', '/v1/list_mail/extra', '/v1/', '/v1/list_mail.json']) {
      const { answer, json } = await api(OWNER, path);
      expect(answer.status, path).toBe(400);
      expect(errorOf(json), path).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'there is no such address under /v1' });
    }
    const unknown = await api(OWNER, '/v1/no_such_operation', { body: {} });
    expect(unknown.answer.status).toBe(400);
    expect(errorOf(unknown.json)).toMatchObject({
      code: 'INVALID_ARGUMENT', message: 'there is no operation named no_such_operation', hint: expect.stringContaining('list_operations'),
    });
    for (const path of ['/', '/v1', '/mcp', '/api/mail', '/auth']) {
      expect(await routeApi(makeRequest({ url: path }), localUrl(path), OWNER, store), path).toBeUndefined();
    }
  });

  it('lists the operations by GET, for a caller that wants to know what there is before it asks for anything', async () => {
    const mine = resultOf((await api(OWNER, '/v1/operations')).json);
    const theirs = resultOf((await api(READER, '/v1/operations')).json);
    const names = (listed: Record<string, unknown>): string[] => (listed['operations'] as Array<{ name: string }>).map((operation) => operation.name);
    // The owner is shown the leash and what belongs to the browser; an agent is not.
    expect(names(mine)).toEqual(expect.arrayContaining(['list_mail', 'mark_handled', 'make_agent', 'decide_proposal', 'subscribe_push']));
    expect(names(theirs)).toEqual(expect.arrayContaining(['list_mail', 'mark_handled', 'send_mail', 'update_settings']));
    for (const name of ['make_agent', 'decide_proposal', 'subscribe_push', 'list_agents']) expect(names(theirs), name).not.toContain(name);
    // Each with whether this caller may run it, and on which rung.
    const of = (listed: Record<string, unknown>, name: string) => (listed['operations'] as Array<Record<string, unknown>>).find((operation) => operation['name'] === name);
    expect(of(theirs, 'list_mail')).toMatchObject({ effect: 'read', you: 'free' });
    expect(of(theirs, 'mark_handled')).toMatchObject({ effect: 'write', grant: 'triage', you: 'off' });
    const assistant = resultOf((await api(ASSISTANT, '/v1/operations')).json);
    expect(of(assistant, 'mark_handled')).toMatchObject({ you: 'on' });
    expect(of(assistant, 'send_mail')).toMatchObject({ grant: 'send', you: 'ask' });
    // An operation that needs one of two grants is as open as the more open of them.
    expect(of(assistant, 'manage_mail')).toMatchObject({ grant: ['organize', 'delete'], you: 'on' });
    expect(of(mine, 'make_agent')).toMatchObject({ you: 'free', ownerOnly: true });
    expect(of(mine, 'send_mail')).toMatchObject({ you: 'on' });
  });
});

describe('what a refusal looks like over HTTP', () => {
  it('is the typed body under the status that goes with its code, so a caller that reads no body still knows', async () => {
    const cases: Array<[Principal, string, unknown, number, string]> = [
      [READER, '/v1/mark_handled', { messageId: 'k1' }, 403, 'NOT_GRANTED'],
      [ASSISTANT, '/v1/make_agent', { name: 'another' }, 403, 'OWNER_ONLY'],
      [ASSISTANT, '/v1/mark_handled', { messageId: 'absent' }, 404, 'NOT_FOUND'],
      [ASSISTANT, '/v1/mark_handled', {}, 400, 'INVALID_ARGUMENT'],
      [ASSISTANT, '/v1/list_folders', { account: 'nobody@x.org' }, 404, 'ACCOUNT_UNKNOWN'],
      [ASSISTANT, '/v1/release_mail', { messageId: 'k1' }, 409, 'ACTION_REFUSED'],
    ];
    for (const [principal, path, body, status, code] of cases) {
      const { answer, json } = await api(principal, path, { body });
      expect(answer.status, path).toBe(status);
      expect(json, path).toMatchObject({ ok: false, error: { code, message: expect.any(String) } });
      expect(answer.cacheControl, path).toBe('no-store');
    }
    // What says what to do next travels with it.
    const refused = await api(READER, '/v1/mark_handled', { body: { messageId: 'k1' } });
    expect(errorOf(refused.json)).toMatchObject({ message: 'mark_handled needs the grant "triage", which you are not given', hint: expect.stringContaining('whoami') });
  });

  it('keeps what a grant on ask asked for as a proposal, answered as done nothing, not as a failure', async () => {
    const asked = await api(ASSISTANT, '/v1/manage_mail', { body: { messageId: 'k1', action: 'trash', reason: 'looks like spam' } });
    expect(asked.answer.status).toBe(200);
    expect(resultOf(asked.json)).toMatchObject({ applied: false, mode: 'ask', proposal: { op: 'manage_mail', status: 'pending', messageId: 'k1' } });
    expect(acted).toEqual([]);
    expect(store.getMail('k1')).toMatchObject({ folder: 'INBOX', handledAt: null });
  });
});

describe('what an answer carries', () => {
  it('keeps mail out of every cache', async () => {
    for (const path of ['/v1/list_mail', '/v1/overview', '/v1/needs_you', '/v1/list_digest', '/v1/get_mail?messageId=k1', '/v1/nothing_here']) {
      expect((await api(OWNER, path)).answer.cacheControl, path).toBe('no-store');
    }
  });

  it('gives the owner each stored message with its provider and its link out, and an agent the record', async () => {
    const mine = (resultOf((await api(OWNER, '/v1/list_mail')).json)['mail'] as Array<Record<string, unknown>>)[0]!;
    expect(mine).toMatchObject({ provider: 'gmail_pw', link: { exact: true } });
    const theirs = (resultOf((await api(READER, '/v1/list_mail')).json)['mail'] as Array<Record<string, unknown>>)[0]!;
    expect(theirs).not.toHaveProperty('link');
  });

  it('shows a verification code to the owner and to an agent granted codes, and to no other agent', async () => {
    store.markSeen('code', 'me@qq.com', 'Your code');
    store.recordOutcome('code', 'warning', true, {
      messageId: '<code@x>', category: 'Security', summary: '收到验证码邮件。', verificationCode: '227857', folder: 'INBOX', sender: 'no-reply@cursor.sh',
    });
    const body = async (principal: Principal, path: string): Promise<string> => String((await api(principal, path)).answer.body);
    for (const path of ['/v1/list_mail?codesOnly=true', '/v1/get_mail?messageId=code', '/v1/search_mail?query=cursor', '/v1/get_conversation?messageId=code']) {
      expect(await body(OWNER, path), path).toContain('227857');
      expect(await body(agentPrincipal('vault', { codes: 'on' }, 'http'), path), path).toContain('227857');
      // An agent that has the whole mailbox and not the codes is still not handed one: a model's answers can go anywhere.
      for (const principal of [READER, ASSISTANT, agentPrincipal('operator', { triage: 'on', organize: 'on', delete: 'on', send: 'on', escalate: 'on', rules: 'on', settings: 'on' }, 'http')]) {
        const said = await body(principal, path);
        expect(said, `${principal.name} ${path}`).not.toContain('227857');
        // The record still says that a code arrived.
        expect(said, `${principal.name} ${path}`).toContain('<code@x>');
      }
    }
  });

  it('offers a check of the mailboxes only where there is a poller to run', async () => {
    expect((await api(READER, '/v1/refresh', { body: {} })).answer.status).toBe(400);
    const stats: PollStats = { accountsOk: 1, accountsFailed: 0, fetched: 3, fresh: 1, pushed: 0, queued: 1, spamRescued: 0, held: 0, failures: [] };
    const checked = await api(READER, '/v1/refresh', { body: {}, onRefresh: async () => stats });
    expect(checked.json).toMatchObject({ ok: true, result: { accountsOk: 1, fetched: 3 } });
    // It only reads: asked by GET too.
    expect((await api(READER, '/v1/refresh', { onRefresh: async () => stats })).answer.status).toBe(200);
  });
});

describe('the live line', () => {
  it('answers with a stream that greets its listener', async () => {
    const { answer } = await api(READER, '/v1/events');
    expect(answer.status).toBe(200);
    expect(answer.contentType).toContain('text/event-stream');
    expect(answer.cacheControl).toContain('no-store');
    expect(answer.headers?.['x-accel-buffering']).toBe('no');
    const written: string[] = [];
    let close: () => void = () => undefined;
    answer.stream?.({ write: (chunk) => { written.push(chunk); }, onClose: (listener) => { close = listener; }, close: () => undefined });
    expect(written.join('')).toContain('event: hello');
    // It says that something changed, never what: nothing of the mail is on it.
    expect(written.join('')).not.toContain('subject');
    close();
    expect(liveHub.size).toBe(0);
    // It is read, not written to.
    const posted = await api(READER, '/v1/events', { body: {} });
    expect(posted.answer.status).toBe(400);
    expect(posted.answer.stream).toBeUndefined();
  });

  it('refuses outright when there is no room, rather than holding a silent request open', async () => {
    const closers: Array<() => void> = [];
    const open = async (principal: Principal, origin: string): Promise<WebResponse> => {
      const { answer } = await api(principal, '/v1/events', { origin });
      answer.stream?.({ write: () => undefined, onClose: (listener) => { closers.push(listener); }, close: () => undefined });
      return answer;
    };
    try {
      // One caller at one address may hold a dozen; the thirteenth is told no, with a status a page can act on.
      for (let n = 0; n < 12; n += 1) expect((await open(OWNER, 'one-browser')).status).toBe(200);
      const over = await api(OWNER, '/v1/events', { origin: 'one-browser' });
      expect(over.answer.status).toBe(503);
      expect(over.answer.stream).toBeUndefined();
      expect(over.answer.headers?.['retry-after']).toBe('120');
      expect(over.json).toMatchObject({ ok: false, error: { code: 'ACTION_REFUSED' } });
      // Somebody else is not shut out by it: the owner at another address, or an agent at the same one.
      expect((await open(OWNER, 'another-browser')).status).toBe(200);
      expect((await open(ASSISTANT, 'one-browser')).status).toBe(200);
    } finally {
      for (const close of closers) close();
    }
    expect(liveHub.size).toBe(0);
  });
});

describe('the bytes of one attachment', () => {
  const pdf = { partId: '2', filename: 'Q3 report.pdf', contentType: 'application/pdf', inline: false };

  it('keeps the files of a message carrying a code, a sign-in link or a credential from an agent not granted codes', async () => {
    // Filed as such mail is: under words that say only what it is, with its code kept apart.
    store.markSeen('code-1', 'me@qq.com', SENSITIVE_WORDS.secret.subject);
    store.recordOutcome('code-1', 'warning', true, { messageId: '<key@x>', sender: 'ops@vendor.com', folder: 'INBOX' });
    store.rememberUid('code-1', 'INBOX', 21, '9');
    vi.mocked(imap.fetchAttachmentByMessageId).mockResolvedValue({ metadata: { ...pdf, filename: 'id_ed25519' }, content: Buffer.from('-----BEGIN KEY-----') });
    const refused = await api(READER, '/v1/attachment?id=code-1&part=2');
    expect(refused.answer.status).toBe(403);
    expect(refused.json).toMatchObject({ ok: false, error: { code: 'NOT_GRANTED' } });
    expect(vi.mocked(imap.fetchAttachmentByMessageId)).not.toHaveBeenCalled();
    // The owner, and an agent granted codes, have it.
    expect((await api(OWNER, '/v1/attachment?id=code-1&part=2')).answer.status).toBe(200);
    expect((await api(agentPrincipal('keyholder', { codes: 'on' }, 'http'), '/v1/attachment?id=code-1&part=2')).answer.status).toBe(200);
    // Filed as plain mail, but quoting a key when it is read: the text as the reader has it decides too.
    store.markSeen('quote-1', 'me@qq.com', 'Re: the server');
    store.recordOutcome('quote-1', 'info', false, { messageId: '<quoted-key@x>', sender: 'ops@vendor.com', folder: 'INBOX' });
    store.rememberUid('quote-1', 'INBOX', 22, '9');
    const quoted = await api(READER, '/v1/attachment?id=quote-1&part=2');
    expect(quoted.json).toMatchObject({ ok: false, error: { code: 'NOT_GRANTED' } });
    // A plain message whose file is itself the secret: a key by its name, or a message forwarded as a file that carries a code.
    vi.mocked(imap.fetchAttachmentByMessageId).mockResolvedValue({ metadata: { ...pdf, filename: 'id_ed25519', contentType: 'application/octet-stream' }, content: Buffer.from('opaque') });
    expect((await api(READER, '/v1/attachment?id=k1&part=2')).json).toMatchObject({ ok: false, error: { code: 'NOT_GRANTED' } });
    const eml = 'From: bank@bank.example\r\nTo: me@qq.com\r\nSubject: Sign in\r\nMessage-ID: <inner@bank.example>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nYour verification code is 482913.\r\n';
    vi.mocked(imap.fetchAttachmentByMessageId).mockResolvedValue({ metadata: { ...pdf, filename: 'fwd.eml', contentType: 'message/rfc822' }, content: Buffer.from(eml) });
    expect((await api(READER, '/v1/attachment?id=k1&part=2')).json).toMatchObject({ ok: false, error: { code: 'NOT_GRANTED' } });
    expect((await api(OWNER, '/v1/attachment?id=k1&part=2')).answer.status).toBe(200);
    // A message by its name, whatever type it was sent as; text in UTF-16; and what is no secret, which goes.
    const kinds: Array<[string, string, Buffer, number]> = [
      ['fwd.eml', 'application/octet-stream', Buffer.from(eml), 403],
      ['code.txt', 'text/plain; charset=utf-16le', Buffer.from('Your verification code is 482913.', 'utf16le'), 403],
      ['signature.asc', 'application/pgp-signature', Buffer.from('-----BEGIN PGP SIGNATURE-----\niQEzBAEBCAAdFiEE\n-----END PGP SIGNATURE-----'), 200],
      ['talk.key', 'application/x-iwork-keynote-sffkey', Buffer.from('PK\u0003\u0004 slides'), 200],
    ];
    for (const [filename, contentType, content, status] of kinds) {
      vi.mocked(imap.fetchAttachmentByMessageId).mockResolvedValue({ metadata: { ...pdf, filename, contentType }, content });
      expect((await api(READER, '/v1/attachment?id=k1&part=2')).answer.status, filename).toBe(status);
    }
  });

  it('needs the message and the part, and is read with GET', async () => {
    for (const path of ['/v1/attachment', '/v1/attachment?id=k1', '/v1/attachment?part=2', '/v1/attachment?id=%20&part=2']) {
      const { answer, json } = await api(OWNER, path);
      expect(answer.status, path).toBe(400);
      expect(errorOf(json), path).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'id and part are required' });
    }
    const posted = await api(OWNER, '/v1/attachment?id=k1&part=2', { body: {} });
    expect(posted.answer.status).toBe(400);
    expect(errorOf(posted.json)).toMatchObject({ message: 'an attachment is read with GET' });
    const unknown = await api(OWNER, '/v1/attachment?id=absent&part=2');
    expect(unknown.answer.status).toBe(404);
    expect(errorOf(unknown.json)).toMatchObject({ code: 'NOT_FOUND' });
    expect(imap.fetchAttachmentByMessageId).not.toHaveBeenCalled();
    // Each attempt is on record as one that came to nothing, with which message and part it was for.
    const rows = store.listMcpAudit(10).filter((row) => row.action === 'attachment');
    expect(rows).toHaveLength(5);
    expect(rows.every((row) => !row.success && row.client === 'owner')).toBe(true);
    expect(rows[0]).toMatchObject({ target: 'absent#2' });
  });

  it('is always a download, under a clean name and type, read where the message is', async () => {
    store.rememberUid('k1', 'INBOX', 17, '9');
    vi.mocked(imap.fetchAttachmentByMessageId).mockResolvedValue({ metadata: pdf, content: Buffer.from('%PDF-bytes') });
    const { answer } = await api(READER, '/v1/attachment?id=k1&part=2');
    expect(answer.status).toBe(200);
    expect(Buffer.isBuffer(answer.body) && answer.body.toString()).toBe('%PDF-bytes');
    expect(answer.contentType).toBe('application/pdf');
    expect(answer.cacheControl).toBe('no-store');
    // Never something a browser shows in place: the file is a stranger's, and its name and type are what they said.
    expect(answer.headers?.['content-disposition']).toBe(`attachment; filename="Q3 report.pdf"; filename*=UTF-8''Q3%20report.pdf`);
    expect(answer.headers?.['x-content-type-options']).toBe('nosniff');
    // Looked for at the record's remembered place, from its own sender.
    expect(vi.mocked(imap.fetchAttachmentByMessageId).mock.calls[0]!.slice(1)).toEqual([
      '<one@x>', '2', { folder: 'INBOX', uid: 17, uidValidity: '9', sender: 'billing@vendor.com' },
    ]);
    expect(store.listMcpAudit(1)[0]).toMatchObject({ action: 'attachment', client: 'agent:reader', success: true, target: 'k1#2' });

    // A name and a type as a sender may write them.
    vi.mocked(imap.fetchAttachmentByMessageId).mockResolvedValue({
      metadata: { partId: '3', filename: 'évil"\r\nX-Injected: 1/../报告.html', contentType: 'text/html; charset=utf-8', inline: true },
      content: Buffer.from('<script>alert(1)</script>'),
    });
    const odd = await api(OWNER, '/v1/attachment?id=k1&part=3');
    expect(odd.answer.contentType).toBe('application/octet-stream');
    const disposition = odd.answer.headers?.['content-disposition'] ?? '';
    expect(disposition.startsWith('attachment; filename="')).toBe(true);
    expect(disposition).not.toMatch(/[\r\n]/);
    expect(disposition).not.toContain('/');
    expect(disposition).toContain(`filename*=UTF-8''`);
    // By a live handle, it is read exactly where the folder listed the message.
    const handle = liveHandle({ account: 'me@qq.com', folder: 'Archive', uidValidity: '5', uid: 9, messageId: '<old@x>' });
    await api(OWNER, `/v1/attachment?id=${encodeURIComponent(handle)}&part=2`);
    expect(vi.mocked(imap.fetchAttachmentByMessageId).mock.calls.at(-1)!.slice(1)).toEqual([
      '<old@x>', '2', { folder: 'Archive', uid: 9, uidValidity: '5', exact: true },
    ]);
  });

  it('says a file that cannot be had for what it is, and nothing of why the mailbox failed', async () => {
    const asking = async (): Promise<{ status: number; error: Record<string, unknown> }> => {
      const { answer, json } = await api(OWNER, '/v1/attachment?id=k1&part=2');
      return { status: answer.status, error: errorOf(json) };
    };
    vi.mocked(imap.fetchAttachmentByMessageId).mockResolvedValueOnce(undefined);
    expect(await asking()).toMatchObject({ status: 404, error: { code: 'NOT_FOUND', message: 'the message is no longer where it was filed' } });
    vi.mocked(imap.fetchAttachmentByMessageId).mockRejectedValueOnce(new imap.AttachmentNotFoundError('2'));
    expect(await asking()).toMatchObject({ status: 404, error: { code: 'NOT_FOUND', message: 'the message has no attachment with that part id' } });
    vi.mocked(imap.fetchAttachmentByMessageId).mockRejectedValueOnce(new imap.AttachmentTooLargeError(4096));
    expect(await asking()).toMatchObject({ status: 413, error: { code: 'ATTACHMENT_UNSUPPORTED', message: expect.stringContaining('4096 bytes') } });
    vi.mocked(imap.fetchAttachmentByMessageId).mockRejectedValueOnce(new Error('connect ECONNREFUSED 10.0.0.7:993'));
    const down = await asking();
    expect(down).toMatchObject({ status: 503, error: { code: 'MAILBOX_UNAVAILABLE' } });
    expect(JSON.stringify(down)).not.toMatch(/ECONNREFUSED|10\.0\.0\.7/);
    expect(store.listMcpAudit(10).filter((row) => row.action === 'attachment').every((row) => !row.success)).toBe(true);
  });
});
