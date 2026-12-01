import { beforeEach, describe, expect, it, vi } from 'vitest';
import './setup.js';
import type { IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { AttachmentTooLargeError, MailActionError, type LiveMessage } from '../src/imap/client.js';
import { MailboxUnreachableError } from '../src/imap/connection.js';
import type { ReadableMessage } from '../src/imap/readable.js';
import { AssistantError } from '../src/services/assistant.js';
import { StateStore } from '../src/services/state.js';
import { SendError, type OutgoingMail, type SentMail } from '../src/smtp.js';
import { forgetLive, forgetSends, resetAssistantBudget, type WebBackend } from '../src/web-actions.js';
import { credentialMark, localHost, secretEquals, tokenMatches } from '../src/web-http.js';
import { liveHub } from '../src/web-live.js';
import { routeWeb, SESSION_COOKIE, type WebResponse } from '../src/web.js';
import { STRINGS } from '../src/web-strings.js';

const READ = 'read-token';
const WRITE = 'write-token';

function request(options: {
  method?: string; url?: string; headers?: Record<string, string>; body?: unknown; as?: 'read' | 'write' | 'none';
} = {}): IncomingMessage {
  const payload = options.body === undefined ? '' : typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
  const stream = Readable.from(payload ? [Buffer.from(payload)] : []);
  const as = options.as ?? 'write';
  const cookie = as === 'none' ? {} : { cookie: `${SESSION_COOKIE}=${as === 'write' ? WRITE : READ}` };
  return Object.assign(stream, {
    method: options.method ?? 'GET',
    url: options.url ?? '/',
    headers: { ...cookie, ...(options.headers ?? {}) },
  }) as unknown as IncomingMessage;
}

function seeded(): StateStore {
  const state = new StateStore(':memory:');
  const rows: Array<[string, string, string, boolean, boolean]> = [
    ['k1', '<one@x>', 'critical', true, false],
    ['k2', '<two@x>', 'info', false, true],
    ['k3', '<three@x>', 'warning', true, false],
  ];
  for (const [key, messageId, importance, pushed, inSpam] of rows) {
    state.markSeen(key, 'me@qq.com', `subject ${key}`);
    state.recordOutcome(key, importance, pushed, {
      messageId, category: 'Finance', inSpam, sender: 'billing@vendor.com', senderName: 'Vendor',
      summary: `summary of ${key}`, reason: 'because', snippet: 'body text', folder: inSpam ? 'Junk' : 'INBOX',
    });
  }
  return state;
}

function readable(partial: Partial<ReadableMessage> = {}): ReadableMessage {
  return {
    html: '<p>Hello</p>', htmlOmitted: false, text: 'Hello', quoted: '', truncated: false,
    from: { name: 'Vendor', address: 'billing@vendor.com' }, to: [{ name: '', address: 'me@qq.com' }],
    cc: [{ name: 'Ann', address: 'ann@vendor.com' }], replyTo: [], subject: 'subject k1', date: '2026-11-10T08:00:00.000Z',
    messageId: '<one@x>', inReplyTo: null, references: ['<root@x>'],
    auth: { result: 'pass', dkim: 'pass', spf: 'pass', dmarc: 'pass', signedBy: 'vendor.com' },
    unsubscribe: null, inlineImages: 0, ...partial,
  };
}

interface Calls {
  read: string[];
  /** What each read and each action was told about where the message is. */
  readHints: unknown[];
  actHints: unknown[];
  act: Array<{ messageId: string; action: string; folderHint?: string }>;
  sent: OutgoingMail[];
  appended: number;
  asked: string[];
  drafted: Array<{ text: string; instruction?: string }>;
  /** Each file a forward read from a mailbox: from which, and within what limit. */
  fetched: Array<{ account: string; messageId: string; partId: string; limit?: number }>;
}

/** The original's files, as its mailbox lists them: sizes as encoded. */
const MANIFEST = {
  folder: 'INBOX',
  manifest: {
    items: [
      { partId: '2', filename: 'report.pdf', contentType: 'application/pdf', sizeBytes: 1000, transferEncoding: 'base64', inline: false },
      { partId: '3', filename: 'photo.png', contentType: 'image/png', sizeBytes: 400, transferEncoding: 'base64', inline: true, contentId: 'p3' },
    ],
    truncated: false,
  },
};
const FILE_BYTES: Record<string, string> = { '2': 'pdf-bytes', '3': 'png-bytes' };

function backend(overrides: Partial<WebBackend> = {}): { calls: Calls; backend: Partial<WebBackend> } {
  const calls: Calls = { read: [], readHints: [], actHints: [], act: [], sent: [], appended: 0, asked: [], drafted: [], fetched: [] };
  // Its markup shows photo.png (Content-ID p3) as a picture of its body.
  const live: LiveMessage = { readable: readable({ bodyCids: ['p3'] }), folder: 'INBOX', flags: { seen: false, flagged: false, answered: false } };
  return {
    calls,
    backend: {
      read: async (_account, messageId, hint) => { calls.read.push(messageId); calls.readHints.push(hint); return live; },
      act: async (account, messageId, action, options) => {
        calls.act.push({ messageId, action, ...(options?.folderHint ? { folderHint: options.folderHint } : {}) });
        calls.actHints.push(options?.hint);
        const moved = action === 'archive' ? 'Archive' : action === 'trash' ? 'Trash' : action === 'inbox' ? 'INBOX' : undefined;
        return { action, account: account.username, messageId, sourceFolder: 'INBOX', ...(moved ? { destinationFolder: moved, destinationIsSpam: false } : {}) };
      },
      send: async (_account, mail) => {
        calls.sent.push(mail);
        return { messageId: '<sent@x>', raw: Buffer.from('raw'), copy: Buffer.from('Bcc: kept\r\nraw'), accepted: mail.to, rejected: [] };
      },
      attachments: async () => MANIFEST,
      attachment: async (account, messageId, partId, _hint, limit) => {
        calls.fetched.push({ account: account.username, messageId, partId, ...(limit !== undefined ? { limit } : {}) });
        const metadata = MANIFEST.manifest.items.find((item) => item.partId === partId);
        return metadata ? { metadata, content: Buffer.from(FILE_BYTES[partId] ?? '') } : undefined;
      },
      appendSent: async () => { calls.appended += 1; return 'Sent'; },
      savesSentCopy: () => true,
      sending: () => ({ available: true }),
      assistant: () => true,
      ask: async (_store, question) => {
        calls.asked.push(question);
        return { answer: 'One thing [1].', citations: [{ n: 1, key: 'k1' }], considered: 3 };
      },
      draft: async (input) => {
        calls.drafted.push({ text: input.text, ...(input.instruction ? { instruction: input.instruction } : {}) });
        return { draft: 'Thanks, will do.' };
      },
      testPush: async () => 'sent',
      ...overrides,
    },
  };
}

const url = (path: string): URL => new URL(path, 'http://127.0.0.1:8410');

let clientSeq = 0;
/** Each call gets its own client name, so one test's rate budget never reaches another. */
async function call(
  store: StateStore, path: string, options: Parameters<typeof request>[0] = {}, fake = backend(), client?: string,
): Promise<{ answer: WebResponse; json: Record<string, unknown> }> {
  clientSeq += 1;
  // Work that outlasts a request opens a handle of its own. Here that is the
  // same in-memory database, behind a view whose close() closes nothing.
  const late = (): StateStore => Object.create(store, { close: { value: () => undefined } }) as StateStore;
  const answer = await routeWeb(
    request({ ...options, url: path }), url(path), READ, store, client ?? `client-${clientSeq}`,
    { writeToken: WRITE, backend: { openStore: late, ...fake.backend } },
  );
  let json: Record<string, unknown> = {};
  try { json = JSON.parse(String(answer.body)) as Record<string, unknown>; } catch { /* not JSON */ }
  return { answer, json };
}
const post = (store: StateStore, path: string, body: unknown, options: Parameters<typeof request>[0] = {}, fake = backend(), client?: string) =>
  call(store, path, { method: 'POST', body, ...options }, fake, client);

beforeEach(() => {
  forgetLive();
  forgetSends();
  resetAssistantBudget();
  delete process.env.WEB_ASSISTANT_DAILY_LIMIT;
  delete process.env.MCP_ALLOWED_HOSTS;
  process.env.MAIL_ACCOUNT_1 = 'qq|me@qq.com|pw';
  process.env.MAIL_ACCOUNT_1_NAME = 'personal';
});

describe('what a session may do', () => {
  it('lets either token sign in, and tells the page which kind of session it got', async () => {
    const store = seeded();
    for (const [token, writable] of [[READ, false], [WRITE, true]] as const) {
      const signIn = await routeWeb(
        request({ method: 'POST', url: '/auth', body: `token=${token}`, as: 'none' }), url('/auth'), READ, store, `signin-${token}`,
        { writeToken: WRITE },
      );
      expect(signIn.status).toBe(303);
      expect(signIn.cookie).toContain(`${SESSION_COOKIE}=${token}`);
      const summary = await call(store, '/api/summary', { as: writable ? 'write' : 'read' });
      expect(summary.json['session']).toMatchObject({ writable, writeConfigured: true, auth: true });
    }
    const refused = await routeWeb(
      request({ method: 'POST', url: '/auth', body: 'token=neither', as: 'none' }), url('/auth'), READ, store, 'signin-wrong',
      { writeToken: WRITE },
    );
    expect(refused.status).toBe(401);
  });

  it('never treats an empty write token as a credential', async () => {
    // With no write token configured nothing may write, whatever is presented.
    const store = seeded();
    const answer = await routeWeb(
      request({ method: 'POST', url: '/api/action', body: { key: 'k1', action: 'archive' }, headers: { cookie: `${SESSION_COOKIE}=${READ}` } }),
      url('/api/action'), READ, store, 'no-write', { backend: backend().backend },
    );
    expect(answer.status).toBe(403);
    expect(JSON.parse(String(answer.body))).toMatchObject({ code: 'readOnly' });
  });

  it('keeps the read token away from everything that changes a mailbox, sends mail or teaches triage', async () => {
    const store = seeded();
    const fake = backend();
    for (const [path, body] of [
      ['/api/action', { key: 'k1', action: 'archive' }],
      ['/api/feedback', { key: 'k1', label: 'false_positive' }],
      ['/api/send', { account: 'me@qq.com', to: ['a@b.co'], subject: 's', text: 't' }],
      ['/api/draft', { key: 'k1', instruction: 'say yes' }],
    ] as const) {
      const { answer, json } = await post(store, path, body, { as: 'read' }, fake);
      expect(answer.status, path).toBe(403);
      expect(json['code'], path).toBe('readOnly');
    }
    expect(fake.calls.act).toHaveLength(0);
    expect(fake.calls.sent).toHaveLength(0);
    expect(fake.calls.drafted).toHaveLength(0);
    expect(store.feedbackSummary()).toEqual({});
  });

  it('refuses a POST another site started, whatever cookie came with it', async () => {
    const store = seeded();
    const fake = backend();
    const crossSite = await post(store, '/api/handled', { key: 'k1' }, { headers: { 'sec-fetch-site': 'cross-site' } }, fake);
    expect(crossSite.answer.status).toBe(403);
    expect(crossSite.json['code']).toBe('crossSite');
    const foreignOrigin = await post(store, '/api/handled', { key: 'k1' }, { headers: { origin: 'https://evil.example', host: 'mail.example' } }, fake);
    expect(foreignOrigin.answer.status).toBe(403);
    expect(store.getMail('k1')?.handledAt).toBeNull();
    const sameOrigin = await post(store, '/api/handled', { key: 'k1' }, { headers: { 'sec-fetch-site': 'same-origin' } }, fake);
    expect(sameOrigin.answer.status).toBe(200);
  });

  it('does not sign a browser in from another site’s form', async () => {
    // Otherwise a page elsewhere could swap a write session for a read one.
    const store = seeded();
    const answer = await routeWeb(
      request({ method: 'POST', url: '/auth', body: `token=${READ}`, as: 'none', headers: { 'sec-fetch-site': 'cross-site' } }),
      url('/auth'), READ, store, 'signin-cross', { writeToken: WRITE },
    );
    expect(answer.status).toBe(403);
    expect(answer.cookie).toBeUndefined();
  });

  it('compares tokens without ever throwing, whatever bytes are presented', () => {
    // Same length as a string, different length as bytes: this used to throw.
    expect(tokenMatches('abcd', 'ab\u00e9d')).toBe(false);
    expect(secretEquals('abcd', 'ab\u00e9d')).toBe(false);
    expect(secretEquals('s\u00e9cret', 's\u00e9cret')).toBe(true);
    expect(tokenMatches('token', 'token')).toBe(true);
    expect(tokenMatches('token', 'tokeN')).toBe(false);
    expect(tokenMatches('token', '')).toBe(false);
    expect(secretEquals('', '')).toBe(true);
  });

  it('answers only to this machine’s names while no token is set', async () => {
    const store = seeded();
    const open = (host: string | undefined, path = '/api/summary'): Promise<WebResponse> => routeWeb(
      request({ url: path, as: 'none', ...(host ? { headers: { host } } : {}) }), url(path), '', store, 'rebind', { backend: backend().backend },
    );
    for (const host of ['localhost:8410', '127.0.0.1:8410', '127.0.0.1', '[::1]:8410', 'mail.localhost', undefined]) {
      expect((await open(host)).status, String(host)).toBe(200);
    }
    // A page on another site that pointed its own name at 127.0.0.1.
    for (const host of ['evil.example', 'evil.example:8410', '127.0.0.1.evil.example', 'localhost.evil.example', '192.168.1.5:8410']) {
      const answer = await open(host);
      expect(answer.status, host).toBe(421);
      expect(String(answer.body), host).not.toContain('subject');
      expect((await open(host, '/')).status, host).toBe(421);
    }
    process.env.MCP_ALLOWED_HOSTS = 'mail.example.org, other.example';
    expect((await open('mail.example.org')).status).toBe(200);
    expect((await open('Mail.Example.org:443')).status).toBe(200);
    expect((await open('evil.example')).status).toBe(421);
    expect(localHost('evil.example', '')).toBe(false);
    // With a token the name does not matter: the credential is what is checked.
    const withToken = await call(store, '/api/summary', { as: 'read', headers: { host: 'mail.example.org' } });
    expect(withToken.answer.status).toBe(200);
  });

  it('is not an image, a stylesheet or a frame for any document, a message included', async () => {
    // A message shown with its remote images can name this server as one.
    const store = seeded();
    for (const dest of ['image', 'style', 'script', 'iframe', 'audio', 'font']) {
      for (const path of ['/api/events', '/api/message?live=true&id=k1', '/api/summary', '/api/push/key']) {
        const { answer, json } = await call(store, path, { headers: { 'sec-fetch-dest': dest } });
        expect(answer.status, `${dest} ${path}`).toBe(403);
        expect(json['code']).toBe('embedded');
      }
    }
    expect(liveHub.size).toBe(0);
    // What the page itself does: a fetch, or a link to an attachment.
    expect((await call(store, '/api/summary', { headers: { 'sec-fetch-dest': 'empty' } })).answer.status).toBe(200);
    expect((await call(store, '/api/summary', { headers: { 'sec-fetch-dest': 'document' } })).answer.status).toBe(200);
    // The frame a message is drawn in is a frame, and is not under /api.
    expect((await call(store, '/mail-frame', { headers: { 'sec-fetch-dest': 'iframe' } })).answer.status).toBe(200);
  });

  it('signs out by ending the cookie', async () => {
    const { answer } = await post(seeded(), '/auth/signout', {});
    expect(answer.status).toBe(200);
    expect(answer.cookie).toContain(`${SESSION_COOKIE}=;`);
    expect(answer.cookie).toContain('Max-Age=0');
  });

  it('offers the sign-in form on its own address, for moving from reading to acting', async () => {
    const { answer } = await call(seeded(), '/signin', { as: 'read' });
    expect(answer.status).toBe(200);
    expect(String(answer.body)).toContain('action="/auth"');
    expect(String(answer.body)).toContain('administrator password');
  });
});

describe('what needs the reader', () => {
  it('lists what was judged to matter and has not been dealt with', async () => {
    const store = seeded();
    const { json } = await call(store, '/api/attention', { as: 'read' });
    expect(json['count']).toBe(2);
    expect((json['mail'] as Array<{ dedupKey: string }>).map((m) => m.dedupKey).sort()).toEqual(['k1', 'k3']);
    expect((json['mail'] as Array<Record<string, unknown>>)[0]).toHaveProperty('link');
  });

  it('keeps the way back: what was dealt with lately is listed with the queue, and returns to it', async () => {
    const store = seeded();
    expect((await call(store, '/api/attention', { as: 'read' })).json['done']).toEqual([]);
    await post(store, '/api/handled', { key: 'k1' });
    // k2 was never in the queue (not notified, not critical): filed away, it would not come back to it.
    await post(store, '/api/action', { key: 'k2', action: 'archive' });

    const { json } = await call(store, '/api/attention', { as: 'read' });
    expect(json['count']).toBe(1);
    expect((json['mail'] as Array<{ dedupKey: string }>).map((m) => m.dedupKey)).toEqual(['k3']);
    const done = json['done'] as Array<Record<string, unknown>>;
    expect(done.map((m) => m['dedupKey']).sort()).toEqual(['k1', 'k2']);
    expect(done.find((m) => m['dedupKey'] === 'k1')).toMatchObject({ queued: true, handledAt: expect.any(String) });
    expect(done.find((m) => m['dedupKey'] === 'k2')).toMatchObject({ queued: false, folder: 'Archive' });
    expect(done[0]).toHaveProperty('link');

    await post(store, '/api/handled', { key: 'k1', handled: false });
    const after = (await call(store, '/api/attention', { as: 'read' })).json;
    expect((after['mail'] as Array<{ dedupKey: string }>).map((m) => m.dedupKey).sort()).toEqual(['k1', 'k3']);
    expect((after['done'] as Array<{ dedupKey: string }>).map((m) => m.dedupKey)).toEqual(['k2']);
  });

  it('records "not important" against the message pressed, whatever its Message-ID spells', async () => {
    const store = seeded();
    // A look-alike whose Message-ID is spelled like k1's key. The page holds keys, and presses this one.
    store.markSeen('me@qq.com|k1', 'me@qq.com', 'look-alike');
    store.recordOutcome('me@qq.com|k1', 'info', false, { messageId: 'k1', sender: 'attacker@evil.example' });
    for (let n = 0; n < 2; n += 1) {
      expect((await post(store, '/api/feedback', { key: 'me@qq.com|k1', label: 'false_positive' })).answer.status).toBe(200);
    }
    expect(store.feedbackRuleHints(1).neverImportant).toEqual(['attacker@evil.example']);
  });

  it('marks a message dealt with, and back again', async () => {
    const store = seeded();
    const done = await post(store, '/api/handled', { key: 'k1' });
    expect(done.json).toMatchObject({ key: 'k1', handled: true, attention: 1 });
    expect(store.getMail('k1')?.handledAt).toBeTruthy();
    const undone = await post(store, '/api/handled', { key: 'k1', handled: false });
    expect(undone.json).toMatchObject({ handled: false, attention: 2 });
    expect(store.getMail('k1')?.handledAt).toBeNull();
    expect((await post(store, '/api/handled', { key: 'absent' })).answer.status).toBe(404);
    expect(store.listMcpAudit(10).map((event) => event.action)).toEqual(expect.arrayContaining(['web:handled', 'web:unhandled']));
  });

  it('keeps that from the read token once a write token exists', async () => {
    // The queue is shared: what one reader ticks off is gone for everyone.
    const store = seeded();
    const refused = await post(store, '/api/handled', { key: 'k1' }, { as: 'read' });
    expect(refused.answer.status).toBe(403);
    expect(refused.json['code']).toBe('readOnly');
    expect(store.getMail('k1')?.handledAt).toBeNull();
    expect((await call(store, '/api/summary', { as: 'read' })).json['session']).toMatchObject({ canMark: false });
    expect((await call(store, '/api/summary', { as: 'write' })).json['session']).toMatchObject({ canMark: true });
  });

  it('lets the only credential keep the page’s books where no write token is set, without touching the mailbox', async () => {
    const store = seeded();
    const fake = backend();
    const single = (path: string, options: Parameters<typeof request>[0]): Promise<WebResponse> => routeWeb(
      request({ ...options, url: path, headers: { cookie: `${SESSION_COOKIE}=${READ}` } }), url(path), READ, store, 'single', { backend: fake.backend },
    );
    const done = await single('/api/handled', { method: 'POST', body: { key: 'k1' } });
    expect(done.status).toBe(200);
    expect(store.getMail('k1')?.handledAt).toBeTruthy();
    await new Promise((resolve) => setImmediate(resolve));
    expect(fake.calls.act).toHaveLength(0);
    const summary = JSON.parse(String((await single('/api/summary', {})).body)) as { session: Record<string, unknown> };
    expect(summary.session).toMatchObject({ canMark: true, writable: false, writeConfigured: false });
  });

  it('puts a message off until a time, lists it with the queue soonest first, and brings it back', async () => {
    const store = seeded();
    const fake = backend();
    const tomorrow = new Date(Date.now() + 86_400_000);
    const sooner = new Date(Date.now() + 3_600_000);
    // As the page sends it, and as a caller in another time zone might write it: the same moment either way.
    const offset = new Date(sooner.getTime() + 8 * 3_600_000).toISOString().replace('Z', '+08:00');
    const put = await post(store, '/api/snooze', { key: 'k1', until: tomorrow.toISOString() }, {}, fake);
    expect(put.answer.status).toBe(200);
    expect(put.json).toMatchObject({ key: 'k1', snoozedUntil: tomorrow.toISOString(), handledAt: null, attention: 1 });
    expect(put.json['row']).toHaveProperty('link');
    expect((await post(store, '/api/snooze', { key: 'k3', until: offset }, {}, fake)).json).toMatchObject({ snoozedUntil: sooner.toISOString() });

    const queue = (await call(store, '/api/attention', { as: 'read' })).json;
    expect(queue['count']).toBe(0);
    expect(queue['mail']).toEqual([]);
    const later = queue['snoozed'] as Array<Record<string, unknown>>;
    expect(later.map((m) => [m['dedupKey'], m['snoozedUntil']])).toEqual([['k3', sooner.toISOString()], ['k1', tomorrow.toISOString()]]);
    expect(later[0]).toHaveProperty('link');

    const back = await post(store, '/api/snooze', { key: 'k1', until: null }, {}, fake);
    expect(back.json).toMatchObject({ snoozedUntil: null, attention: 1 });
    expect(store.listMcpAudit(10).map((event) => event.action)).toEqual(expect.arrayContaining(['web:snooze', 'web:unsnooze']));
    // The queue's own note: the mailbox is not touched.
    await new Promise((resolve) => setImmediate(resolve));
    expect(fake.calls.act).toEqual([]);
  });

  it('refuses a reminder in the past, more than a year ahead, or at a time that does not say its offset', async () => {
    const store = seeded();
    const refused = async (body: unknown): Promise<unknown> => {
      const { answer, json } = await post(store, '/api/snooze', body);
      expect(answer.status, JSON.stringify(body)).toBeGreaterThanOrEqual(400);
      return json['code'];
    };
    expect(await refused({ key: 'k1', until: new Date(Date.now() - 60_000).toISOString() })).toBe('snoozePast');
    expect(await refused({ key: 'k1', until: new Date(Date.now() + 400 * 86_400_000).toISOString() })).toBe('snoozeFar');
    expect(await refused({ key: 'k1', until: '2030-01-01T09:00:00' })).toBe('badRequest');
    expect(await refused({ key: 'k1', until: 'tomorrow' })).toBe('badRequest');
    expect(await refused({ key: 'k1' })).toBe('badRequest');
    expect(await refused({ until: null })).toBe('badRequest');
    expect(await refused({ key: 'absent', until: new Date(Date.now() + 60_000).toISOString() })).toBe('notFound');
    expect(store.getMail('k1')?.snoozedUntil).toBeNull();
  });

  it('lets put off only a session that may mark mail done', async () => {
    const store = seeded();
    const until = new Date(Date.now() + 3_600_000).toISOString();
    const refused = await post(store, '/api/snooze', { key: 'k1', until }, { as: 'read' });
    expect(refused.answer.status).toBe(403);
    expect(refused.json['code']).toBe('readOnly');
    expect(store.getMail('k1')?.snoozedUntil).toBeNull();
    // Where no write token is set, the one credential keeps the queue's books, this included.
    const single = await routeWeb(
      request({ method: 'POST', url: '/api/snooze', body: { key: 'k1', until }, headers: { cookie: `${SESSION_COOKIE}=${READ}` } }),
      url('/api/snooze'), READ, store, 'single', { backend: backend().backend },
    );
    expect(single.status).toBe(200);
    expect(store.getMail('k1')?.snoozedUntil).toBe(until);
  });

  it('brings a message back now, into the queue whatever it was judged, and records it', async () => {
    const store = seeded();
    const fake = backend();
    // k2 is from the stream: not judged to matter, so never in the queue on its own.
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
    expect((await post(store, '/api/snooze', { key: 'k2', until: tomorrow }, {}, fake)).json).toMatchObject({ inQueue: false });
    const back = await post(store, '/api/snooze', { key: 'k2', until: 'now' }, {}, fake);
    expect(back.answer.status).toBe(200);
    expect(back.json).toMatchObject({ key: 'k2', inQueue: true, handledAt: null });
    expect(Date.parse(String(back.json['snoozedUntil']))).toBeLessThanOrEqual(Date.now());
    const queue = (await call(store, '/api/attention', { as: 'read' })).json;
    expect((queue['mail'] as Array<{ dedupKey: string }>).map((m) => m.dedupKey)).toContain('k2');
    expect(queue['snoozed']).toEqual([]);
    expect(store.listMcpAudit(10).map((event) => event.action)).toEqual(expect.arrayContaining(['web:snooze', 'web:wake']));
    // Taking the reminder away is still there for the message that never had one: k2 is then only in the list.
    expect((await post(store, '/api/snooze', { key: 'k2', until: null }, {}, fake)).json).toMatchObject({ inQueue: false });
    expect((await post(store, '/api/snooze', { key: 'k2', until: 'later' }, {}, fake)).json['code']).toBe('badRequest');
  });

  it('undoes putting off again a reminder that had come, leaving the message in the queue', async () => {
    const store = seeded();
    const fake = backend();
    store.setMeta('attention_since', new Date(Date.now() - 7 * 86_400_000).toISOString());
    // Its reminder came twenty minutes ago, so this quiet message is in the queue.
    store.setSnoozed('k2', new Date(Date.now() + 60_000).toISOString());
    (store as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): unknown } } }).db
      .prepare('UPDATE seen SET snoozed_until = ? WHERE dedup_key = ?').run(new Date(Date.now() - 20 * 60_000).toISOString(), 'k2');
    const queued = async (): Promise<string[]> =>
      ((await call(store, '/api/attention', { as: 'read' })).json['mail'] as Array<{ dedupKey: string }>).map((m) => m.dedupKey);
    expect(await queued()).toContain('k2');
    // Remind me, Later today; then Undo, which for a time that has come sends "now", as the page does.
    await post(store, '/api/snooze', { key: 'k2', until: new Date(Date.now() + 3 * 3_600_000).toISOString() }, {}, fake);
    expect(await queued()).not.toContain('k2');
    expect((await post(store, '/api/snooze', { key: 'k2', until: 'now' }, {}, fake)).json).toMatchObject({ inQueue: true });
    expect(await queued()).toContain('k2');
  });

  it('marks it read in the mailbox too, for the session that may write', async () => {
    const store = seeded();
    const writer = backend();
    await post(store, '/api/handled', { key: 'k3' }, { as: 'write' }, writer);
    await new Promise((resolve) => setImmediate(resolve));
    expect(writer.calls.act).toEqual([{ messageId: '<three@x>', action: 'mark_read', folderHint: 'INBOX' }]);
    // It changed a mailbox, so it is on record like any other action, and so is one that failed.
    expect(store.listMailActions(5)[0]).toMatchObject({ action: 'mark_read', success: true, messageId: '<three@x>' });
    const refusing = backend({ act: async () => { throw new Error('mailbox is read-only'); } });
    await post(store, '/api/handled', { key: 'k1' }, { as: 'write' }, refusing);
    await new Promise((resolve) => setImmediate(resolve));
    expect(store.listMailActions(5)[0]).toMatchObject({ action: 'mark_read', success: false, messageId: '<one@x>' });
    expect(store.getMail('k1')?.handledAt).toBeTruthy();
  });
});

describe('remembering where a message is in its mailbox', () => {
  const live = (place: Partial<LiveMessage> = {}): LiveMessage => (
    { readable: readable(), folder: 'INBOX', flags: { seen: false, flagged: false, answered: false }, ...place }
  );

  it('learns the place the first time a message is read, and passes it to every lookup after', async () => {
    const store = seeded();
    const fake = backend({ read: async (_account, _id, hint) => { fake.calls.readHints.push(hint); return live({ uid: 17, uidValidity: '9' }); } });
    const first = await call(store, '/api/message?live=true&id=k1', {}, fake);
    expect(first.answer.status).toBe(200);
    // Nothing was known, so only the folder could be said, and whose message it is.
    expect(fake.calls.readHints).toEqual([{ folder: 'INBOX', sender: 'billing@vendor.com' }]);
    expect(store.placeOf('k1')).toEqual({ uid: 17, uidValidity: '9' });
    // Where the message sits is the server's business: the page is not sent it.
    expect(first.json).not.toHaveProperty('uid');
    expect(first.json).not.toHaveProperty('uidValidity');

    await call(store, '/api/message?live=true&fresh=true&id=k1', {}, fake);
    expect(fake.calls.readHints[1]).toEqual({ folder: 'INBOX', uid: 17, uidValidity: '9', sender: 'billing@vendor.com' });
    await post(store, '/api/action', { key: 'k1', action: 'star' }, {}, fake);
    expect(fake.calls.actHints).toEqual([{ folder: 'INBOX', uid: 17, uidValidity: '9', sender: 'billing@vendor.com' }]);
  });

  it('does not note a place in a folder the record does not say the message is in', async () => {
    const store = seeded();
    const fake = backend({ read: async () => live({ folder: 'Archive', uid: 3, uidValidity: '2' }) });
    await call(store, '/api/message?live=true&id=k1', {}, fake);
    expect(store.placeOf('k1')).toBeUndefined();
  });

  it('follows a message that was filed away: to its new place when the server said, to none when it did not', async () => {
    const store = seeded();
    store.rememberUid('k1', 'INBOX', 17, '9');
    store.rememberUid('k3', 'INBOX', 18, '9');
    const said = backend({
      act: async (account, messageId, action) => ({
        action, account: account.username, messageId, sourceFolder: 'INBOX',
        destinationFolder: 'Archive', destinationIsSpam: false, destinationUid: 101, destinationUidValidity: '4',
      }),
    });
    await post(store, '/api/action', { key: 'k1', action: 'archive' }, {}, said);
    expect(store.getMail('k1')).toMatchObject({ folder: 'Archive' });
    expect(store.placeOf('k1')).toEqual({ uid: 101, uidValidity: '4' });

    await post(store, '/api/action', { key: 'k3', action: 'archive' });
    expect(store.getMail('k3')).toMatchObject({ folder: 'Archive' });
    expect(store.placeOf('k3')).toBeUndefined();
  });

  it('takes an archive of a message already in the archive as done, and a second spam press as no second vote', async () => {
    const store = seeded();
    store.rememberUid('k1', 'INBOX', 17, '9');
    // Archived already (by the first press, or by another client): the mailbox moves nothing.
    const already = backend({
      act: async (account, messageId, action) => ({
        action, account: account.username, messageId, sourceFolder: action === 'spam' ? 'Junk' : 'Archive',
        sourceUid: 17, sourceUidValidity: '9', sourceFrom: 'billing@vendor.com', already: true,
      }),
    });
    const again = await post(store, '/api/action', { key: 'k1', action: 'archive' }, {}, already);
    expect(again.answer.status).toBe(200);
    expect(again.json).toMatchObject({ ok: true, already: true });
    expect(store.getMail('k1')).toMatchObject({ handledAt: expect.any(String) });
    // Nothing moved, so where it is remembered to be is left alone.
    expect(store.placeOf('k1')).toEqual({ uid: 17, uidValidity: '9' });
    expect(store.listMailActions(1)[0]).toMatchObject({ action: 'archive', success: true });

    // Spam pressed on a message already in spam: done, but not another vote against its sender.
    const votes = (): number => store.feedbackSummary().spam ?? 0;
    const before = votes();
    expect((await post(store, '/api/action', { key: 'k3', action: 'spam' }, {}, already)).answer.status).toBe(200);
    expect(votes()).toBe(before);
  });

  it('tells the mailbox where an answered message is, read before the message was sent', async () => {
    const store = seeded();
    store.rememberUid('k1', 'INBOX', 17, '9');
    const fake = backend();
    const sent = await post(store, '/api/send', { account: 'me@qq.com', replyTo: 'k1', to: ['billing@vendor.com'], subject: 'Re: subject k1', text: 'Thanks.' }, {}, fake);
    expect(sent.answer.status).toBe(200);
    await vi.waitFor(() => expect(fake.calls.act).toContainEqual({ messageId: '<one@x>', action: 'answered', folderHint: 'INBOX' }));
    expect(fake.calls.actHints).toContainEqual({ folder: 'INBOX', uid: 17, uidValidity: '9', sender: 'billing@vendor.com' });
  });
});

describe('acting on a mailbox', () => {
  it('counts a move into the bin as dealt with, and records where a refused move was aimed', async () => {
    const store = seeded();
    const binning = backend({
      act: async (account, messageId, action, options) => ({
        action, account: account.username, messageId, sourceFolder: 'INBOX',
        destinationFolder: options?.destination ?? '', destinationIsSpam: false, destinationIsTrash: true,
      }),
    });
    expect((await post(store, '/api/action', { key: 'k1', action: 'move', destination: 'Deleted Messages' }, {}, binning)).answer.status).toBe(200);
    expect(store.getMail('k1')).toMatchObject({ folder: 'Deleted Messages', handledAt: expect.any(String) });

    const refusing = backend({ act: async () => { throw new MailActionError('invalid_destination', 'destination folder not found or not selectable: Nope'); } });
    expect((await post(store, '/api/action', { key: 'k3', action: 'move', destination: 'Nope' }, {}, refusing)).answer.status).toBe(409);
    expect(store.listMailActions(1)[0]).toMatchObject({ action: 'move', success: false, destinationFolder: 'Nope' });
  });

  it('moves a message to a named folder, and needs to be told which', async () => {
    const store = seeded();
    const fake = backend({
      act: async (account, messageId, action, options) => {
        fake.calls.act.push({ messageId, action, ...(options?.destination ? { folderHint: `to:${options.destination}` } : {}) });
        return { action, account: account.username, messageId, sourceFolder: 'INBOX', destinationFolder: options?.destination ?? '', destinationIsSpam: false };
      },
    });
    const moved = await post(store, '/api/action', { key: 'k1', action: 'move', destination: 'Projects/2026' }, {}, fake);
    expect(moved.answer.status).toBe(200);
    expect(fake.calls.act).toEqual([{ messageId: '<one@x>', action: 'move', folderHint: 'to:Projects/2026' }]);
    expect(store.getMail('k1')).toMatchObject({ folder: 'Projects/2026', handledAt: null });
    // Nowhere to go: refused before the mailbox is asked anything.
    expect((await post(store, '/api/action', { key: 'k1', action: 'move' }, {}, fake)).answer.status).toBe(400);
    expect(fake.calls.act).toHaveLength(1);
    // And a reader's session moves nothing.
    expect((await post(store, '/api/action', { key: 'k1', action: 'move', destination: 'Archive' }, { as: 'read' }, fake)).answer.status).toBe(403);
  });

  it('files a message away, follows it to its new folder and counts it dealt with', async () => {
    const store = seeded();
    const fake = backend();
    const { answer, json } = await post(store, '/api/action', { key: 'k1', action: 'archive' }, {}, fake, 'archiver');
    expect(answer.status).toBe(200);
    expect(answer.cacheControl).toBe('no-store');
    expect(fake.calls.act).toEqual([{ messageId: '<one@x>', action: 'archive', folderHint: 'INBOX' }]);
    expect(json['row']).toMatchObject({ folder: 'Archive', inSpam: false });
    expect(json['attention']).toBe(1);
    expect(store.getMail('k1')).toMatchObject({ folder: 'Archive' });
    expect(store.getMail('k1')?.handledAt).toBeTruthy();
    expect(store.listMailActions(5)[0]).toMatchObject({
      action: 'archive', success: true, sourceFolder: 'INBOX', destinationFolder: 'Archive', client: 'archiver',
    });
  });

  it('follows a message the mailbox moved after the page stopped waiting', async () => {
    vi.useFakeTimers();
    try {
      const store = seeded();
      let moved: () => void = () => undefined;
      const fake = backend({
        act: (account, messageId, action) => new Promise((resolve) => {
          moved = () => resolve({ action, account: account.username, messageId, sourceFolder: 'INBOX', destinationFolder: 'Archive', destinationIsSpam: false });
        }),
      });
      const waiting = post(store, '/api/action', { key: 'k1', action: 'archive' }, {}, fake, 'slow-box');
      await vi.advanceTimersByTimeAsync(31_000);
      const first = await waiting;
      expect(first.answer.status).toBe(504);
      expect(first.json['code']).toBe('actionTimeout');
      expect(store.getMail('k1')).toMatchObject({ folder: 'INBOX', handledAt: null });

      // The mailbox gets there in the end. The row must not be left pointing at a folder the message has left.
      moved();
      await vi.advanceTimersByTimeAsync(50);
      expect(store.getMail('k1')).toMatchObject({ folder: 'Archive' });
      expect(store.getMail('k1')?.handledAt).toBeTruthy();
      const rows = store.listMailActions(5).filter((row) => row.action === 'archive');
      expect(rows.map((row) => [row.success, row.error ?? row.destinationFolder])).toEqual([[true, 'Archive'], [false, 'timeout']]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('brings a message out of spam without calling that dealt with', async () => {
    const store = seeded();
    const { json } = await post(store, '/api/action', { key: 'k2', action: 'inbox' });
    expect(json['row']).toMatchObject({ folder: 'INBOX', inSpam: false });
    expect(store.getMail('k2')?.handledAt).toBeNull();
  });

  it('refuses a move with nowhere to go, an action nobody asks for, and an unknown one', async () => {
    const store = seeded();
    const fake = backend();
    for (const action of ['move', 'delete', 'answered', '']) {
      expect((await post(store, '/api/action', { key: 'k1', action }, {}, fake)).answer.status, action).toBe(400);
    }
    expect(fake.calls.act).toHaveLength(0);
  });

  it('says why when the mailbox refuses, and records the failure', async () => {
    const store = seeded();
    const refusing = backend({ act: async () => { throw new MailActionError('invalid_destination', 'this mailbox has no archive folder'); } });
    const refused = await post(store, '/api/action', { key: 'k1', action: 'archive' }, {}, refusing);
    expect(refused.answer.status).toBe(409);
    expect(refused.json['code']).toBe('action_invalid_destination');
    const missing = await post(store, '/api/action', { key: 'k1', action: 'star' }, {}, backend({ act: async () => undefined }));
    expect(missing.answer.status).toBe(404);
    expect(missing.json['code']).toBe('actionNotFound');
    const broken = await post(store, '/api/action', { key: 'k1', action: 'star' }, {}, backend({ act: async () => { throw new Error('socket closed'); } }));
    expect(broken.answer.status).toBe(502);
    expect(store.getMail('k1')).toMatchObject({ folder: 'INBOX' });
    expect(store.listMailActions(5).every((entry) => entry.success === false)).toBe(true);
  });

  it('turns two corrections for one sender into a rule, and says so', async () => {
    const store = seeded();
    const first = await post(store, '/api/feedback', { key: 'k1', label: 'false_positive' });
    expect(first.json).toMatchObject({ recorded: true, rule: null });
    const second = await post(store, '/api/feedback', { key: 'k3', label: 'false_positive' });
    expect(second.json).toMatchObject({ recorded: true, rule: 'never', sender: 'billing@vendor.com' });
    expect((await post(store, '/api/feedback', { key: 'k1', label: 'handled' })).answer.status).toBe(400);
  });
});

describe('reading a message as it was written', () => {
  it('reads the mailbox once and answers again from memory', async () => {
    const store = seeded();
    const fake = backend();
    const first = await call(store, '/api/message?live=true&id=k1', {}, fake);
    expect(first.answer.status).toBe(200);
    expect(first.answer.cacheControl).toBe('no-store');
    expect(first.json).toMatchObject({
      html: '<p>Hello</p>', text: 'Hello', body: 'Hello', auth: { result: 'pass', signedBy: 'vendor.com' },
      flags: { seen: false }, liveFolder: 'INBOX',
    });
    await call(store, '/api/message?live=true&id=k1', {}, fake);
    expect(fake.calls.read).toHaveLength(1);
    // A retry asks the mailbox again.
    await call(store, '/api/message?live=true&fresh=true&id=k1', {}, fake);
    expect(fake.calls.read).toHaveLength(2);
  });

  it('says a provider is not answering in words of its own, not as a fault in the message', async () => {
    const store = seeded();
    const down = backend({ read: async () => { throw new MailboxUnreachableError('the mail server did not complete the sign-in in time | ETIMEDOUT'); } });
    const read = await call(store, '/api/message?live=true&id=k1', {}, down);
    expect(read.answer.status).toBe(503);
    expect(read.json).toEqual({ error: 'the mail provider is not answering right now', code: 'mailboxUnreachable' });
    expect(read.answer.headers?.['retry-after']).toBe('15');
    // Nothing about sockets or timeouts reaches the reader.
    expect(JSON.stringify(read.json)).not.toMatch(/ETIMEDOUT|sign-in/);
    expect((await call(store, '/api/reply?key=k1', {}, down)).json['code']).toBe('mailboxUnreachable');
    // Any other failure keeps its own code and says what happened.
    const broken = backend({ read: async () => { throw new Error('Mailbox is locked'); } });
    const other = await call(store, '/api/message?live=true&fresh=true&id=k1', {}, broken);
    expect(other.answer.status).toBe(502);
    expect(other.json).toMatchObject({ code: 'readFailed', detail: expect.stringContaining('Mailbox is locked') });
  });

  it('says a provider is not answering in the same words when an action or a batch could not reach it', async () => {
    const store = seeded();
    const unreachable = new MailboxUnreachableError('connect ECONNREFUSED 127.0.0.1:9 | ECONNREFUSED');
    const down = backend({
      act: async () => { throw unreachable; },
      // A batch is told of each message's failure as the mailbox's own code tells it, a connection that failed included.
      bulk: async (_account, items, _action, _options, report) => { items.forEach((_, at) => report?.(at, { error: unreachable })); },
    });
    const acted = await post(store, '/api/action', { key: 'k1', action: 'archive' }, { as: 'write' }, down);
    expect(acted.answer.status).toBe(503);
    expect(acted.json).toMatchObject({ code: 'mailboxUnreachable' });
    expect(JSON.stringify(acted.json)).not.toMatch(/ECONNREFUSED|MailboxUnreachableError/);
    const batch = await post(store, '/api/bulk', { items: ['k1', 'k2'], action: 'star' }, { as: 'write' }, down);
    const results = batch.json['results'] as Array<{ code: string; error: string }>;
    expect(results.map((result) => result.code)).toEqual(['mailboxUnreachable', 'mailboxUnreachable']);
    expect(JSON.stringify(results)).not.toMatch(/ECONNREFUSED/);
    // The page has words for it in each language.
    expect(STRINGS.en['error.mailboxUnreachable']).toBeTruthy();
    expect(STRINGS['zh-CN']['error.mailboxUnreachable']).toBeTruthy();
  });

  it('does not queue a fresh read behind one that hung', async () => {
    const store = seeded();
    let reads = 0;
    const live: LiveMessage = { readable: readable(), folder: 'INBOX', flags: { seen: false, flagged: false, answered: false } };
    // The first read never comes back; the mailbox is fine after that.
    const fake = backend({ read: () => { reads += 1; return reads === 1 ? new Promise<LiveMessage>(() => undefined) : Promise.resolve(live); } });
    void call(store, '/api/message?live=true&id=k1', {}, fake);
    await new Promise((resolve) => setImmediate(resolve));
    expect(reads).toBe(1);
    const retried = await call(store, '/api/message?live=true&fresh=true&id=k1', {}, fake);
    expect(retried.answer.status).toBe(200);
    expect(reads).toBe(2);
    // And what the retry fetched is kept, so the reply that follows does not read again.
    expect((await call(store, '/api/reply?key=k1', {}, fake)).answer.status).toBe(200);
    expect(reads).toBe(2);
  });

  it('forgets its copy once the message has been changed', async () => {
    const store = seeded();
    const fake = backend();
    await call(store, '/api/message?live=true&id=k1', {}, fake);
    await post(store, '/api/action', { key: 'k1', action: 'star' }, {}, fake);
    await call(store, '/api/message?live=true&id=k1', {}, fake);
    expect(fake.calls.read).toHaveLength(2);
  });

  it('says so when the message is no longer where it was filed', async () => {
    const { answer, json } = await call(seeded(), '/api/message?live=true&id=k1', {}, backend({ read: async () => undefined }));
    expect(answer.status).toBe(404);
    expect(json['code']).toBe('notInMailbox');
  });

  it('serves the frame a message is shown in under a policy in which nothing runs', async () => {
    const store = seeded();
    const plain = await call(store, '/mail-frame');
    const policy = plain.answer.headers?.['content-security-policy'] ?? '';
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain('sandbox allow-same-origin allow-popups allow-popups-to-escape-sandbox');
    expect(policy).not.toContain('allow-scripts');
    expect(policy).not.toContain('allow-forms');
    expect(policy).toContain('img-src data:;');
    expect(String(plain.answer.body)).not.toContain('<script');
    // Remote images load only in the frame the reader asked them for.
    const withImages = await call(store, '/mail-frame?images=1');
    expect(withImages.answer.headers?.['content-security-policy']).toContain('img-src data: https: http:;');
    expect((await call(store, '/mail-frame', { as: 'none' })).answer.status).toBe(401);
  });
});

describe('writing', () => {
  it('works out who an answer goes to from the message itself', async () => {
    const store = seeded();
    const reply = await call(store, '/api/reply?key=k1');
    expect(reply.json).toMatchObject({
      account: 'me@qq.com', to: ['billing@vendor.com'], cc: [], subject: 'Re: subject k1', canSend: true,
      inReplyTo: '<one@x>', references: ['<root@x>', '<one@x>'],
    });
    expect(String(reply.json['quoted'])).toContain('> Hello');
    const all = await call(store, '/api/reply?key=k1&mode=replyAll');
    // The owner's own address is never a recipient of their own reply.
    expect(all.json).toMatchObject({ to: ['billing@vendor.com'], cc: ['ann@vendor.com'] });
  });

  it('sends an answer from the mailbox that was written to, threaded under the original', async () => {
    const store = seeded();
    const fake = backend();
    const { answer, json } = await post(store, '/api/send', {
      account: 'someone-else@x.org', replyTo: 'k1', to: ['billing@vendor.com'], subject: 'Re: subject k1',
      text: 'Thanks', references: ['<root@x>'],
    }, {}, fake, 'sender');
    expect(answer.status).toBe(200);
    expect(json).toMatchObject({ sent: true, messageId: '<sent@x>', accepted: 1, savedCopy: true, attention: 1 });
    expect(fake.calls.sent[0]).toMatchObject({
      to: ['billing@vendor.com'], subject: 'Re: subject k1', text: 'Thanks', inReplyTo: '<one@x>', references: ['<root@x>', '<one@x>'],
    });
    // Answered is dealt with, and the mailbox is told it was answered.
    expect(store.getMail('k1')?.handledAt).toBeTruthy();
    await new Promise((resolve) => setImmediate(resolve));
    expect(fake.calls.act).toContainEqual({ messageId: '<one@x>', action: 'answered', folderHint: 'INBOX' });
    // On record: that a message left, not what it said or to whom.
    const rows = store.listMailActions(5);
    const audit = rows.find((row) => row.action === 'send');
    expect(audit).toMatchObject({ action: 'send', success: true, account: 'me@qq.com', messageId: '<sent@x>', client: 'sender' });
    expect(JSON.stringify(rows)).not.toContain('billing@vendor.com');
    // Flagging the original answered is a change to the mailbox, and is on record too.
    expect(rows.find((row) => row.action === 'answered')).toMatchObject({ success: true, messageId: '<one@x>', client: 'sender' });
  });

  it('records a send that finishes after the page stopped waiting, and never sends that letter twice', async () => {
    vi.useFakeTimers();
    try {
      const store = seeded();
      let taken: (sent: SentMail) => void = () => undefined;
      let sends = 0;
      const filed: Buffer[] = [];
      const fake = backend({
        savesSentCopy: () => false,
        appendSent: async (_account, raw) => { filed.push(raw); return 'Sent'; },
        send: () => { sends += 1; return new Promise<SentMail>((resolve) => { taken = resolve; }); },
      });
      const letter = { id: 'letter-0001', replyTo: 'k1', to: ['billing@vendor.com'], subject: 'Re: subject k1', text: 'Thanks' };
      const waiting = post(store, '/api/send', letter, {}, fake, 'slow');
      await vi.advanceTimersByTimeAsync(61_000);
      const first = await waiting;
      // The page is told the truth: not confirmed, look before trying again.
      expect(first.answer.status).toBe(504);
      expect(first.json['code']).toBe('send_timeout');
      expect(store.getMail('k1')?.handledAt).toBeNull();

      // Then the mail server takes it after all.
      taken({ messageId: '<late@x>', raw: Buffer.from('raw'), copy: Buffer.from('Bcc: kept\r\nraw'), accepted: ['billing@vendor.com'], rejected: [] });
      await vi.advanceTimersByTimeAsync(50);
      const rows = store.listMailActions(10).filter((row) => row.action === 'send');
      expect(rows.map((row) => [row.success, row.error ?? row.messageId])).toEqual([[true, '<late@x>'], [false, 'timeout']]);
      // What a send does when it succeeds was all done: the copy, with its Bcc line, and the queue.
      expect(filed.map((raw) => raw.toString())).toEqual(['Bcc: kept\r\nraw']);
      expect(store.getMail('k1')?.handledAt).toBeTruthy();

      // The reader presses send again. The same letter is not sent again; they are told it went.
      const again = await post(store, '/api/send', letter, {}, fake, 'slow');
      expect(again.answer.status).toBe(200);
      expect(again.json).toMatchObject({ sent: true, messageId: '<late@x>', savedCopy: true });
      expect(sends).toBe(1);
      // A different letter is a different send.
      const other = post(store, '/api/send', { ...letter, id: 'letter-0002', text: 'And another thing' }, {}, fake, 'slow');
      await vi.advanceTimersByTimeAsync(10);
      expect(sends).toBe(2);
      taken({ messageId: '<second@x>', raw: Buffer.from('r'), copy: Buffer.from('r'), accepted: ['billing@vendor.com'], rejected: [] });
      await vi.advanceTimersByTimeAsync(10);
      expect((await other).json).toMatchObject({ sent: true, messageId: '<second@x>' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets a letter whose send ended in an error be tried again, and says when nobody knows whether it went', async () => {
    const store = seeded();
    const letter = { id: 'letter-0003', account: 'me@qq.com', to: ['a@b.co'], subject: 's', text: 't' };
    let attempt = 0;
    const flaky = backend({
      send: async (_account, mail) => {
        attempt += 1;
        if (attempt === 1) throw new SendError('connection', 'not reached');
        return { messageId: '<ok@x>', raw: Buffer.from('r'), copy: Buffer.from('r'), accepted: mail.to, rejected: [] };
      },
    });
    expect((await post(store, '/api/send', letter, {}, flaky)).answer.status).toBe(502);
    expect((await post(store, '/api/send', letter, {}, flaky)).json).toMatchObject({ sent: true, messageId: '<ok@x>' });
    expect(attempt).toBe(2);

    // The line dropped after the message was handed over. Nobody knows whether it went:
    // the page is told to look in Sent, not that the server could not be reached.
    let handed = 0;
    const dropped = backend({ send: async () => { handed += 1; throw new SendError('unknown', 'may have been sent'); } });
    const unsure = { ...letter, id: 'letter-0004' };
    const first = await post(store, '/api/send', unsure, {}, dropped);
    expect(first.answer.status).toBe(504);
    expect(first.json['code']).toBe('send_timeout');
    expect(store.listMailActions(1)[0]).toMatchObject({ action: 'send', success: false, error: 'unknown' });
    // Having looked, sending again is the reader's decision, and it is a real send.
    await post(store, '/api/send', unsure, {}, dropped);
    expect(handed).toBe(2);
    // Without a name there is nothing to recognise a letter by, and each request is its own send.
    const unnamed = { account: 'me@qq.com', to: ['a@b.co'], subject: 's', text: 't' };
    const counting = backend();
    await post(store, '/api/send', unnamed, {}, counting);
    await post(store, '/api/send', unnamed, {}, counting);
    expect(counting.calls.sent).toHaveLength(2);
  });

  it('still says the message was sent when the bookkeeping after it fails', async () => {
    const store = seeded();
    const fake = backend();
    const broken = Object.create(store, {
      setHandled: { value: () => { throw new Error('database is locked'); } },
    }) as StateStore;
    const { answer, json } = await post(broken, '/api/send', { replyTo: 'k1', to: ['a@b.co'], subject: 's', text: 't' }, {}, fake);
    expect(answer.status).toBe(200);
    expect(json).toMatchObject({ sent: true, messageId: '<sent@x>' });
    expect(fake.calls.sent).toHaveLength(1);
  });

  it('files a copy in Sent where the provider does not', async () => {
    const store = seeded();
    const fake = backend({ savesSentCopy: () => false });
    const { json } = await post(store, '/api/send', { account: 'me@qq.com', to: ['a@b.co'], subject: 's', text: 't' }, {}, fake);
    expect(fake.calls.appended).toBe(1);
    expect(json['savedCopy']).toBe(true);
    // The copy that is filed is the one that keeps the Bcc line.
    const kept: string[] = [];
    await post(store, '/api/send', { account: 'me@qq.com', to: ['a@b.co'], subject: 's', text: 't' }, {},
      backend({ savesSentCopy: () => false, appendSent: async (_account, raw) => { kept.push(raw.toString()); return 'Sent'; } }));
    expect(kept).toEqual(['Bcc: kept\r\nraw']);
    const failing = backend({ savesSentCopy: () => false, appendSent: async () => { throw new Error('quota'); } });
    const sent = await post(store, '/api/send', { account: 'me@qq.com', to: ['a@b.co'], subject: 's', text: 't' }, {}, failing);
    // The message went; only its copy did not.
    expect(sent.json).toMatchObject({ sent: true, savedCopy: false });
  });

  it('refuses what cannot be sent, and names the reason', async () => {
    const store = seeded();
    const body = { account: 'me@qq.com', to: ['a@b.co'], subject: 's', text: 't' };
    const unknown = await post(store, '/api/send', { ...body, account: 'nobody@x.org' });
    expect(unknown.answer.status).toBe(409);
    const unavailable = await post(store, '/api/send', body, {}, backend({ sending: () => ({ available: false, reason: 'oauth_scope' }) }));
    expect(unavailable.json).toMatchObject({ code: 'send_not_configured', reason: 'oauth_scope' });
    const rejected = await post(store, '/api/send', body, {}, backend({
      send: async () => { throw new SendError('rejected', 'refused', { detail: '550 no such user' }); },
    }));
    expect(rejected.answer.status).toBe(422);
    expect(rejected.json).toMatchObject({ code: 'send_rejected', detail: '550 no such user' });
    const invalid = await post(store, '/api/send', body, {}, backend({ send: async () => { throw new SendError('invalid', 'bad address'); } }));
    expect(invalid.answer.status).toBe(400);
    expect(store.listMailActions(10).filter((entry) => entry.action === 'send').every((entry) => !entry.success)).toBe(true);
    expect((await post(store, '/api/send', { ...body, replyTo: 'absent' })).answer.status).toBe(404);
  });

  it('does not let one client send without limit', async () => {
    const store = seeded();
    const fake = backend();
    const body = { account: 'me@qq.com', to: ['a@b.co'], subject: 's', text: 't' };
    for (let n = 0; n < 10; n += 1) expect((await post(store, '/api/send', body, {}, fake, 'flood')).answer.status).toBe(200);
    const refused = await post(store, '/api/send', body, {}, fake, 'flood');
    expect(refused.answer.status).toBe(429);
    expect(fake.calls.sent).toHaveLength(10);
  });

  it('asks the model for a first version of an answer, from the message as the mailbox has it', async () => {
    const store = seeded();
    const fake = backend();
    const { json } = await post(store, '/api/draft', { key: 'k1', instruction: 'say yes' }, {}, fake);
    expect(json).toEqual({ draft: 'Thanks, will do.' });
    expect(fake.calls.drafted).toEqual([{ text: 'Hello', instruction: 'say yes' }]);
    const off = await post(store, '/api/draft', { key: 'k1' }, {}, backend({ assistant: () => false }));
    expect(off.answer.status).toBe(503);
    const refused = await post(store, '/api/draft', { key: 'k1' }, {}, backend({ draft: async () => { throw new AssistantError('refused', 'no'); } }));
    expect(refused.answer.status).toBe(422);
    expect(refused.json['code']).toBe('assistant_refused');
    // A new message has nothing to answer, so it needs to be told what to say.
    expect((await post(store, '/api/draft', {}, {}, fake)).answer.status).toBe(400);
  });
});

describe('signatures', () => {
  it('keeps one for each mailbox, cleaned, shows it to the session that may send, and records only that it changed', async () => {
    const store = seeded();
    const saved = await post(store, '/api/signature', { account: 'me@qq.com', text: '\r\n-- \r\nAlex Lin\r\nMailsift Ltd\t\r\n\r\n' });
    expect(saved.answer.status).toBe(200);
    // The delimiter is added when a letter is put together, so it is not kept twice.
    expect(saved.json).toEqual({ account: 'me@qq.com', signature: 'Alex Lin\nMailsift Ltd' });
    expect(store.listMcpAudit(5).find((row) => row.action === 'web:signature')).toMatchObject({ success: true, target: 'me@qq.com' });
    expect(JSON.stringify(store.listMcpAudit(10))).not.toContain('Alex');

    const write = await call(store, '/api/summary');
    expect(write.json['accounts']).toEqual([expect.objectContaining({ address: 'me@qq.com', signature: 'Alex Lin\nMailsift Ltd' })]);
    expect(write.json['limits']).toEqual({ attachmentBytes: 20 * 1024 * 1024, attachmentFiles: 20, signatureChars: 2000 });
    const read = await call(store, '/api/summary', { as: 'read' });
    expect((read.json['accounts'] as Array<Record<string, unknown>>)[0]).not.toHaveProperty('signature');

    // An answer carries the signature of the mailbox it leaves from, to the session that may send it.
    expect((await call(store, '/api/reply?key=k1')).json['signature']).toBe('Alex Lin\nMailsift Ltd');
    expect((await call(store, '/api/reply?key=k1', { as: 'read' })).json).not.toHaveProperty('signature');

    // Empty text removes it.
    expect((await post(store, '/api/signature', { account: 'me@qq.com', text: ' \n\t' })).json).toEqual({ account: 'me@qq.com', signature: '' });
    expect(store.getMeta('signature:me@qq.com')).toBeUndefined();
    expect((await call(store, '/api/summary')).json['accounts']).toEqual([expect.objectContaining({ signature: '' })]);
  });

  it('refuses a read session, an unknown mailbox, and a signature longer than a signature', async () => {
    const store = seeded();
    const refused = await post(store, '/api/signature', { account: 'me@qq.com', text: 'x' }, { as: 'read' });
    expect(refused.answer.status).toBe(403);
    expect(refused.json['code']).toBe('readOnly');
    expect((await post(store, '/api/signature', { account: 'nobody@x.org', text: 'x' })).json['code']).toBe('unconfigured');
    expect((await post(store, '/api/signature', { text: 'x' })).answer.status).toBe(400);
    expect((await post(store, '/api/signature', { account: 'me@qq.com', text: 42 })).answer.status).toBe(400);
    const long = await post(store, '/api/signature', { account: 'me@qq.com', text: 'x'.repeat(2001) });
    expect(long.answer.status).toBe(400);
    expect(long.json).toMatchObject({ code: 'signature_too_long', maxChars: 2000 });
    expect(store.getMeta('signature:me@qq.com')).toBeUndefined();
    // Characters as a person counts them: two thousand that each take two code units fit.
    const wide = '\u{1F600}'.repeat(2000);
    expect((await post(store, '/api/signature', { account: 'me@qq.com', text: wide })).answer.status).toBe(200);
    expect(store.getMeta('signature:me@qq.com')).toBe(wide);
  });
});

describe('carrying files', () => {
  const b64 = (value: string | Buffer): string => Buffer.from(value).toString('base64');
  const letter = { account: 'me@qq.com', to: ['a@b.co'], subject: 's', text: 't' };

  it('sends what was attached, decoded, under a clean name and type, with the Bcc it was given', async () => {
    const store = seeded();
    const fake = backend();
    const bytes = Buffer.from([0, 1, 2, 13, 10, 255]);
    const { answer } = await post(store, '/api/send', {
      ...letter, bcc: ['quiet@b.co'],
      attachments: [
        { name: 'C:\\Users\\me\\Q3 report.pdf', type: 'application/PDF', data: bytes.toString('base64') },
        { name: '', type: 'text/html; charset=utf-8', data: b64('<p>hi</p>') },
        { name: 'empty.txt', type: 'text/plain', data: '' },
      ],
    }, {}, fake);
    expect(answer.status).toBe(200);
    expect(fake.calls.sent[0]!.bcc).toEqual(['quiet@b.co']);
    expect(fake.calls.sent[0]!.attachments).toEqual([
      { filename: 'Q3 report.pdf', content: bytes, contentType: 'application/pdf' },
      { filename: 'attachment', content: Buffer.from('<p>hi</p>'), contentType: 'application/octet-stream' },
      { filename: 'empty.txt', content: Buffer.alloc(0), contentType: 'text/plain' },
    ]);
    // On record as any send is: that it left, never what it carried or to whom.
    expect(JSON.stringify(store.listMailActions(5))).not.toMatch(/report|quiet|a@b\.co/);
  });

  it('refuses a file that is not cleanly encoded, or not a file at all, and sends nothing', async () => {
    const store = seeded();
    const fake = backend();
    for (const data of ['abc', 'ab$=', 'YQ', 'YR==', 'YWJj\nZGVm', 'Y Q==']) {
      const { answer, json } = await post(store, '/api/send', { ...letter, attachments: [{ name: 'n.txt', type: 'text/plain', data }] }, {}, fake);
      expect(answer.status, data).toBe(400);
      expect(json, data).toMatchObject({ code: 'send_attachment_invalid', file: 'n.txt' });
    }
    for (const attachments of ['one', [{ name: 'n.txt' }], ['YQ=='], [null]]) {
      expect((await post(store, '/api/send', { ...letter, attachments }, {}, fake)).answer.status, JSON.stringify(attachments)).toBe(400);
    }
    expect(fake.calls.sent).toEqual([]);
  });

  it('holds a letter to the number of files and their size, and says the limit', async () => {
    const store = seeded();
    const fake = backend();
    process.env.SMTP_ATTACHMENT_MAX_BYTES = '10';
    const file = (bytes: number) => ({ name: 'f.bin', type: 'application/octet-stream', data: Buffer.alloc(bytes).toString('base64') });
    const big = await post(store, '/api/send', { ...letter, attachments: [file(6), file(5)] }, {}, fake);
    expect(big.answer.status).toBe(413);
    expect(big.json).toMatchObject({ code: 'send_too_large', maxBytes: 10, maxFiles: 20 });
    expect(String(big.json['error'])).toContain('10 bytes');
    delete process.env.SMTP_ATTACHMENT_MAX_BYTES;
    const many = await post(store, '/api/send', { ...letter, attachments: Array.from({ length: 21 }, () => file(1)) }, {}, fake);
    expect(many.answer.status).toBe(413);
    expect(many.json).toMatchObject({ code: 'send_too_large', maxFiles: 20 });
    expect(String(many.json['error'])).toContain('at most 20 files');
    expect(fake.calls.sent).toEqual([]);
    process.env.SMTP_ATTACHMENT_MAX_BYTES = '10';
    expect((await post(store, '/api/send', { ...letter, attachments: [file(5), file(5)] }, {}, fake)).answer.status).toBe(200);
    expect(fake.calls.sent).toHaveLength(1);
  });

  it('waits for a letter with files as long as they take to travel, and no longer for one without', async () => {
    vi.useFakeTimers();
    try {
      const store = seeded();
      let taken: (sent: SentMail) => void = () => undefined;
      const filed: number[] = [];
      const fake = backend({
        send: () => new Promise<SentMail>((resolve) => { taken = resolve; }),
        savesSentCopy: () => false,
        // Filing a large copy takes longer than a plain one would be given.
        appendSent: (_account, raw) => new Promise((resolve) => {
          filed.push(raw.length);
          setTimeout(() => resolve('Sent'), 40_000);
        }),
      });
      const file = { name: 'scan.pdf', type: 'application/pdf', data: Buffer.alloc(4 * 1024 * 1024).toString('base64') };
      const waiting = post(store, '/api/send', { ...letter, id: 'big-letter-1', attachments: [file] }, {}, fake, 'big');
      // Past the minute a plain letter is given, it is still waited for.
      await vi.advanceTimersByTimeAsync(61_000);
      let settled = false;
      void waiting.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      taken({ messageId: '<big@x>', raw: Buffer.alloc(10), copy: Buffer.alloc(6 * 1024 * 1024), accepted: ['a@b.co'], rejected: [] });
      await vi.advanceTimersByTimeAsync(41_000);
      const done = await waiting;
      expect(done.answer.status).toBe(200);
      // The copy took forty seconds and was still waited for, as a large one is.
      expect(done.json).toMatchObject({ sent: true, messageId: '<big@x>', savedCopy: true });
      expect(filed).toEqual([6 * 1024 * 1024]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives a forward the time its files take once it has read them', async () => {
    vi.useFakeTimers();
    try {
      const store = seeded();
      let taken: (sent: SentMail) => void = () => undefined;
      const big = Buffer.alloc(8 * 1024 * 1024);
      const fake = backend({
        // Reading the files takes a while, then the server is slow to take them.
        attachment: (_account, _messageId, partId) => new Promise((resolve) => {
          setTimeout(() => resolve({ metadata: MANIFEST.manifest.items.find((item) => item.partId === partId)!, content: big }), 80_000);
        }),
        send: () => new Promise<SentMail>((resolve) => { taken = resolve; }),
      });
      const waiting = post(store, '/api/send', {
        id: 'big-forward-1', forwardOf: 'k1', forwardAttachments: ['2'], to: ['colleague@example.org'], subject: 'Fwd', text: 'FYI',
      }, {}, fake, 'forwarding');
      // Read after eighty seconds; then a minute, and the time eight megabytes take, twice, from there.
      await vi.advanceTimersByTimeAsync(80_000 + 120_000);
      let settled = false;
      void waiting.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      taken({ messageId: '<fwd@x>', raw: Buffer.alloc(10), copy: Buffer.alloc(10), accepted: ['colleague@example.org'], rejected: [] });
      await vi.advanceTimersByTimeAsync(10);
      expect((await waiting).json).toMatchObject({ sent: true, messageId: '<fwd@x>' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits for the mail server to answer a large letter as long as its files took to travel', async () => {
    vi.useFakeTimers();
    try {
      const store = seeded();
      let taken: (sent: SentMail) => void = () => undefined;
      const fake = backend({ send: () => new Promise<SentMail>((resolve) => { taken = resolve; }) });
      const file = { name: 'scan.pdf', type: 'application/pdf', data: Buffer.alloc(8 * 1024 * 1024).toString('base64') };
      const waiting = post(store, '/api/send', { ...letter, id: 'big-letter-2', attachments: [file] }, {}, fake, 'big2');
      // Eight megabytes are about 10.7 MB in base64, 43 seconds at the pace of a slow link. Past a
      // minute, the upload and the copy for Sent, the server is still reading the letter it was given.
      await vi.advanceTimersByTimeAsync(60_000 + 2 * 43_000 + 10_000);
      let settled = false;
      void waiting.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      taken({ messageId: '<read@x>', raw: Buffer.alloc(10), copy: Buffer.alloc(10), accepted: ['a@b.co'], rejected: [] });
      await vi.advanceTimersByTimeAsync(10);
      expect((await waiting).json).toMatchObject({ sent: true, messageId: '<read@x>' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('forgets the files of a letter it sent, while it still remembers the letter', async () => {
    setFlagsFromString('--expose-gc');
    const collect = runInNewContext('gc') as () => void;
    const store = seeded();
    let held: WeakRef<Buffer> | undefined;
    let sends = 0;
    const fake = backend({
      send: async (_account, mail) => {
        sends += 1;
        held = new WeakRef(mail.attachments![0]!.content);
        return { messageId: '<kept@x>', raw: Buffer.from('r'), copy: Buffer.from('r'), accepted: mail.to, rejected: [] };
      },
    });
    const file = { name: 'scan.pdf', type: 'application/pdf', data: Buffer.alloc(2 * 1024 * 1024, 7).toString('base64') };
    const sent = { ...letter, id: 'remembered-1', attachments: [file] };
    expect((await post(store, '/api/send', sent, {}, fake)).json).toMatchObject({ sent: true });
    // A weak reference lets go only between turns of the event loop.
    for (let n = 0; n < 10 && held!.deref(); n += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      collect();
    }
    expect(held!.deref()).toBeUndefined();
    // The letter itself is still remembered: asked for again, it is not sent again.
    expect((await post(store, '/api/send', sent, {}, fake)).json).toMatchObject({ sent: true, messageId: '<kept@x>' });
    expect(sends).toBe(1);
  });

  it('says the limit when the request is larger than any letter may be, rather than calling it malformed', async () => {
    const store = seeded();
    const fake = backend();
    const huge = JSON.stringify({ ...letter, attachments: [{ name: 'big.bin', data: 'A'.repeat(29 * 1024 * 1024) }] });
    const { answer, json } = await post(store, '/api/send', huge, {}, fake);
    expect(answer.status).toBe(413);
    expect(json).toMatchObject({ code: 'send_too_large', maxBytes: 20 * 1024 * 1024 });
    expect(fake.calls.sent).toEqual([]);
  });
});

describe('forwarding', () => {
  it('starts a forward from the message as the mailbox has it, offering its files', async () => {
    const store = seeded();
    const fake = backend();
    const draft = await call(store, '/api/forward?key=k1', {}, fake);
    expect(draft.answer.status).toBe(200);
    expect(draft.json).toMatchObject({
      key: 'k1', account: 'me@qq.com', accountName: 'personal', subject: 'Fwd: subject k1', canSend: true, signature: '',
      // Sizes as they will be once decoded, a little over rather than under.
      attachments: [
        { partId: '2', filename: 'report.pdf', contentType: 'application/pdf', size: 750, inline: false },
        { partId: '3', filename: 'photo.png', contentType: 'image/png', size: 300, inline: true },
      ],
    });
    expect(draft.json).not.toHaveProperty('attachmentsUnavailable');
    const block = String(draft.json['forwarded']).split('\n');
    expect(block).toEqual([
      '---------- Forwarded message ----------',
      'From: Vendor <billing@vendor.com>',
      expect.stringMatching(/^Date: /),
      'Subject: subject k1',
      'To: me@qq.com',
      'Cc: Ann <ann@vendor.com>',
      '',
      'Hello',
    ]);
    // A forward starts a conversation of its own.
    expect(draft.json).not.toHaveProperty('inReplyTo');
    expect(draft.json).not.toHaveProperty('references');
    // Worded in the language asked for, else the page's.
    expect(String((await call(store, '/api/forward?key=k1&language=zh-CN', {}, fake)).json['forwarded']))
      .toContain('---------- 转发的邮件 ----------');
    const forbidden = await call(store, '/api/forward?key=k1', { as: 'read' }, fake);
    expect(forbidden.answer.status).toBe(403);
    expect(forbidden.json['code']).toBe('readOnly');
    expect((await call(store, '/api/forward?key=absent', {}, fake)).answer.status).toBe(404);
  });

  it('still offers the forward when its files cannot be listed, and says so', async () => {
    const store = seeded();
    for (const attachments of [async () => { throw new Error('mailbox down'); }, async () => undefined]) {
      forgetLive();
      const draft = await call(store, '/api/forward?key=k1', {}, backend({ attachments }));
      expect(draft.answer.status).toBe(200);
      expect(draft.json).toMatchObject({ subject: 'Fwd: subject k1', attachments: [], attachmentsUnavailable: true });
    }
  });

  it('sends a forward as a new conversation, with the original\'s files read from its mailbox, and counts the original dealt with', async () => {
    const store = seeded();
    const fake = backend();
    const { answer, json } = await post(store, '/api/send', {
      forwardOf: 'k1', forwardAttachments: ['3', '2', '3'], to: ['colleague@example.org'], subject: 'Fwd: subject k1',
      text: 'FYI', references: ['<root@x>'], attachments: [{ name: 'note.txt', type: 'text/plain', data: Buffer.from('mine').toString('base64') }],
    }, {}, fake, 'forwarder');
    expect(answer.status).toBe(200);
    expect(json).toMatchObject({ sent: true, messageId: '<sent@x>', attention: 1 });
    const sent = fake.calls.sent[0]!;
    expect(sent).toMatchObject({ to: ['colleague@example.org'], subject: 'Fwd: subject k1', text: 'FYI' });
    expect(sent).not.toHaveProperty('inReplyTo');
    expect(sent).not.toHaveProperty('references');
    expect(sent.attachments!.map((file) => [file.filename, file.contentType, file.content.toString()])).toEqual([
      ['note.txt', 'text/plain', 'mine'], ['photo.png', 'image/png', 'png-bytes'], ['report.pdf', 'application/pdf', 'pdf-bytes'],
    ]);
    // Each part once, from the original's own mailbox, within what the letter may still carry.
    const room = 20 * 1024 * 1024 - 4;
    expect(fake.calls.fetched).toEqual([
      { account: 'me@qq.com', messageId: '<one@x>', partId: '3', limit: room },
      { account: 'me@qq.com', messageId: '<one@x>', partId: '2', limit: room - 'png-bytes'.length },
    ]);
    expect(store.getMail('k1')?.handledAt).toBeTruthy();
    // Passed on, not answered: the mailbox is not told it was answered.
    await new Promise((resolve) => setImmediate(resolve));
    expect(fake.calls.act).toEqual([]);
    const rows = store.listMailActions(5);
    expect(rows.find((row) => row.action === 'send')).toMatchObject({ success: true, account: 'me@qq.com', client: 'forwarder' });
    expect(JSON.stringify(rows)).not.toMatch(/report|photo|colleague/);
  });

  it('leaves from another mailbox when asked, and still reads the files from the one the original is in', async () => {
    process.env.MAIL_ACCOUNT_2 = 'qq|work@qq.com|pw';
    const store = seeded();
    const fake = backend();
    const sentFrom: string[] = [];
    const send = fake.backend.send!;
    fake.backend.send = async (account, mail) => { sentFrom.push(account.username); return send(account, mail); };
    const { answer } = await post(store, '/api/send', {
      forwardOf: 'k1', forwardAttachments: ['2'], account: 'work@qq.com', to: ['colleague@example.org'], subject: 'Fwd', text: 'FYI',
    }, {}, fake);
    expect(answer.status).toBe(200);
    expect(sentFrom).toEqual(['work@qq.com']);
    expect(fake.calls.fetched.map((entry) => entry.account)).toEqual(['me@qq.com']);
    // Without account it leaves from where the original arrived.
    await post(store, '/api/send', { forwardOf: 'k2', to: ['colleague@example.org'], subject: 'Fwd', text: 'FYI' }, {}, fake);
    expect(sentFrom).toEqual(['work@qq.com', 'me@qq.com']);
    expect(fake.calls.sent[1]).not.toHaveProperty('attachments');
  });

  it('sends nothing when one of its files cannot be had, names it, and lets the letter be tried again', async () => {
    const store = seeded();
    const forward = { id: 'forward-0001', forwardOf: 'k1', forwardAttachments: ['3', '2'], to: ['colleague@example.org'], subject: 'Fwd', text: 'FYI' };
    const broken = backend({
      attachment: async (_account, _messageId, partId) => {
        if (partId === '2') throw new Error('connection reset');
        return { metadata: MANIFEST.manifest.items[1]!, content: Buffer.from('png-bytes') };
      },
    });
    const failed = await post(store, '/api/send', forward, {}, broken);
    expect(failed.answer.status).toBe(502);
    expect(failed.json).toMatchObject({ code: 'forward_attachment_unavailable', file: 'report.pdf' });
    expect(String(failed.json['error'])).toMatch(/report\.pdf.*nothing was sent/);
    expect(broken.calls.sent).toEqual([]);
    expect(store.getMail('k1')?.handledAt).toBeNull();
    expect(store.listMailActions(1)[0]).toMatchObject({ action: 'send', success: false, error: 'forward_attachment' });

    const gone = await post(store, '/api/send', { ...forward, id: undefined },
      {}, backend({ attachment: async () => undefined }));
    expect(gone.answer.status).toBe(404);
    expect(gone.json).toMatchObject({ code: 'forward_attachment_unavailable', file: 'photo.png' });
    const tooBig = await post(store, '/api/send', { ...forward, id: undefined }, {}, backend({
      attachment: async () => { throw new AttachmentTooLargeError(10); },
    }));
    expect(tooBig.answer.status).toBe(413);
    expect(tooBig.json).toMatchObject({ code: 'send_too_large', file: 'photo.png' });

    // Nothing left under that name, so the same letter, asked for again, is a real attempt.
    const fine = backend();
    expect((await post(store, '/api/send', forward, {}, fine)).json).toMatchObject({ sent: true });
    expect(fine.calls.sent).toHaveLength(1);
  });

  it('refuses a forward to an address that is not one before reading any of its files', async () => {
    const store = seeded();
    const fake = backend();
    for (const to of [['bob@example'], [], ['Ann <ann@example.org>']]) {
      const refused = await post(store, '/api/send', {
        forwardOf: 'k1', forwardAttachments: ['2', '3'], to, subject: 'Fwd', text: 'FYI',
      }, {}, fake, 'typo');
      expect(refused.answer.status, JSON.stringify(to)).toBe(400);
      expect(refused.json['code']).toBe('send_invalid');
    }
    expect(fake.calls.fetched).toEqual([]);
    expect(fake.calls.sent).toEqual([]);
    expect(store.getMail('k1')?.handledAt).toBeNull();
    // Refused before it was a send, it spent none of this client's: ten real ones still go.
    for (let n = 0; n < 10; n += 1) {
      expect((await post(store, '/api/send', { account: 'me@qq.com', to: ['a@b.co'], subject: 's', text: 't' }, {}, fake, 'typo')).answer.status)
        .toBe(200);
    }
  });

  it('says when the original went to more people than its forward can list', async () => {
    const store = seeded();
    const crowd = Array.from({ length: 50 }, (_, n) => ({ name: '', address: `p${n}@list.example` }));
    const live: LiveMessage = {
      readable: readable({ to: crowd, toTruncated: true, cc: [] }), folder: 'INBOX', flags: { seen: false, flagged: false, answered: false },
    };
    const draft = await call(store, '/api/forward?key=k1', {}, backend({ read: async () => live }));
    const to = String(draft.json['forwarded']).split('\n').find((line) => line.startsWith('To: '))!;
    expect(to.endsWith('p49@list.example, …')).toBe(true);
    expect(String(draft.json['forwarded'])).not.toMatch(/^Cc:/m);
  });

  it('sends a forwarded text file in the character set its bytes are in, and no other label', async () => {
    const store = seeded();
    const gb = Buffer.from([0xc4, 0xe3, 0xba, 0xc3]);
    const notes = { partId: '4', filename: 'notes.txt', contentType: 'text/plain', sizeBytes: 4, inline: false };
    const odd = { partId: '5', filename: 'odd.txt', contentType: 'text/plain', sizeBytes: 3, inline: false };
    const listed = { folder: 'INBOX', manifest: { items: [...MANIFEST.manifest.items, notes, odd], truncated: false } };
    const fake = backend({
      attachments: async () => listed,
      attachment: async (_account, _messageId, partId) => {
        if (partId === '4') return { metadata: notes, content: gb, charset: 'gb18030' };
        // A charset on a file that is not text, or on a text file one that is not a name, is not passed on.
        if (partId === '5') return { metadata: odd, content: Buffer.from('odd'), charset: 'utf-8\r\nX: 1' };
        if (partId === '2') return { metadata: MANIFEST.manifest.items[0]!, content: Buffer.from('pdf'), charset: 'utf-8' };
        return { metadata: MANIFEST.manifest.items[1]!, content: Buffer.from('png'), charset: 'utf-8\r\nX: 1' };
      },
    });
    const { answer } = await post(store, '/api/send', {
      forwardOf: 'k1', forwardAttachments: ['4', '5', '2'], to: ['colleague@example.org'], subject: 'Fwd', text: 'FYI',
    }, {}, fake);
    expect(answer.status).toBe(200);
    expect(fake.calls.sent[0]!.attachments).toEqual([
      { filename: 'notes.txt', content: gb, contentType: 'text/plain', charset: 'gb18030' },
      { filename: 'odd.txt', content: Buffer.from('odd'), contentType: 'text/plain' },
      { filename: 'report.pdf', content: Buffer.from('pdf'), contentType: 'application/pdf' },
    ]);
  });

  it('says what to do when the original cannot be read for its files, without naming a file there is none of', async () => {
    const store = seeded();
    const forward = { forwardOf: 'k1', forwardAttachments: ['2'], to: ['colleague@example.org'], subject: 'Fwd', text: 'FYI' };
    // Moved or deleted in its mailbox: found again and forwarded from there, not tried again.
    const moved = await post(store, '/api/send', forward, {}, backend({ attachments: async () => undefined }));
    expect(moved.answer.status).toBe(404);
    expect(moved.json['code']).toBe('forward_original_gone');
    expect(moved.json).not.toHaveProperty('file');
    // A file it no longer has is the same.
    const missing = await post(store, '/api/send', { ...forward, forwardAttachments: ['9'] });
    expect(missing.answer.status).toBe(404);
    expect(missing.json['code']).toBe('forward_original_gone');
    expect(String(missing.json['error'])).toContain('no longer has attachment 9');
    // A mailbox that failed to answer is tried again.
    const down = await post(store, '/api/send', forward, {}, backend({ attachments: async () => { throw new Error('down'); } }));
    expect(down.answer.status).toBe(502);
    expect(down.json['code']).toBe('forward_original_unavailable');
    expect(down.json).not.toHaveProperty('file');
    vi.useFakeTimers();
    try {
      const waiting = post(store, '/api/send', forward, {}, backend({ attachments: () => new Promise(() => undefined) }));
      await vi.advanceTimersByTimeAsync(26_000);
      const slow = await waiting;
      expect(slow.answer.status).toBe(504);
      expect(slow.json['code']).toBe('forward_original_unavailable');
    } finally {
      vi.useRealTimers();
    }
    // The page words each for what it is, and asks nobody to remove a file it cannot name.
    for (const lang of ['en', 'zh-CN'] as const) {
      expect(STRINGS[lang]['error.forward_original_gone']).toBeTruthy();
      expect(STRINGS[lang]['error.forward_original_unavailable']).toBeTruthy();
    }
    expect(STRINGS.en['error.forward_original_gone']).not.toMatch(/remove it|try again/i);
    expect(STRINGS.en['error.forward_original_unavailable']).not.toMatch(/remove it/i);
  });

  it('counts only an image its body shows as a picture of the body: a PDF or a photo sent inline, as Apple Mail sends them, is a file', async () => {
    const store = seeded();
    const items = [
      // Apple Mail attaches files inline, with a name and no Content-ID.
      { partId: '2', filename: 'Signed contract.pdf', contentType: 'application/pdf', sizeBytes: 900, inline: true },
      { partId: '3', filename: 'IMG_0412.jpeg', contentType: 'image/jpeg', sizeBytes: 900, inline: true },
      // The logo the markup shows, by an id it spells in another case.
      { partId: '4', filename: 'logo.png', contentType: 'image/png', sizeBytes: 90, inline: true, contentId: 'Logo@Vendor' },
      // A picture with a Content-ID the markup never shows, and a document the markup names.
      { partId: '5', filename: 'stamp.png', contentType: 'image/png', sizeBytes: 90, inline: true, contentId: 'stamp' },
      { partId: '6', filename: 'chart.pdf', contentType: 'application/pdf', sizeBytes: 90, inline: true, contentId: 'chart' },
      { partId: '7', filename: 'notes.txt', contentType: 'text/plain', sizeBytes: 90, inline: false },
    ];
    const live: LiveMessage = {
      readable: readable({ bodyCids: ['logo@vendor', 'chart'] }), folder: 'INBOX', flags: { seen: false, flagged: false, answered: false },
    };
    const draft = await call(store, '/api/forward?key=k1', {}, backend({
      read: async () => live, attachments: async () => ({ folder: 'INBOX', manifest: { items, truncated: false } }),
    }));
    expect((draft.json['attachments'] as Array<{ partId: string; inline: boolean }>).map((a) => [a.partId, a.inline])).toEqual([
      ['2', false], ['3', false], ['4', true], ['5', false], ['6', false], ['7', false],
    ]);
    // A message with no markup shows no pictures: everything it carries is a file.
    forgetLive();
    const plain = await call(store, '/api/forward?key=k1', {}, backend({
      attachments: async () => ({ folder: 'INBOX', manifest: { items, truncated: false } }),
      read: async () => ({ ...live, readable: readable({ html: null }) }),
    }));
    expect((plain.json['attachments'] as Array<{ inline: boolean }>).every((a) => !a.inline)).toBe(true);
    // A message too large to have its markup read for the pictures it shows: an inline image with a
    // Content-ID is taken to be one of them, and still nothing else is.
    forgetLive();
    const huge = await call(store, '/api/forward?key=k1', {}, backend({
      attachments: async () => ({ folder: 'INBOX', manifest: { items, truncated: false } }),
      read: async () => ({ ...live, readable: readable({ html: null, htmlOmitted: true }) }),
    }));
    expect((huge.json['attachments'] as Array<{ partId: string; inline: boolean }>).map((a) => [a.partId, a.inline])).toEqual([
      ['2', false], ['3', false], ['4', true], ['5', true], ['6', false], ['7', false],
    ]);
  });

  it('does not offer a part that holds other parts, and will not send one as a file', async () => {
    const store = seeded();
    // A Mac file as Apple Mail once sent it: a named multipart/appledouble around its resource and data forks.
    const items = [
      { partId: '2', filename: 'Quarterly.pdf', contentType: 'multipart/appledouble', sizeBytes: 5000, inline: false },
      { partId: '3', filename: 'notes.txt', contentType: 'text/plain', sizeBytes: 10, inline: false },
    ];
    const fake = backend({ attachments: async () => ({ folder: 'INBOX', manifest: { items, truncated: false } }) });
    const draft = await call(store, '/api/forward?key=k1', {}, fake);
    expect((draft.json['attachments'] as Array<{ partId: string }>).map((a) => a.partId)).toEqual(['3']);
    expect(draft.json['notForwardable']).toEqual([{ partId: '2', filename: 'Quarterly.pdf', contentType: 'multipart/appledouble' }]);
    const refused = await post(store, '/api/send', {
      forwardOf: 'k1', forwardAttachments: ['3', '2'], to: ['colleague@example.org'], subject: 'Fwd', text: 'FYI',
    }, {}, fake);
    expect(refused.answer.status).toBe(422);
    expect(refused.json).toMatchObject({ code: 'forward_attachment_container', file: 'Quarterly.pdf' });
    expect(fake.calls.fetched.map((entry) => entry.partId)).not.toContain('2');
    expect(fake.calls.sent).toEqual([]);
    expect(STRINGS['zh-CN']['error.forward_attachment_container']).toContain('{file}');
  });

  it('does not count a forward to nobody but the owner\'s own mailboxes as dealing with the original', async () => {
    process.env.MAIL_ACCOUNT_2 = 'qq|work@qq.com|pw';
    const store = seeded();
    const fake = backend();
    const before = store.attentionCount();
    // Sent on to be dealt with at work: still to be dealt with, since the copy that arrives there is
    // ruled a forwarded copy and put before nobody.
    const toWork = await post(store, '/api/send', {
      forwardOf: 'k1', to: ['Work@QQ.com'], subject: 'Fwd', text: 'Deal with this at work',
    }, {}, fake);
    expect(toWork.answer.status).toBe(200);
    expect(toWork.json).toMatchObject({ sent: true, handled: false, attention: before });
    expect(store.getMail('k1')?.handledAt).toBeNull();
    // A copy to the mailbox it leaves from comes back as new mail of that mailbox, judged afresh: the
    // original is then passed on, or the queue would hold it twice. So it is with the rule switched off.
    expect((await post(store, '/api/send', {
      forwardOf: 'k1', to: ['work@qq.com'], cc: ['me@qq.com'], subject: 'Fwd', text: 'And to myself',
    }, {}, fake)).json).toMatchObject({ handled: true });
    store.setHandled('k1', false);
    process.env.SUPPRESS_SELF_FORWARDS = 'false';
    expect((await post(store, '/api/send', {
      forwardOf: 'k1', to: ['work@qq.com'], subject: 'Fwd', text: 'Nothing is suppressed',
    }, {}, fake)).json).toMatchObject({ handled: true });
    delete process.env.SUPPRESS_SELF_FORWARDS;
    store.setHandled('k1', false);
    // Anyone else among its recipients, even a blind copy, and it was passed on.
    const passedOn = await post(store, '/api/send', {
      forwardOf: 'k1', to: ['work@qq.com'], bcc: ['colleague@example.org'], subject: 'Fwd', text: 'FYI',
    }, {}, fake);
    expect(passedOn.json).toMatchObject({ sent: true, handled: true, attention: before - 1 });
    expect(store.getMail('k1')?.handledAt).toBeTruthy();
    // An answer always deals with its message; a new message has none to deal with.
    expect((await post(store, '/api/send', { replyTo: 'k3', to: ['me@qq.com'], subject: 'Re', text: 'Noted' }, {}, fake)).json)
      .toMatchObject({ handled: true });
    expect((await post(store, '/api/send', { account: 'me@qq.com', to: ['a@b.co'], subject: 's', text: 't' }, {}, fake)).json)
      .not.toHaveProperty('handled');
  });

  it('refuses what a forward cannot be', async () => {
    const store = seeded();
    const fake = backend();
    const base = { to: ['colleague@example.org'], subject: 'Fwd', text: 'FYI' };
    expect((await post(store, '/api/send', { ...base, forwardOf: 'k1', replyTo: 'k1' }, {}, fake)).answer.status).toBe(400);
    expect((await post(store, '/api/send', { ...base, account: 'me@qq.com', forwardAttachments: ['2'] }, {}, fake)).answer.status).toBe(400);
    expect((await post(store, '/api/send', { ...base, forwardOf: 'k1', forwardAttachments: ['../2'] }, {}, fake)).answer.status).toBe(400);
    expect((await post(store, '/api/send', { ...base, forwardOf: 'k1', forwardAttachments: '2' }, {}, fake)).answer.status).toBe(400);
    expect((await post(store, '/api/send', { ...base, forwardOf: 'absent' }, {}, fake)).answer.status).toBe(404);
    const crowd = Array.from({ length: 21 }, (_, n) => `${n + 1}`);
    const many = await post(store, '/api/send', { ...base, forwardOf: 'k1', forwardAttachments: crowd }, {}, fake);
    expect(many.answer.status).toBe(413);
    expect(many.json['code']).toBe('send_too_large');
    expect(fake.calls.sent).toEqual([]);
    expect(fake.calls.fetched).toEqual([]);
  });
});

describe('asking', () => {
  it('answers with the messages the answer drew on', async () => {
    const store = seeded();
    const fake = backend();
    const { answer, json } = await post(store, '/api/ask', { question: 'what needs me?' }, { as: 'read' }, fake);
    expect(answer.status).toBe(200);
    expect(fake.calls.asked).toEqual(['what needs me?']);
    expect(json).toMatchObject({ answer: 'One thing [1].', considered: 3 });
    expect(json['citations']).toEqual([expect.objectContaining({ n: 1, key: 'k1', row: expect.objectContaining({ subject: 'subject k1' }) })]);
    expect((await post(store, '/api/ask', { question: '   ' }, {}, fake)).answer.status).toBe(400);
    const timeout = await post(store, '/api/ask', { question: 'q' }, {}, backend({ ask: async () => { throw new AssistantError('timeout', 'slow'); } }));
    expect(timeout.answer.status).toBe(504);
    expect((await post(store, '/api/ask', { question: 'q' }, {}, backend({ assistant: () => false }))).answer.status).toBe(503);
  });

  it('stops at a daily budget shared by every session, so a read token cannot spend without limit', async () => {
    process.env.WEB_ASSISTANT_DAILY_LIMIT = '3';
    const store = seeded();
    const fake = backend();
    // Different clients each time: the per-minute window alone would never stop this.
    for (let n = 0; n < 2; n += 1) expect((await post(store, '/api/ask', { question: `q${n}` }, { as: 'read' }, fake)).answer.status).toBe(200);
    expect((await post(store, '/api/draft', { instruction: 'say hello' }, { as: 'write' }, fake)).answer.status).toBe(200);
    const spent = await post(store, '/api/ask', { question: 'one more' }, { as: 'read' }, fake);
    expect(spent.answer.status).toBe(429);
    expect(spent.json['code']).toBe('assistant_daily');
    expect((await post(store, '/api/draft', { instruction: 'again' }, { as: 'write' }, fake)).json['code']).toBe('assistant_daily');
    expect(fake.calls.asked).toHaveLength(2);
    // A request that never reaches the model takes nothing from the budget.
    resetAssistantBudget();
    process.env.WEB_ASSISTANT_DAILY_LIMIT = '1';
    expect((await post(store, '/api/ask', { question: '  ' }, {}, fake)).answer.status).toBe(400);
    expect((await post(store, '/api/ask', { question: 'real' }, {}, fake)).answer.status).toBe(200);
  });
});

describe('what the assistant costs', () => {
  it('asks a new letter or a forward for a line in words of its own, before anything is counted', async () => {
    process.env.WEB_ASSISTANT_DAILY_LIMIT = '1';
    const store = seeded();
    const fake = backend();
    for (let n = 0; n < 3; n += 1) {
      const empty = await post(store, '/api/draft', { instruction: '  ', subject: 'Lunch on Friday' }, { as: 'write' }, fake, 'drafter');
      expect(empty.answer.status).toBe(400);
      expect(empty.json['code']).toBe('draftNeedsLine');
    }
    expect(STRINGS.en['error.draftNeedsLine']).toMatch(/line/);
    expect(STRINGS['zh-CN']['error.draftNeedsLine']).toBeTruthy();
    // None of that was a model call: the one the day allows is still there.
    expect((await post(store, '/api/draft', { instruction: 'say yes', subject: 'Lunch' }, { as: 'write' }, fake, 'drafter')).answer.status).toBe(200);
    expect(fake.calls.drafted).toHaveLength(1);
  });

  it('gives back what a draft refused before the model was asked took from the budgets', async () => {
    process.env.WEB_ASSISTANT_DAILY_LIMIT = '2';
    const store = seeded();
    const refusing = backend({ draft: async () => { throw new AssistantError('refused', 'this message is handled locally and is never sent to the LLM'); } });
    const unreadable = backend({ read: async () => { throw new MailboxUnreachableError('down'); } });
    // More than the twenty a minute one client may ask, and more than the day allows.
    for (let n = 0; n < 12; n += 1) {
      expect((await post(store, '/api/draft', { key: 'k1', instruction: '' }, { as: 'write' }, refusing, 'refused')).json['code']).toBe('assistant_refused');
      forgetLive();
      expect((await post(store, '/api/draft', { key: 'k1', instruction: '' }, { as: 'write' }, unreadable, 'refused')).json['code']).toBe('mailboxUnreachable');
      expect((await post(store, '/api/draft', { key: 'nope', instruction: 'x' }, { as: 'write' }, refusing, 'refused')).answer.status).toBe(404);
    }
    const fake = backend();
    expect((await post(store, '/api/ask', { question: 'what needs me?' }, { as: 'read' }, fake, 'refused')).answer.status).toBe(200);
    expect((await post(store, '/api/draft', { key: 'k1', instruction: '' }, { as: 'write' }, fake, 'refused')).answer.status).toBe(200);
    // The day's two were the two that reached the model.
    expect((await post(store, '/api/ask', { question: 'one more' }, { as: 'read' }, fake, 'refused')).json['code']).toBe('assistant_daily');
  });

  it('counts the day on the server\'s clock, which is when "it resets tomorrow" comes', async () => {
    const zone = process.env.TZ;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      process.env.TZ = 'Asia/Shanghai';
      process.env.WEB_ASSISTANT_DAILY_LIMIT = '1';
      const store = seeded();
      const fake = backend();
      const ask = async (at: string): Promise<number> => {
        vi.setSystemTime(new Date(at));
        return (await post(store, '/api/ask', { question: `at ${at}` }, { as: 'read' }, fake)).answer.status;
      };
      // 07:30 and 07:40 in Shanghai on the 18th: the second is over the day's one.
      expect(await ask('2026-11-17T23:30:00Z')).toBe(200);
      expect(await ask('2026-11-17T23:40:00Z')).toBe(429);
      // 08:05 the same morning: a new UTC date, but the same day here.
      expect(await ask('2026-11-18T00:05:00Z')).toBe(429);
      // Five past midnight on the 19th: tomorrow.
      expect(await ask('2026-11-18T16:05:00Z')).toBe(200);
    } finally {
      vi.useRealTimers();
      if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
    }
  });
});

describe('notifications to a device', () => {
  const keys = (): { p256dh: string; auth: string } => ({
    p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]).toString('base64url'),
    auth: Buffer.alloc(16, 3).toString('base64url'),
  });
  const endpoint = 'https://fcm.googleapis.com/fcm/send/device-one';

  it('remembers a device and what it wants to hear', async () => {
    const store = seeded();
    const key = await call(store, '/api/push/key', { as: 'read' });
    expect(String(key.json['publicKey'])).toMatch(/^[\w-]{80,}$/);
    // The same key on the next visit: a browser subscribes against it.
    expect((await call(store, '/api/push/key')).json['publicKey']).toBe(key.json['publicKey']);

    const saved = await post(store, '/api/push/subscribe', { endpoint, keys: keys(), level: 'critical', codes: false },
      { as: 'read', headers: { origin: 'https://mail.example.org', host: 'mail.example.org' } });
    expect(saved.json).toEqual({ subscribed: true });
    expect(store.getPushSubscription(endpoint)).toMatchObject({
      level: 'critical', codes: false, lang: 'en', origin: 'https://mail.example.org', credential: credentialMark(READ),
    });
    expect((await post(store, '/api/push/state', { endpoint })).json).toEqual({ subscribed: true, level: 'critical', codes: false });
    expect((await post(store, '/api/push/test', { endpoint })).json).toEqual({ result: 'sent' });
    expect((await post(store, '/api/push/unsubscribe', { endpoint })).json).toEqual({ subscribed: false });
    expect((await post(store, '/api/push/state', { endpoint })).json).toEqual({ subscribed: false });
  });

  it('stores only an address on a push service, with keys of the right shape', async () => {
    const store = seeded();
    const elsewhere = await post(store, '/api/push/subscribe', { endpoint: 'https://internal.example/hook', keys: keys() });
    expect(elsewhere.answer.status).toBe(400);
    expect(elsewhere.json['code']).toBe('pushEndpoint');
    const malformed = await post(store, '/api/push/subscribe', { endpoint, keys: { p256dh: 'AAAA', auth: 'AAAA' } });
    expect(malformed.answer.status).toBe(400);
    expect(store.listPushSubscriptions()).toHaveLength(0);
  });

  it('ties a subscription to the token it was made under, so replacing the token ends it', async () => {
    const store = seeded();
    const other = 'https://fcm.googleapis.com/fcm/send/device-two';
    await post(store, '/api/push/subscribe', { endpoint, keys: keys() }, { as: 'read' });
    await post(store, '/api/push/subscribe', { endpoint: other, keys: keys() }, { as: 'write' });
    expect(store.getPushSubscription(other)?.credential).toBe(credentialMark(WRITE));
    // The mark is not the token, and cannot be turned back into it.
    expect(JSON.stringify(store.listPushSubscriptions())).not.toContain(READ);
    expect(credentialMark('')).toBe('');
    // Nothing changed: both stay.
    expect(store.prunePushSubscriptions([credentialMark(READ), credentialMark(WRITE)])).toBe(0);
    // The read token was replaced: the device that subscribed under it stops being told.
    expect(store.prunePushSubscriptions([credentialMark('a-new-read-token'), credentialMark(WRITE)])).toBe(1);
    expect(store.listPushSubscriptions().map((sub) => sub.endpoint)).toEqual([other]);
  });

  it('refuses a new device at the cap instead of pushing a real one out', async () => {
    const store = seeded();
    await post(store, '/api/push/subscribe', { endpoint, keys: keys() }, { as: 'write' });
    for (let n = 0; n < 49; n += 1) {
      const fake = `https://fcm.googleapis.com/fcm/send/flood-${n}`;
      expect((await post(store, '/api/push/subscribe', { endpoint: fake, keys: keys() }, { as: 'read' })).answer.status).toBe(200);
    }
    const over = await post(store, '/api/push/subscribe', { endpoint: 'https://fcm.googleapis.com/fcm/send/flood-49', keys: keys() }, { as: 'read' });
    expect(over.answer.status).toBe(409);
    expect(over.json['code']).toBe('pushFull');
    expect(store.getPushSubscription(endpoint)).toBeDefined();
    // A device already known can still change what it wants to hear.
    expect((await post(store, '/api/push/subscribe', { endpoint, keys: keys(), level: 'critical' }, { as: 'write' })).answer.status).toBe(200);
    expect(store.getPushSubscription(endpoint)?.level).toBe('critical');
  });

  it('lists the devices that are told, and lets the owner end one', async () => {
    const store = seeded();
    const other = 'https://fcm.googleapis.com/fcm/send/device-two';
    await post(store, '/api/push/subscribe', { endpoint, keys: keys(), label: 'iPhone' }, { as: 'write' });
    await post(store, '/api/push/subscribe', { endpoint: other, keys: keys(), label: 'MacIntel' }, { as: 'read' });
    const listed = await post(store, '/api/push/devices', { endpoint }, { as: 'read' });
    const devices = listed.json['devices'] as Array<Record<string, unknown>>;
    expect(devices.map((device) => [device['label'], device['current']])).toEqual([['iPhone', true], ['MacIntel', false]]);
    expect(listed.json['canRemove']).toBe(false);
    // Where pushes go and what encrypts them never leave the server.
    expect(JSON.stringify(listed.json)).not.toContain('fcm.googleapis.com');
    expect(JSON.stringify(listed.json)).not.toContain(keys().auth);

    const id = String(devices[1]!['id']);
    // Only the owner may name a device, and the name stays on it.
    const refusedRename = await post(store, '/api/push/rename', { id, label: 'Old phone' }, { as: 'read' });
    expect(refusedRename.answer.status).toBe(403);
    const renamed = await post(store, '/api/push/rename', { id, label: 'Old phone' }, { as: 'write' });
    expect(renamed.json).toEqual({ renamed: true, label: 'Old phone' });
    expect(store.listPushSubscriptions()[1]!.label).toBe('Old phone');
    const refused = await post(store, '/api/push/remove', { id }, { as: 'read' });
    expect(refused.answer.status).toBe(403);
    expect(store.listPushSubscriptions()).toHaveLength(2);
    const removed = await post(store, '/api/push/remove', { id }, { as: 'write' });
    expect(removed.json).toEqual({ removed: true });
    expect(store.listPushSubscriptions().map((sub) => sub.endpoint)).toEqual([endpoint]);
    expect((await post(store, '/api/push/remove', { id }, { as: 'write' })).answer.status).toBe(404);
    expect((await post(store, '/api/push/devices', {}, { as: 'write' })).json['canRemove']).toBe(true);
  });

  it('can be switched off for the whole server', async () => {
    process.env.WEB_PUSH_ENABLED = 'false';
    const store = seeded();
    expect((await call(store, '/api/push/key')).answer.status).toBe(404);
    expect((await call(store, '/api/summary')).json['session']).toMatchObject({ push: false });
  });
});

describe('the live line', () => {
  it('answers with a stream that greets its listener', async () => {
    const { answer } = await call(seeded(), '/api/events', { as: 'read' });
    expect(answer.status).toBe(200);
    expect(answer.contentType).toContain('text/event-stream');
    expect(answer.cacheControl).toContain('no-store');
    expect(answer.headers?.['x-accel-buffering']).toBe('no');
    const written: string[] = [];
    let close: () => void = () => undefined;
    process.env.STATE_DB_PATH = ':memory:';
    answer.stream?.({ write: (chunk) => { written.push(chunk); }, onClose: (listener) => { close = listener; }, close: () => undefined });
    expect(written.join('')).toContain('event: hello');
    close();
    expect((await call(seeded(), '/api/events', { as: 'none' })).answer.status).toBe(401);
  });

  it('refuses outright when there is no room, rather than holding a silent request open', async () => {
    process.env.STATE_DB_PATH = ':memory:';
    const store = seeded();
    const closers: Array<() => void> = [];
    const open = async (client: string): Promise<WebResponse> => {
      const { answer } = await call(store, '/api/events', { as: 'read' }, backend(), client);
      answer.stream?.({ write: () => undefined, onClose: (listener) => { closers.push(listener); }, close: () => undefined });
      return answer;
    };
    try {
      // One browser may hold a dozen; the thirteenth is told no, with a status a page can act on.
      for (let n = 0; n < 12; n += 1) expect((await open('one-browser')).status).toBe(200);
      const over = await call(store, '/api/events', { as: 'read' }, backend(), 'one-browser');
      expect(over.answer.status).toBe(503);
      expect(over.answer.stream).toBeUndefined();
      expect(over.answer.headers?.['retry-after']).toBe('120');
      // Somebody else is not shut out by it.
      expect((await open('another-browser')).status).toBe(200);
    } finally {
      for (const close of closers) close();
    }
    expect(liveHub.size).toBe(0);
  });
});

describe('the page’s own protection', () => {
  it('runs only the script that carries this response’s nonce, and loads nothing from elsewhere', async () => {
    const { answer } = await call(seeded(), '/');
    const policy = answer.headers?.['content-security-policy'] ?? '';
    const nonce = /script-src 'nonce-([^']+)'/.exec(policy)?.[1];
    expect(nonce).toBeTruthy();
    const page = String(answer.body);
    // Every script tag however it is cased: one written <SCRIPT> runs just the same,
    // and has to be held to the same nonce.
    const scripts = page.match(/<script[^>]*>/gi) ?? [];
    expect(scripts.length).toBeGreaterThan(0);
    for (const tag of scripts) expect(tag).toBe(`<script nonce="${nonce}">`);
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).toContain("connect-src 'self'");
    expect(policy).not.toContain('unsafe-eval');
    expect(answer.headers?.['x-frame-options']).toBe('DENY');
    // A different nonce every time.
    const again = await call(seeded(), '/');
    expect(again.answer.headers?.['content-security-policy']).not.toBe(policy);
  });

  it('never lets a browser guess a content type, on any response', async () => {
    const store = seeded();
    for (const path of ['/', '/api/mail', '/sw.js', '/mail-frame', '/api/nothing']) {
      expect((await call(store, path)).answer.headers?.['x-content-type-options'], path).toBe('nosniff');
    }
  });

  it('keeps mail out of every cache', async () => {
    const store = seeded();
    for (const path of ['/api/mail', '/api/summary', '/api/attention', '/api/digest', '/api/message?id=k1']) {
      expect((await call(store, path)).answer.cacheControl, path).toBe('no-store');
    }
  });

  it('puts no backtick and no interpolation mark in the page script', async () => {
    // The script is assembled from template literals; either would end one early.
    const page = String((await call(seeded(), '/')).answer.body);
    const script = page.slice(page.lastIndexOf('<script'), page.lastIndexOf('</script>'));
    expect(script).not.toContain('`');
    expect(script).not.toContain('${');
  });
});

describe('the conversation and the owner\'s own mail', () => {
  /** A received message in a thread of its own key, as the poll keys one. */
  function threaded(): StateStore {
    const store = seeded();
    store.markSeen('t1', 'me@qq.com', 'Lunch?');
    store.recordOutcome('t1', 'critical', true, {
      messageId: '<lunch@example.org>', threadKey: 'me@qq.com|<lunch@example.org>', sender: 'ann@example.org',
      senderName: 'Ann', summary: 'Ann asks about lunch.', folder: 'INBOX', mailDate: new Date(Date.now() - 3_600_000).toISOString(),
    });
    return store;
  }

  it('stores a reply from the page at once, with its recipients (Bcc too) and its words, in the conversation it answers', async () => {
    const store = threaded();
    const sent = await post(store, '/api/send', {
      replyTo: 't1', to: ['ann@example.org'], bcc: ['boss@qq.com'], subject: 'Re: Lunch?',
      text: 'Thursday works.\n\nOn Mon, Ann <ann@example.org> wrote:\n> Lunch?', references: [],
    });
    expect(sent.answer.status).toBe(200);
    const thread = store.sentInThread('me@qq.com|<lunch@example.org>');
    expect(thread).toHaveLength(1);
    expect(thread[0]).toMatchObject({
      source: 'page', messageId: '<sent@x>', answers: '<lunch@example.org>', text: 'Thursday works.',
      to: [{ name: '', address: 'ann@example.org' }], bcc: [{ name: '', address: 'boss@qq.com' }],
    });
    // The page dealt with the original itself; the poll's copy later neither doubles the row nor deals with it again.
    expect(store.getMail('t1')!.handledAt).not.toBeNull();
    store.setHandled('t1', false);
    // The copy in Sent, as the poll reads it: no Bcc line, and where it is.
    store.recordSent({
      account: 'me@qq.com', messageId: '<sent@x>', threadKey: 'me@qq.com|<lunch@example.org>', answers: '<lunch@example.org>',
      subject: 'Re: Lunch?', fromAddr: 'me@qq.com', to: [{ name: 'Ann', address: 'ann@example.org' }], cc: [], bcc: [],
      date: new Date().toISOString(), text: 'Thursday works.', attachmentCount: 0, attachmentNames: [],
      folder: 'Sent', uid: 12, uidValidity: '4', source: 'poll',
    });
    expect(store.sentCount()).toBe(1);
    expect(store.sentInThread('me@qq.com|<lunch@example.org>')[0]).toMatchObject({
      source: 'page', folder: 'Sent', bcc: [{ name: '', address: 'boss@qq.com' }],
    });
    expect(store.answerFromSent(['me@qq.com'])).toEqual([]);
    expect(store.getMail('t1')!.handledAt).toBeNull();

    const conversation = await call(store, '/api/conversation?key=t1', { as: 'read' });
    expect(conversation.answer.status).toBe(200);
    expect(conversation.answer.cacheControl).toBe('no-store');
    const messages = conversation.json['messages'] as Array<Record<string, unknown>>;
    expect(messages.map((m) => m['direction'])).toEqual(['in', 'out']);
    expect(messages[0]).toMatchObject({ dedupKey: 't1', current: true, summary: 'Ann asks about lunch.' });
    expect(messages[1]).toMatchObject({ excerpt: 'Thursday works.', text: 'Thursday works.', bcc: [{ address: 'boss@qq.com' }] });
  });

  it('stores nothing about what was sent once Sent is switched off, and sends all the same', async () => {
    process.env.SENT_MAIL_ENABLED = 'false';
    const store = threaded();
    const sent = await post(store, '/api/send', { replyTo: 't1', to: ['ann@example.org'], subject: 'Re: Lunch?', text: 'Yes.' });
    expect(sent.answer.status).toBe(200);
    expect(store.sentCount()).toBe(0);
  });

  it('serves the conversation to any session that may read, and nothing to one that may not', async () => {
    const store = threaded();
    expect((await call(store, '/api/conversation?key=t1', { as: 'none' })).answer.status).toBe(401);
    expect((await call(store, '/api/conversation?key=t1', { as: 'write' })).answer.status).toBe(200);
    expect((await call(store, '/api/conversation', { as: 'read' })).answer.status).toBe(400);
    expect((await call(store, '/api/conversation?key=nothing-here', { as: 'read' })).json).toMatchObject({ code: 'notFound' });
    const alone = await call(store, '/api/conversation?key=k1', { as: 'read' });
    expect(alone.json).toMatchObject({ count: 1, omitted: 0 });
  });

  it('suggests addresses to a session that may read, bounded, and nothing for nothing typed', async () => {
    const store = threaded();
    for (let n = 0; n < 25; n += 1) {
      store.recordSent({
        account: 'me@qq.com', messageId: `<s${n}@qq.com>`, threadKey: `me@qq.com|<s${n}@qq.com>`, subject: 's', fromAddr: 'me@qq.com',
        to: [{ name: `Team ${n}`, address: `team${n}@acme.example` }], cc: [], bcc: [], date: new Date().toISOString(), text: '',
        attachmentCount: 0, attachmentNames: [], source: 'poll',
      });
    }
    expect((await call(store, '/api/contacts?q=team', { as: 'none' })).answer.status).toBe(401);
    expect(((await call(store, '/api/contacts?q=team', { as: 'read' })).json['contacts'] as unknown[])).toHaveLength(8);
    expect(((await call(store, '/api/contacts?q=team&limit=100', { as: 'read' })).json['contacts'] as unknown[])).toHaveLength(20);
    expect((await call(store, '/api/contacts?q=%20%20', { as: 'read' })).json).toEqual({ contacts: [] });
    expect((await call(store, '/api/contacts', { as: 'read' })).json).toEqual({ contacts: [] });
  });
});
