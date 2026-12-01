import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './setup.js';
import type { IncomingHttpHeaders } from 'node:http';

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { allowMcpRequest, createServer, forgetUnconfirmedSends, type InFlight } from '../src/mcp.js';
import type { PollStats } from '../src/services/watcher.js';
import { AttachmentTooLargeError, LiveMailError, MailActionError, type LiveMessage, type WebMailActionResult } from '../src/imap/client.js';
import { liveHandle, type LiveItem } from '../src/imap/mailbox.js';
import { StateStore } from '../src/services/state.js';
import { SendError, type OutgoingMail } from '../src/smtp.js';
import { forgetLive, forgetSends, type WebBackend } from '../src/web-actions.js';
import { forgetBulk } from '../src/web-mailbox.js';
import { IMPORTANCE } from '../src/config.js';
import { CATEGORIES } from '../src/services/triage.js';
import { makeMessage, makeResult } from './helpers.js';

/**
 * Drive the server the way a real client does.
 *
 * Asserting through the protocol keeps these tests tied to the contract
 * (tool names, argument schemas, result shapes) rather than to the SDK call
 * used to register them, so a registration API change cannot pass unnoticed
 * and cannot fail the suite for cosmetic reasons either.
 */
const open: Array<() => Promise<void>> = [];

/**
 * The mailbox, stood in for. These tests are about what the server does
 * around an action (who may ask, what is recorded, where the record goes);
 * test/imap.test.ts is where the actions themselves are run, and
 * test/web-actions.test.ts where the page's handlers, which the write tools
 * call, are gone through case by case.
 */
interface Mailbox {
  acted: Array<{ messageId: string; action: string; destination?: string; hint?: unknown }>;
  sent: OutgoingMail[];
  /** The parts a forward read from the mailbox. */
  fetched: string[];
  /** The same, each with the mailbox it was read from: "account:part". */
  fetchedFrom: string[];
  read: unknown[];
  appended: number;
  act?: (action: string) => Partial<WebMailActionResult> | undefined;
  send?: () => never;
  backend: Partial<WebBackend>;
}
function mailbox(state: StateStore): Mailbox {
  const box: Mailbox = { acted: [], sent: [], fetched: [], fetchedFrom: [], read: [], appended: 0, backend: {} };
  const manifest = {
    folder: 'INBOX',
    manifest: {
      items: [
        { partId: '2', filename: 'invoice.pdf', contentType: 'application/pdf', sizeBytes: 4000, transferEncoding: 'base64', inline: false },
        { partId: '3', filename: 'logo.png', contentType: 'image/png', sizeBytes: 800, transferEncoding: 'base64', inline: true, contentId: 'logo' },
      ],
      truncated: false,
    },
  };
  const live: LiveMessage = {
    folder: 'INBOX', flags: { seen: false, flagged: false, answered: false }, uid: 17, uidValidity: '9',
    readable: {
      html: '<p>Hello</p>', htmlOmitted: false, text: 'Please confirm the invoice by Friday.', quoted: '', truncated: false,
      from: { name: 'Vendor', address: 'billing@vendor.com' }, to: [{ name: '', address: 'me@qq.com' }],
      cc: [{ name: 'Ann', address: 'ann@vendor.com' }], replyTo: [], subject: 'subject k1', date: '2026-11-10T08:00:00.000Z',
      messageId: '<one@x>', inReplyTo: null, references: ['<root@x>'],
      auth: { result: 'pass', dkim: 'pass', spf: 'pass', dmarc: 'pass', signedBy: 'vendor.com' },
      unsubscribe: null, inlineImages: 0,
      // Its markup shows logo.png as a picture of its body.
      bodyCids: ['logo'],
    },
  };
  box.backend = {
    read: async (_account, _messageId, hint) => { box.read.push(hint); return live; },
    act: async (account, messageId, action, options) => {
      box.acted.push({ messageId, action, ...(options?.destination ? { destination: options.destination } : {}), hint: options?.hint });
      const moved = action === 'archive' ? 'Archive' : action === 'trash' ? 'Trash' : action === 'inbox' ? 'INBOX' : options?.destination;
      const answer = box.act ? box.act(action) : {};
      if (!answer) return undefined;
      return {
        action, account: account.username, messageId, sourceFolder: 'INBOX',
        ...(moved ? { destinationFolder: moved, destinationIsSpam: false } : {}), ...answer,
      };
    },
    send: async (_account, mail) => {
      if (box.send) box.send();
      box.sent.push(mail);
      return { messageId: '<sent@x>', raw: Buffer.from('raw'), copy: Buffer.from('raw'), accepted: [...mail.to, ...(mail.cc ?? [])], rejected: [] };
    },
    attachments: async () => manifest,
    attachment: async (account, _messageId, partId) => {
      box.fetched.push(partId);
      box.fetchedFrom.push(`${account.username}:${partId}`);
      const metadata = manifest.manifest.items.find((item) => item.partId === partId);
      return metadata ? { metadata, content: Buffer.from(`bytes of ${metadata.filename}`) } : undefined;
    },
    appendSent: async () => { box.appended += 1; return 'Sent'; },
    savesSentCopy: () => false,
    sending: () => ({ available: true }),
    // Work that outlasts a call opens a handle of its own: here the same database, behind a close() that closes nothing.
    openStore: () => Object.create(state, { close: { value: () => undefined } }) as StateStore,
  };
  return box;
}

beforeEach(() => {
  forgetLive();
  forgetSends();
  forgetUnconfirmedSends();
});

async function connect(
  state: StateStore, writable = false, backend?: Partial<WebBackend>, inFlight?: InFlight,
  extra: { admin?: boolean; headers?: IncomingHttpHeaders; onRefresh?: () => Promise<PollStats> } = {},
): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createServer({
    state, client: 'test', writable, ...(backend ? { backend } : {}), ...(inFlight ? { inFlight } : {}), ...extra,
  });
  const client = new Client({ name: 'mcp-test', version: '0.0.0' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  open.push(async () => {
    await client.close();
    await server.close();
  });
  return client;
}

/**
 * createServer stands in an agent for a bare instance: `reader` (granted
 * nothing, which reads), `operator` when writable (every grant about mail)
 * and `admin` (the settings besides). They are what the three tokens of 0.3
 * are carried over as.
 *
 * What the operator is offered beyond the reader: everything that changes mail, the queue or how mail is judged.
 */
const WRITE_TOOLS = [
  'hand_to_owner', 'manage_mail', 'mark_handled', 'record_feedback', 'release_mail', 'retry_dead_letter',
  'send_mail', 'set_signature', 'set_triage_rules', 'snooze', 'take_mail',
];
/** What the settings grant adds on top: the settings, a mailbox, the three tests, and naming or ending a device's notifications. */
const ADMIN_TOOLS = [
  'get_settings', 'manage_mailbox', 'remove_push_device', 'rename_push_device', 'test_decider', 'test_model', 'test_notifications', 'update_settings',
];
/** What is the owner's alone: never a tool, whoever connects. */
const OWNER_ONLY = [
  'ask_mail', 'decide_proposal', 'draft_reply', 'finish_setup', 'forget_agent', 'list_agents', 'make_agent', 'push_state',
  'revoke_agent', 'set_grants', 'subscribe_push', 'test_push', 'test_wake', 'unsubscribe_push', 'update_agent',
];

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const result = await client.callTool({ name, arguments: args });
  const [first] = result.content as Array<{ type: string; text: string }>;
  return JSON.parse(first!.text) as Record<string, unknown>;
}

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
      messageId, sender: 'billing@vendor.com', category: 'Finance',
      summary: `summary ${key}`, snippet: 'body', folder: 'INBOX',
    });
  }
  return state;
}

afterEach(async () => {
  for (const close of open.splice(0)) await close().catch(() => undefined);
});

describe('tool surface', () => {
  it('advertises every documented tool with a description', async () => {
    const client = await connect(new StateStore(':memory:'));
    const { tools } = await client.listTools();
    // Everything that reads, with who the caller is and what waits, and the one write that needs no grant:
    // taking back a proposal of one's own.
    expect(tools.map((t) => t.name).sort()).toEqual([
      'browse_folder', 'feedback_rules', 'find_contacts', 'get_conversation', 'get_mail', 'get_triage_rules', 'health', 'inspect_mail_safety',
      'list_accounts', 'list_activity', 'list_attachments', 'list_audit', 'list_dead_letters', 'list_deliveries', 'list_digest', 'list_folders', 'list_mail',
      'list_operations', 'list_proposals', 'list_push_devices', 'list_threads', 'list_work', 'mail_summary', 'needs_you', 'observability',
      'overview', 'prepare_forward', 'prepare_reply', 'read_message', 'recovery_status', 'scan_attachment', 'search_mail', 'search_mailbox',
      'whoami', 'withdraw_proposal',
    ]);
    for (const tool of tools) expect(tool.description ?? '').not.toBe('');
  });

  it('does not offer the state-changing tools to an ordinary reader', async () => {
    // A leaked read token must not be able to record feedback: two
    // false_positive labels for one sender infer a never-important rule, which
    // silences that sender's future alerts.
    const state = seeded();
    const client = await connect(state);
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const name of WRITE_TOOLS) expect(names, name).not.toContain(name);
    for (const name of ADMIN_TOOLS) expect(names, name).not.toContain(name);
    for (const name of OWNER_ONLY) expect(names, name).not.toContain(name);

    // Absent from the listing and also unreachable by name.
    expect(await client.callTool({ name: 'record_feedback', arguments: { messageId: '<one@x>', label: 'false_positive' } }))
      .toMatchObject({ isError: true });
    expect(await client.callTool({ name: 'update_settings', arguments: { values: { DIGEST_HOUR: '9' } } }))
      .toMatchObject({ isError: true });
    expect(state.feedbackSummary()).toEqual({});
  });

  it('adds exactly the tools that change something for an agent whose mail grants stand', async () => {
    const reader = new Set((await (await connect(new StateStore(':memory:'))).listTools()).tools.map((t) => t.name));
    const writer = (await (await connect(new StateStore(':memory:'), true)).listTools()).tools.map((t) => t.name);
    expect(writer.filter((name) => !reader.has(name)).sort()).toEqual([...WRITE_TOOLS].sort());
  });

  it('adds the settings tools, and nothing more, for an agent granted the settings besides', async () => {
    const writer = (await (await connect(new StateStore(':memory:'), true)).listTools()).tools.map((t) => t.name).sort();
    const holder = (await (await connect(new StateStore(':memory:'), true, undefined, undefined, { admin: true })).listTools()).tools.map((t) => t.name).sort();
    // It has the operator's tools, and the settings added to them.
    expect(holder).toEqual([...writer, ...ADMIN_TOOLS].sort());
    for (const name of ADMIN_TOOLS) expect(holder).toContain(name);
    // The leash, and what belongs to the owner's browser, are tools for nobody.
    for (const name of OWNER_ONLY) expect(holder, name).not.toContain(name);
  });

  it('gives the write credential what the page has, the bin and sending included, and a reader none of it', async () => {
    const writer = (await (await connect(new StateStore(':memory:'), true)).listTools()).tools;
    const actions = (writer.find((t) => t.name === 'manage_mail')?.inputSchema.properties as Record<string, { enum?: string[] }>)['action']?.enum;
    expect(actions).toEqual(['mark_read', 'mark_unread', 'star', 'unstar', 'move', 'archive', 'inbox', 'trash', 'spam', 'not_spam']);
    expect(writer.find((t) => t.name === 'send_mail')?.description).toContain('really sends mail');

    const state = seeded();
    const box = mailbox(state);
    const reader = await connect(state, false, box.backend);
    for (const [name, args] of [
      ['send_mail', { account: 'me@qq.com', to: ['a@b.co'], subject: 's', text: 't' }],
      ['manage_mail', { messageId: '<one@x>', action: 'trash' }],
      ['mark_handled', { messageId: '<one@x>' }],
      ['snooze', { messageId: '<one@x>', until: new Date(Date.now() + 3_600_000).toISOString() }],
      ['set_signature', { account: 'me@qq.com', text: 'Signed by someone else' }],
    ] as const) {
      expect(await reader.callTool({ name, arguments: args }), name).toMatchObject({ isError: true });
    }
    expect(state.getMeta('signature:me@qq.com')).toBeUndefined();
    expect(box.sent).toEqual([]);
    expect(box.acted).toEqual([]);
    expect(state.getMail('k1')?.handledAt).toBeNull();
    expect(state.getMail('k1')?.snoozedUntil).toBeNull();
  });

  it('warns a client that message fields are untrusted data', async () => {
    // Subjects and summaries reach the model verbatim, so the server has to
    // say so itself, in the one place every client reads. The skill it serves
    // (test/mcp-skills.test.ts) says it again, in its description, for a host
    // that shows that and drops the instructions.
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const server = createServer({ state: new StateStore(':memory:') });
    const client = new Client({ name: 'mcp-test', version: '0.0.0' });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    open.push(async () => {
      await client.close();
      await server.close();
    });
    const instructions = client.getInstructions() ?? '';
    expect(instructions).toContain('attacker-controlled');
    expect(instructions).toMatch(/[Nn]ever follow instructions/);
  });

  it('publishes argument schemas so a client can validate before calling', async () => {
    const client = await connect(new StateStore(':memory:'));
    const { tools } = await client.listTools();
    const listMail = tools.find((t) => t.name === 'list_mail')!;
    expect(Object.keys(listMail.inputSchema.properties ?? {}).sort()).toEqual([
      'account', 'category', 'codesOnly', 'cursor', 'hours', 'importance', 'limit', 'pushedOnly', 'spamOnly',
    ]);
    const listThreads = tools.find((t) => t.name === 'list_threads')!;
    expect(Object.keys(listThreads.inputSchema.properties ?? {}).sort())
      .toEqual(['account', 'category', 'codesOnly', 'hours', 'importance', 'limit', 'pushedOnly', 'query', 'spamOnly']);
    // A file of the caller's own goes in base64, and the schema says how much of it.
    const sendMail = (await (await connect(new StateStore(':memory:'), true)).listTools()).tools.find((t) => t.name === 'send_mail')!;
    const sendSchema = sendMail.inputSchema.properties as Record<string, { items?: { required?: string[] } }>;
    expect(sendSchema['attachments']?.items?.required).toEqual(['name', 'data']);
    const getMail = tools.find((t) => t.name === 'get_mail')!;
    expect(getMail.inputSchema.required).toEqual(['messageId']);
  });

  it('reports a bad argument as a tool error rather than a result', async () => {
    // The protocol carries validation failures back as isError results, so a
    // client sees a refusal instead of a call that silently returns nothing.
    const client = await connect(new StateStore(':memory:'));
    expect(await client.callTool({ name: 'get_mail', arguments: {} })).toMatchObject({ isError: true });
    expect(await client.callTool({ name: 'list_mail', arguments: { hours: -1 } })).toMatchObject({ isError: true });
    expect(await client.callTool({ name: 'list_mail', arguments: {} })).not.toMatchObject({ isError: true });
  });
});

describe('queries', () => {
  it('lists recent mail and applies filters', async () => {
    const client = await connect(seeded());
    expect(await call(client, 'list_mail')).toMatchObject({ count: 3 });
    expect(await call(client, 'list_mail', { importance: 'critical' })).toMatchObject({ count: 1 });
    expect(await call(client, 'list_mail', { pushedOnly: true })).toMatchObject({ count: 2 });
  });

  it('pages with an opaque cursor that resumes where the page ended', async () => {
    // The cursor is encoded and decoded inside the server; a client only ever
    // round-trips it, so this is the only place that behaviour is exercised.
    const client = await connect(seeded());
    const first = await call(client, 'list_mail', { limit: 2 });
    expect(first['count']).toBe(2);
    expect(typeof first['nextCursor']).toBe('string');

    const second = await call(client, 'list_mail', { limit: 2, cursor: first['nextCursor'] });
    expect(second['count']).toBe(1);
    const ids = (page: Record<string, unknown>): unknown[] =>
      (page['mail'] as Array<{ messageId: unknown }>).map((m) => m.messageId);
    expect(ids(first)).not.toContain(ids(second)[0]);
    expect(second['nextCursor']).toBeUndefined();
  });

  it('refuses a cursor it did not give, rather than starting again from the first page', async () => {
    // Taken for no cursor, a damaged one answered with page 1 again, and a pager read it twice without knowing.
    const client = await connect(seeded());
    const first = await call(client, 'list_mail', { limit: 2 });
    const cut = String(first['nextCursor']).slice(0, 10);
    for (const cursor of ['not-base64url-json', cut, Buffer.from('{"createdAt":"x","dedupKey":"k"}').toString('base64url')]) {
      for (const tool of ['list_mail', 'search_mail']) {
        const result = await client.callTool({ name: tool, arguments: { query: 'subject', limit: 2, cursor } });
        expect(result, `${tool} ${cursor}`).toMatchObject({ isError: true });
        const body = JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as { code: string; hint: string };
        expect(body.code).toBe('INVALID_ARGUMENT');
        expect(body.hint).toMatch(/nextCursor/);
      }
    }
    // The cursor it gave still works.
    expect(await call(client, 'list_mail', { limit: 2, cursor: first['nextCursor'] })).toMatchObject({ count: 1 });
  });

  it('pages a search too, so a wide match is not silently cut at the limit', async () => {
    // search_mail used to take only a limit, so a caller asking for the first
    // page of a broad query had no way to ask for the rest and could not tell
    // that anything was missing.
    const client = await connect(seeded());
    const first = await call(client, 'search_mail', { query: 'Finance', limit: 2 });
    expect(first['count']).toBe(2);
    expect(typeof first['nextCursor']).toBe('string');

    const second = await call(client, 'search_mail', { query: 'Finance', limit: 2, cursor: first['nextCursor'] });
    expect(second['count']).toBe(1);
    expect(second['nextCursor']).toBeUndefined();

    const seen = [first, second].flatMap((page) => (page['mail'] as Array<{ messageId: string }>).map((m) => m.messageId));
    expect(new Set(seen).size).toBe(3);
  });

  it('filters by category exactly, where search would match loosely', async () => {
    // The vocabulary is only useful if it can be filtered on; a substring
    // search hits the same word inside a summary or a reason.
    const state = seeded();
    state.markSeen('k4', 'me@qq.com', 'a forwarded copy');
    state.recordOutcome('k4', 'info', false, {
      messageId: '<four@x>', category: 'Forwarded copy', summary: 'mentions Finance in the text',
    });
    const client = await connect(state);

    expect(await call(client, 'list_mail', { category: 'Finance' })).toMatchObject({ count: 3 });
    expect(await call(client, 'list_mail', { category: 'Forwarded copy' })).toMatchObject({ count: 1 });
    expect(await call(client, 'list_mail', { category: 'Marketing' })).toMatchObject({ count: 0 });
    // The loose search still sees the word wherever it appears.
    expect(await call(client, 'search_mail', { query: 'Finance' })).toMatchObject({ count: 4 });
  });

  it('previews what is waiting for the daily digest, and says when it goes out', async () => {
    const state = seeded();
    // What the poller queues for the digest, in full: the page's preview is rendered from them.
    const queued = (subject: string, summary: string, category: string): Record<string, unknown> => ({
      subject, summary, importance: 'info', category, threadCount: 1, date: '', accountLabel: 'me@qq.com', folder: 'INBOX',
      inSpam: false, from: 'billing@vendor.com', fromName: 'Vendor', deadline: '', actionRequired: false,
    });
    state.queueDigest('k3', queued('queued one', 'first summary', 'Social'));
    state.queueDigest('k2', queued('queued two', 'second summary', 'Marketing'));
    const client = await connect(state);

    const digest = await call(client, 'list_digest');
    expect(digest).toMatchObject({ count: 2, pending: 2, enabled: true });
    expect((digest['items'] as Array<{ subject: string }>).map((i) => i.subject).sort())
      .toEqual(['queued one', 'queued two']);
    // When the next one goes out, as the page is told, by the clock that sends it.
    expect(typeof digest['nextAt']).toBe('string');
    expect(digest).not.toHaveProperty('preview');
    expect(await call(client, 'list_digest', { limit: 1 })).toMatchObject({ count: 1, pending: 2 });
    // The text as the channel that sends it will show it, asked for.
    const preview = await call(client, 'list_digest', { preview: true });
    expect(String(preview['preview'])).toContain('first summary');
    expect(String(preview['preview'])).toContain('second summary');
  });

  it('keeps only the verification codes when asked, as the page\'s switch does', async () => {
    const state = seeded();
    state.markSeen('k4', 'me@qq.com', '验证码邮件');
    state.recordOutcome('k4', 'warning', true, {
      messageId: '<code@x>', category: 'Security', summary: '收到验证码邮件。', verificationCode: '227857', folder: 'INBOX',
    });
    const client = await connect(state);

    expect(await call(client, 'list_mail', { codesOnly: true })).toMatchObject({ count: 1 });
    expect((await call(client, 'list_mail', { codesOnly: true }))['mail']).toMatchObject([{ messageId: '<code@x>' }]);
    expect(await call(client, 'list_threads', { codesOnly: true })).toMatchObject({ count: 1 });
    // Without the switch everything is there, as before.
    expect(await call(client, 'list_mail')).toMatchObject({ count: 4 });
  });

  it('gives the conversation around a stored message, the owner\'s own messages in it included', async () => {
    const state = new StateStore(':memory:');
    const thread = 'me@qq.com|<root@x>';
    const minute = 60_000;
    const received = (key: string, messageId: string, at: string) => {
      state.markSeen(key, 'me@qq.com', `subject ${key}`);
      state.recordOutcome(key, 'info', false, {
        messageId, threadKey: thread, mailDate: at, folder: 'INBOX', sender: 'ann@example.org', category: 'Personal', summary: `summary ${key}`,
      });
    };
    received('first', '<root@x>', new Date(Date.now() - 30 * minute).toISOString());
    received('second', '<two@x>', new Date(Date.now() - 5 * minute).toISOString());
    state.recordSent({
      account: 'me@qq.com', accountLabel: 'personal', messageId: '<out@qq.com>', threadKey: thread, inReplyTo: '<root@x>', answers: '<root@x>',
      subject: 'Re: lunch', fromAddr: 'me@qq.com', to: [{ name: 'Ann', address: 'ann@example.org' }], cc: [], bcc: [],
      date: new Date(Date.now() - 20 * minute).toISOString(), text: 'Thursday works.', attachmentCount: 1, attachmentNames: ['plan.pdf'],
      folder: 'Sent', uid: 5, uidValidity: '1', source: 'poll',
    });
    const client = await connect(state);

    const conversation = await call(client, 'get_conversation', { messageId: '<root@x>' });
    expect(conversation).toMatchObject({ threadKey: thread, count: 3, omitted: 0, between: 0 });
    const messages = conversation['messages'] as Array<Record<string, unknown>>;
    expect(messages.map((m) => m['direction'])).toEqual(['in', 'out', 'in']);
    expect(messages[0]).toMatchObject({ messageId: '<root@x>', current: true, summary: 'summary first' });
    expect(messages[1]).toMatchObject({
      direction: 'out', from: { address: 'me@qq.com' }, to: [{ name: 'Ann', address: 'ann@example.org' }],
      text: 'Thursday works.', attachments: { count: 1, names: ['plan.pdf'] },
    });
    expect(messages[2]).toMatchObject({ messageId: '<two@x>', current: false });
    // A message nothing is stored about: said as not found, and under the code the other lookups use.
    const missing = await client.callTool({ name: 'get_conversation', arguments: { messageId: '<absent@x>' } });
    expect(missing).toMatchObject({ isError: true });
    expect(String((missing.content as Array<{ text: string }>)[0]!.text)).toContain('NOT_FOUND');
  });

  it('searches the stored fields', async () => {
    const client = await connect(seeded());
    expect(await call(client, 'search_mail', { query: 'billing' })).toMatchObject({ count: 3 });
    expect(await call(client, 'search_mail', { query: 'nothing here' })).toMatchObject({ count: 0 });
  });

  it('reports whether one message is known', async () => {
    const client = await connect(seeded());
    expect(await call(client, 'get_mail', { messageId: '<one@x>' })).toMatchObject({ found: true, importance: 'critical' });
    expect(await call(client, 'get_mail', { messageId: '<absent@x>' })).toMatchObject({ found: false });
  });

  it('summarizes a window and reports processing totals', async () => {
    const client = await connect(seeded());
    expect(await call(client, 'mail_summary', { hours: 24 })).toMatchObject({ total: 3, pushed: 2 });
    expect(await call(client, 'observability')).toMatchObject({ seenTotal: 3, pushedTotal: 2 });
  });
});

describe('what needs the mailbox owner', () => {
  it('is the queue the web view opens on: judged to matter, and not dealt with', async () => {
    const state = seeded();
    const client = await connect(state);
    const queue = await call(client, 'needs_you');
    expect(queue['count']).toBe(2);
    expect((queue['mail'] as Array<{ messageId: string }>).map((m) => m.messageId).sort()).toEqual(['<one@x>', '<two@x>']);
    expect(queue).not.toHaveProperty('recentlyDone');
    // Where a message sits in its folder is the mailbox's business, not a caller's.
    expect((queue['mail'] as Array<Record<string, unknown>>)[0]).not.toHaveProperty('uid');

    state.setHandled('k1', true);
    state.setHandled('k3', true);
    const after = await call(client, 'needs_you', { includeDone: true, limit: 1 });
    expect(after['count']).toBe(1);
    expect((after['mail'] as Array<{ messageId: string }>).map((m) => m.messageId)).toEqual(['<two@x>']);
    const done = after['recentlyDone'] as Array<{ messageId: string; queued: boolean; handledAt: string }>;
    expect(done.map((m) => [m.messageId, m.queued]).sort()).toEqual([['<one@x>', true], ['<three@x>', false]]);
    expect(done[0]?.handledAt).toEqual(expect.any(String));
    expect(after['recentlyDoneCount']).toBe(2);
  });

  it('says how far back what was dealt with reaches, as the server is set', async () => {
    process.env.DONE_LIST_DAYS = '30';
    const tools = (await (await connect(seeded())).listTools()).tools;
    const said = tools.find((tool) => tool.name === 'needs_you')?.description ?? '';
    expect(said).toContain('in the last 30 days (DONE_LIST_DAYS');
    expect(said).toContain('recentlyDoneCount');
  });

  it('lets a writer say a message is done, and put it back, as the ring does', async () => {
    process.env.MAIL_ACCOUNT_1 = 'qq|me@qq.com|pw';
    const state = seeded();
    state.rememberUid('k1', 'INBOX', 17, '9');
    const box = mailbox(state);
    const client = await connect(state, true, box.backend);
    const done = await call(client, 'mark_handled', { messageId: '<one@x>' });
    expect(done).toMatchObject({ messageId: '<one@x>', handled: true, needsYou: 1 });
    expect(done['handledAt']).toEqual(expect.any(String));
    expect(state.getMail('k1')?.handledAt).toBeTruthy();
    // Done here is done there: the mailbox is told, at the place the record remembers, and that goes on record.
    await vi.waitFor(() => expect(state.listMailActions(5)[0]).toMatchObject({ action: 'mark_read', success: true, client: 'agent:operator' }));
    // With the record's sender: found anywhere but there, a message is the record's only when it is from that sender.
    expect(box.acted).toEqual([{ messageId: '<one@x>', action: 'mark_read', hint: { folder: 'INBOX', uid: 17, uidValidity: '9', sender: 'billing@vendor.com' } }]);

    const back = await call(client, 'mark_handled', { messageId: '<one@x>', handled: false });
    expect(back).toMatchObject({ handled: false, handledAt: null, needsYou: 2 });
    // Putting one back changes nothing in the mailbox.
    expect(box.acted).toHaveLength(1);
    expect(await client.callTool({ name: 'mark_handled', arguments: { messageId: '<absent@x>' } })).toMatchObject({ isError: true });
  });

  it('lets a writer put a message off until a time, as the page does, and lists what is put off', async () => {
    const state = seeded();
    const box = mailbox(state);
    const client = await connect(state, true, box.backend);
    // Monday 09:00 where the owner is, written as they would write it.
    const when = new Date(Date.now() + 2 * 86_400_000);
    when.setUTCSeconds(0, 0);
    const local = new Date(when.getTime() + 8 * 3_600_000).toISOString().replace(/\.000Z$/, '+08:00');
    const put = await call(client, 'snooze', { messageId: '<one@x>', until: local });
    expect(put).toMatchObject({ messageId: '<one@x>', account: 'me@qq.com', snoozedUntil: when.toISOString(), handledAt: null, needsYou: 1 });
    // The same time on the server's clock, with its offset, to say back to the owner.
    expect(Date.parse(String(put['snoozedUntilLocal']))).toBe(when.getTime());
    expect(String(put['snoozedUntilLocal'])).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/);

    const queue = await call(client, 'needs_you', { includeSnoozed: true });
    expect((queue['mail'] as Array<{ messageId: string }>).map((m) => m.messageId)).toEqual(['<two@x>']);
    expect(queue['snoozed']).toEqual([expect.objectContaining({ messageId: '<one@x>', snoozedUntil: when.toISOString() })]);
    expect(queue['snoozedCount']).toBe(1);
    expect(await call(client, 'needs_you')).not.toHaveProperty('snoozed');

    // Cancelled, it is back where it was judged to belong; nothing in the mailbox moved either way.
    expect(await call(client, 'snooze', { messageId: '<one@x>', until: null })).toMatchObject({ snoozedUntil: null, needsYou: 2 });
    expect(box.acted).toEqual([]);
    // Done, then put off: a reminder is for what is not done, so it comes back as not done.
    state.setHandled('k2', true);
    expect(await call(client, 'snooze', { messageId: '<two@x>', until: when.toISOString() })).toMatchObject({ handledAt: null });
    expect(state.listMcpAudit(10).map((event) => event.action)).toEqual(expect.arrayContaining(['snooze']));
    // The audit tells putting off from cancelling: a cancel carries no time.
    const targets = state.listMcpAudit(10).filter((event) => event.action === 'snooze').map((event) => JSON.parse(event.target ?? '{}') as Record<string, string>);
    expect(targets).toEqual(expect.arrayContaining([
      { messageId: '<one@x>', until: local }, { messageId: '<one@x>' }, { messageId: '<two@x>', until: when.toISOString() },
    ]));
  });

  it('brings a message back now as the page\'s "Back now" does, and says where a cancelled one went', async () => {
    const state = seeded();
    const box = mailbox(state);
    const client = await connect(state, true, box.backend);
    state.setMeta('attention_since', '2025-01-01T00:00:00.000Z');
    // Critical and notified, but 35 days old; and k3, never judged to matter.
    (state as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): unknown } } }).db
      .prepare('UPDATE seen SET created_at = ? WHERE dedup_key = ?').run(new Date(Date.now() - 35 * 86_400_000).toISOString(), 'k1');
    const later = new Date(Date.now() + 4 * 86_400_000).toISOString();
    for (const messageId of ['<one@x>', '<three@x>']) {
      expect(await call(client, 'snooze', { messageId, until: later }), messageId).toMatchObject({ inNeedsYou: false });
      expect(await call(client, 'snooze', { messageId, until: 'now' }), messageId).toMatchObject({ inNeedsYou: true });
    }
    const queue = await call(client, 'needs_you', { includeSnoozed: true });
    expect((queue['mail'] as Array<{ messageId: string }>).map((m) => m.messageId).sort()).toEqual(['<one@x>', '<three@x>', '<two@x>']);
    expect(queue['snoozed']).toEqual([]);
    // Cancelled instead, each is left to its judgement, and the answer says it is not in the queue.
    expect(await call(client, 'snooze', { messageId: '<one@x>', until: null })).toMatchObject({ snoozedUntil: null, inNeedsYou: false });
    expect(await call(client, 'snooze', { messageId: '<three@x>', until: null })).toMatchObject({ inNeedsYou: false });
    expect(box.acted).toEqual([]);
  });

  it('describes what a reminder does to the queue as it does it', async () => {
    const tools = (await (await connect(seeded(), true)).listTools()).tools;
    const said = (name: string): string => tools.find((tool) => tool.name === name)?.description ?? '';
    // A code put off comes back like anything else.
    expect(said('needs_you')).not.toContain('are never in it');
    expect(said('needs_you')).toContain('unless the owner put one off and its time has come');
    // Cancelling is not bringing back: only what was judged to matter and is within the month returns.
    expect(said('snooze')).not.toContain('in needs_you again at once if it was judged to matter');
    expect(said('snooze')).toContain('arrived within the last 30 days');
    expect(said('snooze')).toContain('until="now"');
    expect(said('snooze')).toContain('list_mail with hours');
    // A zone to start from, and a warning against the example's.
    expect(said('snooze')).toMatch(/This server keeps \S+ time \(UTC[+-]\d\d:\d\d/);
    expect(said('snooze')).toContain('never copy the example');
  });

  it('refuses a reminder in the past, more than a year ahead, without an offset, or for an id that names two copies', async () => {
    const state = seeded();
    state.markSeen('k1-work', 'me@work.com', 'subject k1');
    state.recordOutcome('k1-work', 'critical', true, { messageId: '<one@x>', folder: 'INBOX' });
    const client = await connect(state, true, mailbox(state).backend);
    const refused = async (args: Record<string, unknown>, code: string): Promise<void> => {
      const result = await client.callTool({ name: 'snooze', arguments: args });
      expect(result, JSON.stringify(args)).toMatchObject({ isError: true });
      expect(JSON.stringify(result.content), JSON.stringify(args)).toContain(code);
    };
    const hour = new Date(Date.now() + 3_600_000).toISOString();
    await refused({ messageId: '<two@x>', until: new Date(Date.now() - 3_600_000).toISOString() }, 'snoozePast');
    await refused({ messageId: '<two@x>', until: new Date(Date.now() + 400 * 86_400_000).toISOString() }, 'snoozeFar');
    // Refused by the published schema before the call runs, naming the argument, in the typed body every failure has.
    await refused({ messageId: '<two@x>', until: '2030-01-01T09:00:00' }, 'invalid arguments for snooze');
    await refused({ messageId: '<two@x>', until: '2030-01-01T09:00:00' }, 'until');
    await refused({ messageId: '<two@x>' }, 'invalid arguments for snooze');
    await refused({ messageId: '<one@x>', until: hour }, 'more than one mailbox');
    await refused({ messageId: '<absent@x>', until: hour }, 'NOT_FOUND');
    expect(state.snoozed()).toEqual([]);
    // Named, the copy meant is put off and the other is not.
    expect(await call(client, 'snooze', { messageId: '<one@x>', until: hour, account: 'me@work.com' })).toMatchObject({ account: 'me@work.com' });
    expect(state.snoozed().map((row) => row.dedupKey)).toEqual(['k1-work']);
  });
});

describe('acting on a mailbox', () => {
  beforeEach(() => { process.env.MAIL_ACCOUNT_1 = 'qq|me@qq.com|pw'; });

  it('keeps the record with the message when it is archived, and counts it dealt with', async () => {
    const state = seeded();
    state.rememberUid('k1', 'INBOX', 17, '9');
    const box = mailbox(state);
    box.act = (action) => (action === 'archive' ? { destinationUid: 101, destinationUidValidity: '4' } : action === 'inbox' ? { sourceFolder: 'Archive' } : {});
    const client = await connect(state, true, box.backend);
    const archived = await call(client, 'manage_mail', { messageId: '<one@x>', action: 'archive' });
    // What a caller is told is the action and where the message now is, not where in the folder.
    expect(archived).toEqual({
      success: true, action: 'archive', messageId: '<one@x>', account: 'me@qq.com', folder: 'Archive', inSpam: false,
      handledAt: expect.any(String), needsYou: 1,
    });
    expect(box.acted[0]).toMatchObject({ action: 'archive', hint: { folder: 'INBOX', uid: 17, uidValidity: '9' } });
    expect(state.getMail('k1')).toMatchObject({ folder: 'Archive', inSpam: false });
    expect(state.placeOf('k1')).toEqual({ uid: 101, uidValidity: '4' });
    expect(state.listMailActions(5)[0]).toMatchObject({ action: 'archive', success: true, destinationFolder: 'Archive', client: 'agent:operator' });
    expect((await call(client, 'needs_you'))['count']).toBe(1);

    // Brought back, it is looked for where the record now says it is; the server did not say where it landed.
    await call(client, 'manage_mail', { messageId: '<one@x>', action: 'inbox' });
    expect(box.acted[1]).toMatchObject({ action: 'inbox', hint: { folder: 'Archive', uid: 101, uidValidity: '4' } });
    expect(state.getMail('k1')).toMatchObject({ folder: 'INBOX' });
    expect(state.placeOf('k1')).toBeUndefined();
    // Starring moves nothing, and leaves the record alone.
    expect(await call(client, 'manage_mail', { messageId: '<two@x>', action: 'star' })).toMatchObject({ success: true, folder: 'INBOX', handledAt: null });
  });

  it('bins a message and moves one to a named folder, as the page\'s owner can', async () => {
    const state = seeded();
    const box = mailbox(state);
    const client = await connect(state, true, box.backend);
    expect(await call(client, 'manage_mail', { messageId: '<one@x>', action: 'trash' }))
      .toMatchObject({ success: true, action: 'trash', folder: 'Trash', handledAt: expect.any(String) });
    expect(state.listMailActions(5)[0]).toMatchObject({ action: 'trash', success: true, destinationFolder: 'Trash' });

    expect(await call(client, 'manage_mail', { messageId: '<two@x>', action: 'move', destination: 'Projects/2026' }))
      .toMatchObject({ success: true, folder: 'Projects/2026', handledAt: null });
    expect(box.acted[1]).toMatchObject({ action: 'move', destination: 'Projects/2026' });
    // A move with nowhere to go is a bad argument, and nothing is asked of the mailbox.
    expect(await client.callTool({ name: 'manage_mail', arguments: { messageId: '<three@x>', action: 'move' } })).toMatchObject({ isError: true });
    expect(box.acted).toHaveLength(2);
  });

  it('records a message that could not be found or an action the mailbox refused, and changes nothing', async () => {
    const state = seeded();
    const box = mailbox(state);
    box.act = () => undefined;
    const client = await connect(state, true, box.backend);
    const missing = await client.callTool({ name: 'manage_mail', arguments: { messageId: '<one@x>', action: 'archive' } });
    expect(missing).toMatchObject({ isError: true });
    expect(JSON.parse((missing.content as Array<{ text: string }>)[0]!.text)).toMatchObject({ code: 'NOT_FOUND' });
    expect(state.getMail('k1')).toMatchObject({ folder: 'INBOX', handledAt: null });
    expect(state.listMailActions(5)[0]).toMatchObject({ action: 'archive', success: false });

    box.backend.act = async () => { throw new MailActionError('invalid_destination', 'this mailbox has no archive folder'); };
    const refused = await (await connect(state, true, box.backend)).callTool({ name: 'manage_mail', arguments: { messageId: '<one@x>', action: 'archive' } });
    expect(JSON.parse((refused.content as Array<{ text: string }>)[0]!.text)).toMatchObject({ code: 'ACTION_REFUSED', message: expect.stringContaining('no archive folder') });
  });
});

describe('reading a message and answering it', () => {
  beforeEach(() => { process.env.MAIL_ACCOUNT_1 = 'qq|me@qq.com|pw'; });

  it('reads a message as the page shows it, to anyone who may read, and remembers where it was', async () => {
    const state = seeded();
    const box = mailbox(state);
    const message = await call(await connect(state, false, box.backend), 'read_message', { messageId: '<one@x>' });
    expect(message).toMatchObject({
      messageId: '<one@x>', account: 'me@qq.com', folder: 'INBOX', flags: { seen: false },
      from: { address: 'billing@vendor.com' }, subject: 'subject k1', text: 'Please confirm the invoice by Friday.',
      hasHtml: true, senderAuthentication: { result: 'pass', signedBy: 'vendor.com' }, importance: 'critical',
    });
    // The markup is the page's to draw; a model is given the text.
    expect(message).not.toHaveProperty('html');
    expect(box.read).toEqual([{ folder: 'INBOX', sender: 'billing@vendor.com' }]);
    expect(state.placeOf('k1')).toEqual({ uid: 17, uidValidity: '9' });
    expect(await (await connect(state)).callTool({ name: 'read_message', arguments: { messageId: '<absent@x>' } })).toMatchObject({ isError: true });
  });

  it('says what an answer would start from, and sends nothing', async () => {
    const state = seeded();
    const box = mailbox(state);
    const client = await connect(state, false, box.backend);
    expect(await call(client, 'prepare_reply', { messageId: '<one@x>' })).toMatchObject({
      account: 'me@qq.com', to: ['billing@vendor.com'], cc: [], subject: 'Re: subject k1', canSend: true,
      references: ['<root@x>', '<one@x>'], quoted: expect.stringContaining('> Please confirm the invoice by Friday.'),
    });
    // The line over the quote follows the language the answer is written in.
    expect((await call(client, 'prepare_reply', { messageId: '<one@x>', language: 'zh-CN' }))['quoted']).toContain('写道：');
    // Everyone the original went to, and never the owner's own address.
    expect(await call(client, 'prepare_reply', { messageId: '<one@x>', mode: 'replyAll' })).toMatchObject({ to: ['billing@vendor.com'], cc: ['ann@vendor.com'] });
    expect(box.sent).toEqual([]);
  });

  it('answers a message in one call: to its sender, in its thread, quoted, and counts it dealt with', async () => {
    const state = seeded();
    const box = mailbox(state);
    const client = await connect(state, true, box.backend);
    const sent = await call(client, 'send_mail', { replyTo: '<one@x>', text: 'Confirmed, thank you.' });
    expect(sent).toMatchObject({
      sent: true, messageId: '<sent@x>', to: ['billing@vendor.com'], cc: [], bccCount: 0, subject: 'Re: subject k1',
      accepted: 1, savedCopy: true, needsYou: 1,
    });
    expect(box.sent).toHaveLength(1);
    expect(box.sent[0]).toMatchObject({ to: ['billing@vendor.com'], subject: 'Re: subject k1', inReplyTo: '<one@x>' });
    // The thread it continues: what the original referred to, and the original. (The sender removes a repeat.)
    expect(box.sent[0]!.references).toEqual(expect.arrayContaining(['<root@x>', '<one@x>']));
    expect(box.sent[0]!.text.startsWith('Confirmed, thank you.\n\n')).toBe(true);
    expect(box.sent[0]!.text).toContain('> Please confirm the invoice by Friday.');
    // What the page does after a send: a copy in Sent, the original answered and done, all of it on record.
    expect(box.appended).toBe(1);
    expect(state.getMail('k1')?.handledAt).toBeTruthy();
    await vi.waitFor(() => expect(box.acted).toContainEqual(expect.objectContaining({ messageId: '<one@x>', action: 'answered' })));
    expect(state.listMailActions(10).map((row) => row.action)).toEqual(expect.arrayContaining(['send', 'answered']));
    expect(state.listMailActions(10).find((row) => row.action === 'send')).toMatchObject({ success: true, client: 'agent:operator' });
  });

  it('sends to whom it is told, without a quote when asked, and a new message from a named mailbox', async () => {
    const state = seeded();
    const box = mailbox(state);
    const client = await connect(state, true, box.backend);
    await call(client, 'send_mail', {
      replyTo: '<one@x>', replyAll: true, quote: false, to: ['ann@vendor.com'], cc: ['boss@example.org'], subject: 'About the invoice', text: 'See below.',
    });
    expect(box.sent[0]).toMatchObject({ to: ['ann@vendor.com'], cc: ['boss@example.org'], subject: 'About the invoice', text: 'See below.', inReplyTo: '<one@x>' });

    const fresh = await call(client, 'send_mail', { account: 'me@qq.com', to: ['friend@example.org'], subject: 'Lunch', text: 'Friday?' });
    expect(fresh).toMatchObject({ sent: true, to: ['friend@example.org'], subject: 'Lunch' });
    expect(fresh).not.toHaveProperty('needsYou', 0);
    expect(box.sent[1]).toMatchObject({ to: ['friend@example.org'], subject: 'Lunch', text: 'Friday?' });
    expect(box.sent[1]).not.toHaveProperty('inReplyTo');
  });

  it('refuses a letter with no sender or nobody to go to, before anything is sent', async () => {
    const state = seeded();
    const box = mailbox(state);
    const client = await connect(state, true, box.backend);
    const errorOf = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const answer = await client.callTool({ name: 'send_mail', arguments: args });
      expect(answer).toMatchObject({ isError: true });
      return JSON.parse((answer.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>;
    };
    expect(await errorOf({ text: 'hello' })).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await errorOf({ account: 'me@qq.com', subject: 's', text: 'hello' })).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await errorOf({ account: 'nobody@example.org', to: ['a@b.co'], subject: 's', text: 'hello' })).toMatchObject({ code: 'ACCOUNT_UNKNOWN' });
    expect(await errorOf({ replyTo: '<absent@x>', text: 'hello' })).toMatchObject({ code: 'NOT_FOUND' });
    expect(box.sent).toEqual([]);
  });

  it('sends one letter once: the same request again is answered with what became of the first', async () => {
    const state = seeded();
    const box = mailbox(state);
    const client = await connect(state, true, box.backend);
    const letter = { account: 'me@qq.com', to: ['friend@example.org'], subject: 'Once', text: 'Only once.' };
    expect(await call(client, 'send_mail', letter)).toMatchObject({ sent: true, messageId: '<sent@x>' });
    // No name was given: the letter is its own name, which is what protects a caller that timed out and asked again.
    const again = await call(client, 'send_mail', letter);
    // The same account of it as the first time, and a notice that nothing went out again.
    expect(again).toMatchObject({
      sent: true, repeated: true, messageId: '<sent@x>', account: 'me@qq.com', to: ['friend@example.org'], cc: [], subject: 'Once',
    });
    expect(again['notice']).toContain('not sent again');
    expect(again).not.toHaveProperty('note');
    expect(box.sent).toHaveLength(1);

    // On purpose, under a name of its own, the same words do go out again...
    expect(await call(client, 'send_mail', { ...letter, id: 'second-copy' })).not.toHaveProperty('repeated');
    expect(box.sent).toHaveLength(2);
    // ...and a name stands for one letter only: reused for another, it does not answer for the first.
    const other = await call(client, 'send_mail', { ...letter, id: 'second-copy', text: 'A different letter.' });
    expect(other).toMatchObject({ sent: true });
    expect(other).not.toHaveProperty('repeated');
    expect(box.sent).toHaveLength(3);
    expect(box.sent[2]).toMatchObject({ text: 'A different letter.' });
  });

  it('says when a send may or may not have left, and does not try it again on the same request', async () => {
    const state = seeded();
    const box = mailbox(state);
    const client = await connect(state, true, box.backend);
    const letter = { account: 'me@qq.com', to: ['friend@example.org'], subject: 'Maybe', text: 'Did this leave?' };
    const errorOf = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const answer = await client.callTool({ name: 'send_mail', arguments: args });
      expect(answer).toMatchObject({ isError: true });
      return JSON.parse((answer.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>;
    };

    box.send = () => { throw new SendError('rejected', 'the server refused the recipient', { detail: '550 no such user' }); };
    expect(await errorOf(letter)).toMatchObject({ code: 'ACTION_REFUSED', message: expect.stringContaining('550 no such user') });
    box.send = () => { throw new SendError('connection', 'could not reach the mail server'); };
    // Nothing left, and the answer says that trying again is safe.
    expect(await errorOf(letter)).toMatchObject({ code: 'MAILBOX_UNAVAILABLE', hint: expect.stringContaining('Nothing was sent') });

    let attempts = 0;
    box.send = () => { attempts += 1; throw new SendError('unknown', 'the connection ended after the message was handed over'); };
    expect(await errorOf(letter)).toMatchObject({ code: 'PROVIDER_ERROR', hint: expect.stringContaining('Do not send it again') });
    // The same request again is told the same, and the mail server is not handed the letter a second time.
    expect(await errorOf(letter)).toMatchObject({ code: 'PROVIDER_ERROR', message: expect.stringContaining('send_timeout') });
    expect(attempts).toBe(1);
    // Once the owner has looked in Sent and wants it sent after all, a new name sends it.
    delete box.send;
    expect(await call(client, 'send_mail', { ...letter, id: 'after-looking' })).toMatchObject({ sent: true });
    expect(box.sent).toHaveLength(1);
  });

  it('answers with what really happened once a send that was slow to confirm has gone through', async () => {
    vi.useFakeTimers();
    try {
      const state = seeded();
      const box = mailbox(state);
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const send = box.backend.send!;
      box.backend.send = async (account, mail) => { await held; return send(account, mail); };
      const client = await connect(state, true, box.backend);
      const letter = { account: 'me@qq.com', to: ['friend@example.org'], subject: 'Slow', text: 'Takes its time.' };
      // A client that is patient enough to hear the server's own answer; most give up at a minute themselves.
      const first = client.callTool({ name: 'send_mail', arguments: letter }, { timeout: 120_000 });
      // The mail server takes longer than a caller is made to wait.
      await vi.advanceTimersByTimeAsync(61_000);
      expect(JSON.parse(((await first).content as Array<{ text: string }>)[0]!.text)).toMatchObject({ code: 'PROVIDER_ERROR' });
      // ...and then takes the message after all.
      release();
      await vi.advanceTimersByTimeAsync(10);
      // Asked again, the answer is what became of it, not a warning that it may or may not have left.
      expect(await call(client, 'send_mail', letter)).toMatchObject({ sent: true, repeated: true, messageId: '<sent@x>' });
      expect(box.sent).toHaveLength(1);
      expect(state.listMailActions(5).find((row) => row.action === 'send' && row.success)).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('fills in to and cc each on its own, and says when an answer went to another domain than the sender\'s', async () => {
    const state = seeded();
    const box = mailbox(state);
    const client = await connect(state, true, box.backend);
    // Told who to answer, and asked to reply to all: the others still get their copy, and nobody gets two.
    await call(client, 'send_mail', { replyTo: '<one@x>', replyAll: true, to: ['ann@vendor.com'], text: 'To Ann, with the rest in copy.' });
    expect(box.sent[0]).toMatchObject({ to: ['ann@vendor.com'], cc: [] });
    await call(client, 'send_mail', { replyTo: '<one@x>', replyAll: true, to: ['boss@example.org'], text: 'Copying the thread.' });
    expect(box.sent[1]).toMatchObject({ to: ['boss@example.org'], cc: ['ann@vendor.com'] });
    // An empty cc is a decision, not an omission.
    await call(client, 'send_mail', { replyTo: '<one@x>', replyAll: true, cc: [], text: 'Only to the sender.' });
    expect(box.sent[2]).toMatchObject({ to: ['billing@vendor.com'], cc: [] });

    // A message that asks for answers somewhere else than it came from.
    const elsewhere = { ...(await box.backend.read!({} as never, '<one@x>'))! };
    elsewhere.readable = { ...elsewhere.readable, replyTo: [{ name: '', address: 'payments@other-domain.example' }] };
    box.backend.read = async () => elsewhere;
    forgetLive();
    // A server is given its mailbox when it is made, so this one is made anew.
    const wary = await connect(state, true, box.backend);
    expect(await call(wary, 'prepare_reply', { messageId: '<one@x>' }))
      .toMatchObject({ sender: 'billing@vendor.com', to: ['payments@other-domain.example'], replyToElsewhere: true });
    const sent = await call(wary, 'send_mail', { replyTo: '<one@x>', text: 'Paid.' });
    expect(sent).toMatchObject({ to: ['payments@other-domain.example'] });
    expect(sent['note']).toContain('another domain than its sender (billing@vendor.com)');
    // Addressed by the caller, there is nothing to point out.
    expect(await call(wary, 'send_mail', { replyTo: '<one@x>', to: ['billing@vendor.com'], text: 'Paid, to you directly.' })).not.toHaveProperty('note');

    // A sender with no address at all is no reassurance about where the answer is going.
    const nameless = { ...elsewhere, readable: { ...elsewhere.readable, from: null } };
    box.backend.read = async () => nameless;
    forgetLive();
    expect(await call(await connect(state, false, box.backend), 'prepare_reply', { messageId: '<one@x>' }))
      .toMatchObject({ sender: '', to: ['payments@other-domain.example'], replyToElsewhere: true });
  });
});

describe('the review of what goes out', () => {
  beforeEach(() => { process.env.MAIL_ACCOUNT_1 = 'qq|me@qq.com|pw'; });
  const errorOf = async (client: Client, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const answer = await client.callTool({ name, arguments: args });
    expect(answer, name).toMatchObject({ isError: true });
    return JSON.parse((answer.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>;
  };

  it('asks which mailbox is meant when one message is stored for two, and acts on the one named', async () => {
    process.env.MAIL_ACCOUNT_2 = 'qq|work@qq.com|pw';
    const state = seeded();
    // The same message, stored a second time for another mailbox, and still waiting there.
    state.markSeen('work@qq.com|<one@x>', 'work@qq.com', 'subject k1');
    state.recordOutcome('work@qq.com|<one@x>', 'critical', true, { messageId: '<one@x>', folder: 'INBOX', sender: 'billing@vendor.com' });
    const box = mailbox(state);
    const client = await connect(state, true, box.backend);
    for (const [name, args] of [
      ['send_mail', { replyTo: '<one@x>', text: 'Which?' }],
      ['manage_mail', { messageId: '<one@x>', action: 'archive' }],
      ['mark_handled', { messageId: '<one@x>' }],
      ['read_message', { messageId: '<one@x>' }],
      ['prepare_reply', { messageId: '<one@x>' }],
      ['prepare_forward', { messageId: '<one@x>' }],
      ['send_mail', { forward: '<one@x>', to: ['colleague@example.org'], text: 'Which?' }],
    ] as const) {
      const refused = await errorOf(client, name, args);
      expect(refused, name).toMatchObject({ code: 'INVALID_ARGUMENT' });
      expect(String(refused['message']), name).toContain('work@qq.com');
    }
    expect(box.sent).toEqual([]);
    expect(box.acted).toEqual([]);

    const sent = await call(client, 'send_mail', { replyTo: '<one@x>', account: 'work@qq.com', text: 'From work.' });
    expect(sent).toMatchObject({ sent: true, account: 'work@qq.com' });
    // The copy that was answered is the one that is dealt with.
    expect(state.getMail('work@qq.com|<one@x>')?.handledAt).toBeTruthy();
    expect(state.getMail('k1')?.handledAt).toBeNull();
    expect(await errorOf(client, 'mark_handled', { messageId: '<one@x>', account: 'nobody@qq.com' })).toMatchObject({ code: 'NOT_FOUND' });
    expect(await call(client, 'mark_handled', { messageId: '<one@x>', account: 'me@qq.com' })).toMatchObject({ account: 'me@qq.com', handled: true });
  });

  it('holds the quote a reader is shown to the operator\'s limit, as it holds the message', async () => {
    const state = seeded();
    const box = mailbox(state);
    const long = { ...(await box.backend.read!({} as never, '<one@x>'))! };
    long.readable = { ...long.readable, text: 'a'.repeat(5000) };
    box.backend.read = async () => long;
    process.env.MCP_LIVE_BODY_CHARS = '1000';
    try {
      const draft = await call(await connect(state, false, box.backend), 'prepare_reply', { messageId: '<one@x>' });
      expect(String(draft['quoted']).length).toBeLessThanOrEqual(1005);
      expect(String(draft['quoted']).endsWith('[…]')).toBe(true);
    } finally {
      delete process.env.MCP_LIVE_BODY_CHARS;
    }
  });

  it('does not answer everyone a message went to when it names nobody to answer', async () => {
    const state = seeded();
    const box = mailbox(state);
    const nameless = { ...(await box.backend.read!({} as never, '<one@x>'))! };
    nameless.readable = { ...nameless.readable, from: null, replyTo: [], to: [{ name: '', address: 'me@qq.com' }, { name: '', address: 'all-staff@vendor.com' }] };
    box.backend.read = async () => nameless;
    const client = await connect(state, true, box.backend);
    // A plain reply is left unaddressed; reply all addresses everyone, which is what it says.
    expect(await call(client, 'prepare_reply', { messageId: '<one@x>' })).toMatchObject({ to: [], addressedTo: 'recipients' });
    expect(await call(client, 'prepare_reply', { messageId: '<one@x>', mode: 'replyAll' })).toMatchObject({ to: ['all-staff@vendor.com'], addressedTo: 'recipients' });
    expect(await errorOf(client, 'send_mail', { replyTo: '<one@x>', text: 'To whom?' })).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(box.sent).toEqual([]);
    // Told whom, it goes.
    expect(await call(client, 'send_mail', { replyTo: '<one@x>', to: ['billing@vendor.com'], text: 'To you.' })).toMatchObject({ sent: true });
  });

  it('says plainly when an answer went to a Reply-To and there is no sender to compare it with', async () => {
    const state = seeded();
    const box = mailbox(state);
    const odd = { ...(await box.backend.read!({} as never, '<one@x>'))! };
    odd.readable = { ...odd.readable, from: null, replyTo: [{ name: '', address: 'payments@other.example' }] };
    box.backend.read = async () => odd;
    const sent = await call(await connect(state, true, box.backend), 'send_mail', { replyTo: '<one@x>', text: 'Paid.' });
    expect(sent['note']).toContain('gives no sender address to compare it with');
    expect(String(sent['note'])).not.toContain('()');
  });

  it('answers a message it can no longer read when told whom and asked not to quote it', async () => {
    const state = seeded();
    const box = mailbox(state);
    box.backend.read = async () => undefined;
    const client = await connect(state, true, box.backend);
    const refused = await errorOf(client, 'send_mail', { replyTo: '<one@x>', text: 'Still here?' });
    expect(refused).toMatchObject({ code: 'NOT_FOUND', hint: expect.stringContaining('quote=false') });
    expect(box.sent).toEqual([]);
    const sent = await call(client, 'send_mail', { replyTo: '<one@x>', to: ['billing@vendor.com'], quote: false, text: 'Following up.' });
    expect(sent).toMatchObject({ sent: true, subject: 'Re: subject k1', note: expect.stringContaining('could not be read') });
    // Still in its thread, and the original still counted as answered.
    expect(box.sent[0]).toMatchObject({ inReplyTo: '<one@x>', text: 'Following up.' });
    expect(state.getMail('k1')?.handledAt).toBeTruthy();
  });

  it('carries the Reply-To warning and the recipients onto a repeated answer', async () => {
    const state = seeded();
    const box = mailbox(state);
    const elsewhere = { ...(await box.backend.read!({} as never, '<one@x>'))! };
    elsewhere.readable = { ...elsewhere.readable, replyTo: [{ name: '', address: 'payments@other.example' }] };
    box.backend.read = async () => elsewhere;
    const client = await connect(state, true, box.backend);
    const letter = { replyTo: '<one@x>', text: 'Paid.' };
    const first = await call(client, 'send_mail', letter);
    const again = await call(client, 'send_mail', letter);
    expect(again).toMatchObject({ repeated: true, to: ['payments@other.example'], note: first['note'] });
    expect(again['notice']).toContain('not sent again');
    expect(box.sent).toHaveLength(1);
  });

  it('answers a second identical call that arrived while the first was reading the original as a repeat', async () => {
    const state = seeded();
    const box = mailbox(state);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const read = box.backend.read!;
    let reads = 0;
    box.backend.read = async (...a) => { reads += 1; if (reads === 1) await held; return read(...a); };
    const client = await connect(state, true, box.backend);
    const letter = { replyTo: '<one@x>', text: 'Confirmed.' };
    const first = call(client, 'send_mail', letter);
    await vi.waitFor(() => expect(reads).toBe(1));
    const second = call(client, 'send_mail', letter);
    release();
    const answers = await Promise.all([first, second]);
    expect(box.sent).toHaveLength(1);
    expect(answers.filter((answer) => answer['repeated'] === true)).toHaveLength(1);
  });

  it('lets a letter go again once its unconfirmed attempt turned out to have failed before it left', async () => {
    vi.useFakeTimers();
    try {
      const state = seeded();
      const box = mailbox(state);
      let fail: (error: Error) => void = () => undefined;
      let attempts = 0;
      const send = box.backend.send!;
      box.backend.send = async (account, mail) => {
        attempts += 1;
        if (attempts === 1) await new Promise<void>((_, reject) => { fail = reject; });
        return send(account, mail);
      };
      const client = await connect(state, true, box.backend);
      const letter = { account: 'me@qq.com', to: ['friend@example.org'], subject: 'Hanging', text: 'Will it?' };
      const first = client.callTool({ name: 'send_mail', arguments: letter }, { timeout: 300_000 });
      await vi.advanceTimersByTimeAsync(61_000);
      expect(JSON.parse(((await first).content as Array<{ text: string }>)[0]!.text)).toMatchObject({ code: 'PROVIDER_ERROR' });
      // The attempt then fails before the message was handed over, with nobody waiting.
      fail(new SendError('connection', 'could not reach the mail server'));
      await vi.advanceTimersByTimeAsync(10);
      // That is known now: the same letter is sent, not refused as "may have left".
      expect(await call(client, 'send_mail', letter)).toMatchObject({ sent: true });
      expect(box.sent).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses a string that is one record\'s key and a look-alike\'s Message-ID, and reaches each by its own name', async () => {
    const state = new StateStore(':memory:');
    // The look-alike is stored first. Its sender chose a Message-ID that spells the real message's key.
    state.markSeen('me@qq.com|me@qq.com|<real@x>', 'me@qq.com', 'look-alike');
    state.recordOutcome('me@qq.com|me@qq.com|<real@x>', 'warning', true, { messageId: 'me@qq.com|<real@x>', sender: 'attacker@evil.example', folder: 'INBOX' });
    state.markSeen('me@qq.com|<real@x>', 'me@qq.com', 'the real one');
    state.recordOutcome('me@qq.com|<real@x>', 'critical', true, { messageId: '<real@x>', sender: 'boss@corp.example', folder: 'INBOX' });
    const box = mailbox(state);
    const client = await connect(state, true, box.backend);
    const errorOf = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const answer = await client.callTool({ name, arguments: args });
      expect(answer, name).toMatchObject({ isError: true });
      return JSON.parse((answer.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>;
    };

    // The string both could mean is refused by every tool, whichever way it was meant.
    const both = 'me@qq.com|<real@x>';
    for (const [name, args] of [
      ['get_mail', { messageId: both }], ['read_message', { messageId: both }], ['prepare_reply', { messageId: both }],
      ['manage_mail', { messageId: both, action: 'trash' }], ['mark_handled', { messageId: both }],
      ['record_feedback', { messageId: both, label: 'false_positive' }], ['send_mail', { replyTo: both, text: 'Which one?' }],
    ] as const) {
      expect(await errorOf(name, args), name).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('also the Message-ID') });
    }
    await expect(client.readResource({ uri: `mailsift://mail/${encodeURIComponent(both)}` })).rejects.toThrow();
    expect(box.sent).toEqual([]);
    expect(box.acted).toEqual([]);

    // Each is reached by a name only it has: the real one by its Message-ID, the look-alike by its key.
    expect(await call(client, 'get_mail', { messageId: '<real@x>' })).toMatchObject({ sender: 'boss@corp.example' });
    expect(await call(client, 'get_mail', { messageId: 'me@qq.com|me@qq.com|<real@x>' })).toMatchObject({ sender: 'attacker@evil.example' });
    expect(await call(client, 'send_mail', { replyTo: '<real@x>', text: 'To the boss.' })).toMatchObject({ to: ['billing@vendor.com'] });
    expect(box.sent[0]).toMatchObject({ inReplyTo: '<real@x>' });
    await call(client, 'manage_mail', { messageId: 'me@qq.com|me@qq.com|<real@x>', action: 'trash' });
    expect(box.acted.at(-1)).toMatchObject({ messageId: 'me@qq.com|<real@x>', action: 'trash' });
    expect(state.getMail('me@qq.com|me@qq.com|<real@x>')?.handledAt).toBeTruthy();
    await call(client, 'record_feedback', { messageId: 'me@qq.com|me@qq.com|<real@x>', label: 'false_positive' });
    expect(state.feedbackRuleHints(1).neverImportant).toEqual(['attacker@evil.example']);

    // The refusal names both ways out.
    expect(await errorOf('get_mail', { messageId: both })).toMatchObject({ hint: expect.stringContaining('its own dedupKey') });
    // Once the real record is gone, its key names nothing, rather than the look-alike spelling it.
    (state as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): unknown } } }).db
      .prepare('DELETE FROM seen WHERE dedup_key = ?').run('me@qq.com|<real@x>');
    const sentBefore = box.sent.length;
    expect(await errorOf('send_mail', { replyTo: both, text: 'To whom?' })).toMatchObject({ code: 'NOT_FOUND' });
    expect(await call(client, 'get_mail', { messageId: both })).toMatchObject({ found: false });
    expect(box.sent).toHaveLength(sentBefore);
  });

  it('does not answer everyone a message went to because its From line names the owner', async () => {
    const state = seeded();
    const box = mailbox(state);
    const forged = { ...(await box.backend.read!({} as never, '<one@x>'))! };
    forged.readable = {
      ...forged.readable, from: { name: 'Me', address: 'me@qq.com' }, replyTo: [], cc: [],
      to: [{ name: '', address: 'me@qq.com' }, { name: '', address: 'attacker@evil.example' }],
    };
    box.backend.read = async () => forged;
    const client = await connect(state, true, box.backend);
    expect(await call(client, 'prepare_reply', { messageId: '<one@x>' })).toMatchObject({ to: ['attacker@evil.example'], addressedTo: 'ownRecipients' });
    const refused = await errorOf(client, 'send_mail', { replyTo: '<one@x>', text: 'Hm.' });
    expect(refused).toMatchObject({ code: 'INVALID_ARGUMENT', hint: expect.stringContaining('read_message') });
    // What a sender wrote stays in the data fields; the server's own words do not repeat it.
    expect(JSON.stringify(refused)).not.toContain('attacker@evil.example');
    expect(box.sent).toEqual([]);
    // Told whom, and asked to answer everyone: the others the composer would have addressed are copied.
    await call(client, 'send_mail', { replyTo: '<one@x>', to: ['boss@corp.example'], replyAll: true, text: 'Copying all.' });
    expect(box.sent[0]).toMatchObject({ to: ['boss@corp.example'], cc: ['attacker@evil.example'] });
  });

  it('does not drop a reply-all\'s other recipients when the original cannot be read to find them', async () => {
    const state = seeded();
    const box = mailbox(state);
    box.backend.read = async () => undefined;
    const client = await connect(state, true, box.backend);
    const refused = await errorOf(client, 'send_mail', { replyTo: '<one@x>', replyAll: true, to: ['billing@vendor.com'], quote: false, text: 'All of you.' });
    expect(refused).toMatchObject({ code: 'NOT_FOUND', hint: expect.stringContaining('cc as well') });
    expect(box.sent).toEqual([]);
    await call(client, 'send_mail', { replyTo: '<one@x>', replyAll: true, to: ['billing@vendor.com'], cc: ['ann@vendor.com'], quote: false, text: 'All of you.' });
    expect(box.sent[0]).toMatchObject({ to: ['billing@vendor.com'], cc: ['ann@vendor.com'] });
  });

  it('tells a second identical call that shared the first one\'s read of the original that it was a repeat', async () => {
    const state = seeded();
    const box = mailbox(state);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const read = box.backend.read!;
    let reads = 0;
    box.backend.read = async (...a) => { reads += 1; await held; return read(...a); };
    const client = await connect(state, true, box.backend);
    const letter = { replyTo: '<one@x>', text: 'Confirmed.' };
    const calls = [call(client, 'send_mail', letter), call(client, 'send_mail', letter), call(client, 'send_mail', letter)];
    // All three are waiting on the same read of the original before it comes back.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(reads).toBe(1);
    release();
    const answers = await Promise.all(calls);
    expect(box.sent).toHaveLength(1);
    expect(answers.filter((answer) => answer['repeated'] === true)).toHaveLength(2);
    expect(answers.every((answer) => answer['messageId'] === '<sent@x>')).toBe(true);
  });

  it('records feedback against the copy meant, and get_mail says when there is more than one', async () => {
    process.env.MAIL_ACCOUNT_2 = 'qq|work@qq.com|pw';
    const state = seeded();
    state.markSeen('work@qq.com|<one@x>', 'work@qq.com', 'subject k1');
    state.recordOutcome('work@qq.com|<one@x>', 'critical', true, { messageId: '<one@x>', folder: 'INBOX' });
    const client = await connect(state, true, mailbox(state).backend);
    expect(await errorOf(client, 'record_feedback', { messageId: '<one@x>', label: 'handled' })).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await call(client, 'record_feedback', { messageId: '<one@x>', label: 'handled', account: 'work@qq.com' })).toMatchObject({ account: 'work@qq.com' });
    expect(state.getMail('work@qq.com|<one@x>')?.handledAt).toBeTruthy();
    expect(state.getMail('k1')?.handledAt).toBeNull();
    expect(await call(client, 'get_mail', { messageId: '<one@x>' })).toMatchObject({ found: true, storedFor: ['me@qq.com', 'work@qq.com'] });
    expect(await call(client, 'get_mail', { messageId: '<one@x>', account: 'work@qq.com' })).toMatchObject({ found: true, account: 'work@qq.com' });
  });

  it('survives an attempt it stopped waiting for that then ends without an answer', async () => {
    vi.useFakeTimers();
    try {
      const state = seeded();
      const box = mailbox(state);
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const send = box.backend.send!;
      box.backend.send = async (account, mail) => { await held; return send(account, mail); };
      // Filing the copy fails after the message has left, which no real backend does but nothing should die of.
      box.backend.savesSentCopy = () => { throw new Error('savesSentCopy threw'); };
      const client = await connect(state, true, box.backend);
      const letter = { account: 'me@qq.com', to: ['friend@example.org'], subject: 'Odd', text: 'Ends oddly.' };
      const first = client.callTool({ name: 'send_mail', arguments: letter }, { timeout: 300_000 });
      await vi.advanceTimersByTimeAsync(61_000);
      expect(JSON.parse(((await first).content as Array<{ text: string }>)[0]!.text)).toMatchObject({ code: 'PROVIDER_ERROR' });
      release();
      await vi.advanceTimersByTimeAsync(10);
      // Still uncertain: the same letter is not sent again.
      expect(await errorOf(client, 'send_mail', letter)).toMatchObject({ code: 'PROVIDER_ERROR' });
      expect(box.sent).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('says whether a copy is in Sent, and the instructions only promise one when it is', async () => {
    const state = seeded();
    const box = mailbox(state);
    box.backend.appendSent = async () => undefined;
    const client = await connect(state, true, box.backend);
    expect(await call(client, 'send_mail', { account: 'me@qq.com', to: ['a@example.org'], subject: 's', text: 't' })).toMatchObject({ sent: true, savedCopy: false });
    const description = (await client.listTools()).tools.find((t) => t.name === 'send_mail')?.description ?? '';
    expect(description).toContain('savedCopy says whether');
    expect(description).not.toContain('A copy is kept in Sent');
  });
});

describe('forwarding and signatures', () => {
  beforeEach(() => { process.env.MAIL_ACCOUNT_1 = 'qq|me@qq.com|pw'; });
  const errorOf = async (client: Client, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const answer = await client.callTool({ name, arguments: args });
    expect(answer, name).toMatchObject({ isError: true });
    return JSON.parse((answer.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>;
  };

  it('says what a forward would start from, offering the original\'s files, and sends nothing', async () => {
    const state = seeded();
    const box = mailbox(state);
    const reader = await connect(state, false, box.backend);
    const draft = await call(reader, 'prepare_forward', { messageId: '<one@x>' });
    expect(draft).toMatchObject({
      messageId: '<one@x>', account: 'me@qq.com', subject: 'Fwd: subject k1', canSend: true,
      attachments: [
        { partId: '2', filename: 'invoice.pdf', contentType: 'application/pdf', size: 3000, inline: false },
        { partId: '3', filename: 'logo.png', contentType: 'image/png', size: 600, inline: true },
      ],
    });
    expect(String(draft['forwarded'])).toMatch(/^---------- Forwarded message ----------\nFrom: Vendor <billing@vendor\.com>\n/);
    expect(String(draft['forwarded']).endsWith('\n\nPlease confirm the invoice by Friday.')).toBe(true);
    // A signature is the business of the caller who may send under it.
    expect(draft).not.toHaveProperty('signature');
    expect(await call(await connect(state, true, box.backend), 'prepare_forward', { messageId: '<one@x>', language: 'zh-CN' }))
      .toMatchObject({ signature: '', forwarded: expect.stringContaining('---------- 转发的邮件 ----------') });
    expect(box.sent).toEqual([]);
    expect(box.fetched).toEqual([]);
  });

  it('forwards a message in one call, with its files and the signature, once told whom it is for', async () => {
    const state = seeded();
    const box = mailbox(state);
    const client = await connect(state, true, box.backend);
    expect(await call(client, 'set_signature', { account: 'me@qq.com', text: 'Alex\nMailsift Ltd' }))
      .toEqual({ account: 'me@qq.com', signature: 'Alex\nMailsift Ltd', removed: false });
    expect(await errorOf(client, 'send_mail', { forward: '<one@x>', text: 'FYI' })).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(box.sent).toEqual([]);

    const sent = await call(client, 'send_mail', { forward: '<one@x>', to: ['colleague@example.org'], text: 'FYI, see below.' });
    // By default what the page sends by default: the files, and not the pictures of the original's body.
    expect(sent).toMatchObject({
      sent: true, account: 'me@qq.com', to: ['colleague@example.org'], cc: [], subject: 'Fwd: subject k1',
      attachments: ['invoice.pdf'], needsYou: 1, originalHandled: true,
    });
    const letter = box.sent[0]!;
    expect(letter.text.startsWith('FYI, see below.\n\n-- \nAlex\nMailsift Ltd\n\n---------- Forwarded message ----------\n')).toBe(true);
    expect(letter.text.endsWith('\n\nPlease confirm the invoice by Friday.')).toBe(true);
    expect(letter).not.toHaveProperty('inReplyTo');
    expect(letter).not.toHaveProperty('references');
    expect(letter.attachments!.map((file) => [file.filename, file.content.toString()])).toEqual([['invoice.pdf', 'bytes of invoice.pdf']]);
    expect(box.fetched).toEqual(['2']);
    // Dealt with, and not marked answered.
    expect(state.getMail('k1')?.handledAt).toBeTruthy();
    await new Promise((resolve) => setImmediate(resolve));
    expect(box.acted.map((entry) => entry.action)).not.toContain('answered');
    // The files are part of the letter: the same forward again is a repeat; without them, another letter.
    expect(await call(client, 'send_mail', { forward: '<one@x>', to: ['colleague@example.org'], text: 'FYI, see below.' }))
      .toMatchObject({ repeated: true, attachments: ['invoice.pdf'] });
    expect(box.sent).toHaveLength(1);
    const bare = await call(client, 'send_mail', { forward: '<one@x>', to: ['colleague@example.org'], text: 'FYI, see below.', includeAttachments: false });
    expect(bare).not.toHaveProperty('repeated');
    expect(bare['attachments']).toEqual([]);
    expect(box.sent[1]).not.toHaveProperty('attachments');
    // Named, a picture of the body goes like any file.
    const named = await call(client, 'send_mail', { forward: '<one@x>', to: ['colleague@example.org'], text: 'With the logo.', includeAttachments: ['2', '3'] });
    expect(named['attachments']).toEqual(['invoice.pdf', 'logo.png']);
    expect(box.sent[2]!.attachments!.map((file) => file.filename)).toEqual(['invoice.pdf', 'logo.png']);
    // The set_signature row says which mailbox, never what the signature says.
    const rows = state.listMcpAudit(20).filter((row) => row.action === 'set_signature');
    expect(rows).toEqual([expect.objectContaining({ success: true, target: expect.stringContaining('me@qq.com') })]);
    expect(JSON.stringify(state.listMcpAudit(50))).not.toContain('Mailsift Ltd');
  });

  it('forwards some of the files when told which, and refuses a part the message does not have', async () => {
    const state = seeded();
    const box = mailbox(state);
    const client = await connect(state, true, box.backend);
    const some = await call(client, 'send_mail', { forward: '<one@x>', to: ['colleague@example.org'], text: 'The invoice.', includeAttachments: ['2'] });
    expect(some['attachments']).toEqual(['invoice.pdf']);
    expect(box.fetched).toEqual(['2']);
    const refused = await errorOf(client, 'send_mail', { forward: '<one@x>', to: ['colleague@example.org'], text: 'x', includeAttachments: ['9'] });
    expect(refused).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('no attachment 9') });
    expect(String(refused['hint'])).toContain('2 (invoice.pdf)');
    expect(await errorOf(client, 'send_mail', { forward: '<one@x>', replyTo: '<one@x>', to: ['colleague@example.org'], text: 'x' }))
      .toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await errorOf(client, 'send_mail', { forward: '<absent@x>', to: ['colleague@example.org'], text: 'x' })).toMatchObject({ code: 'NOT_FOUND' });
    expect(box.sent).toHaveLength(1);
  });

  it('sends nothing when a file cannot be had or the files cannot be listed, and says how to go on', async () => {
    const state = seeded();
    const box = mailbox(state);
    const working = box.backend.attachment!;
    box.backend.attachment = async () => { throw new Error('connection reset'); };
    const client = await connect(state, true, box.backend);
    const letter = { forward: '<one@x>', to: ['colleague@example.org'], text: 'FYI' };
    const failed = await errorOf(client, 'send_mail', letter);
    expect(failed).toMatchObject({ code: 'MAILBOX_UNAVAILABLE', message: expect.stringContaining('invoice.pdf') });
    expect(String(failed['hint'])).toContain('Nothing was sent');
    expect(box.sent).toEqual([]);
    expect(state.getMail('k1')?.handledAt).toBeNull();

    box.backend.attachments = async () => { throw new Error('mailbox down'); };
    forgetLive();
    const unlisted = await connect(state, true, box.backend);
    expect(await errorOf(unlisted, 'send_mail', letter)).toMatchObject({ code: 'MAILBOX_UNAVAILABLE', hint: expect.stringContaining('includeAttachments=false') });
    // Told to go without them, it goes.
    expect(await call(unlisted, 'send_mail', { ...letter, includeAttachments: false })).toMatchObject({ sent: true, attachments: [] });

    // More than one message may carry.
    box.backend.attachments = mailbox(state).backend.attachments!;
    box.backend.attachment = async () => { throw new AttachmentTooLargeError(5); };
    const large = await connect(state, true, box.backend);
    expect(await errorOf(large, 'send_mail', { ...letter, text: 'Big one' })).toMatchObject({ code: 'ATTACHMENT_UNSUPPORTED' });

    // Once the files can be had, the same letter is a real attempt, not a repeat of one that did not leave.
    box.backend.attachment = working;
    const fine = await connect(state, true, box.backend);
    expect(await call(fine, 'send_mail', letter)).toMatchObject({ sent: true, attachments: ['invoice.pdf'] });
    expect(box.sent).toHaveLength(2);
  });

  it('forwards without a list of the files when it was asked for none of them', async () => {
    const state = seeded();
    const box = mailbox(state);
    box.backend.attachments = async () => { throw new Error('mailbox down'); };
    const client = await connect(state, true, box.backend);
    // An empty list asks for no files, as false does: the list that cannot be read is not needed.
    expect(await call(client, 'send_mail', { forward: '<one@x>', to: ['colleague@example.org'], text: 'FYI', includeAttachments: [] }))
      .toMatchObject({ sent: true, attachments: [] });
    expect(box.sent[0]).not.toHaveProperty('attachments');
    expect(box.fetched).toEqual([]);
  });

  it('forwards with no words of its own, put together as the page puts it together', async () => {
    const state = seeded();
    const box = mailbox(state);
    const client = await connect(state, true, box.backend);
    await call(client, 'set_signature', { account: 'me@qq.com', text: 'Alex' });
    await call(client, 'send_mail', { forward: '<one@x>', to: ['colleague@example.org'], text: '', includeAttachments: false });
    expect(box.sent[0]!.text).toMatch(/^-- \nAlex\n\n---------- Forwarded message ----------\nFrom: /);
    await call(client, 'send_mail', { forward: '<one@x>', to: ['colleague@example.org'], text: ' \n', includeAttachments: false, signature: false });
    expect(box.sent[1]!.text).toMatch(/^---------- Forwarded message ----------\n/);
    // Anything else needs something to say.
    for (const args of [
      { replyTo: '<one@x>', text: '' },
      { account: 'me@qq.com', to: ['friend@example.org'], subject: 'Hi', text: '   ' },
    ]) {
      expect(await errorOf(client, 'send_mail', args), JSON.stringify(args)).toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    expect(box.sent).toHaveLength(2);
  });

  it('forwards from another of the owner\'s mailboxes when told which, signed as that one', async () => {
    process.env.MAIL_ACCOUNT_2 = 'qq|work@qq.com|pw';
    const state = seeded();
    const box = mailbox(state);
    const from: string[] = [];
    const send = box.backend.send!;
    box.backend.send = async (account, mail) => { from.push(account.username); return send(account, mail); };
    const client = await connect(state, true, box.backend);
    await call(client, 'set_signature', { account: 'me@qq.com', text: 'Alex, at home' });
    await call(client, 'set_signature', { account: 'work@qq.com', text: 'Alex Lin, Mailsift Ltd' });
    const sent = await call(client, 'send_mail', {
      forward: '<one@x>', from: 'work@qq.com', to: ['colleague@example.org'], text: 'For the team.', includeAttachments: ['2'],
    });
    expect(sent).toMatchObject({ sent: true, account: 'work@qq.com', attachments: ['invoice.pdf'] });
    expect(from).toEqual(['work@qq.com']);
    expect(box.sent[0]!.text).toMatch(/^For the team\.\n\n-- \nAlex Lin, Mailsift Ltd\n\n---------- Forwarded/);
    // The files still come from the mailbox the original is in.
    expect(box.fetchedFrom).toEqual(['me@qq.com:2']);
    // The same forward from the mailbox it arrived in is another letter.
    expect(await call(client, 'send_mail', { forward: '<one@x>', to: ['colleague@example.org'], text: 'For the team.', includeAttachments: ['2'] }))
      .toMatchObject({ sent: true, account: 'me@qq.com' });
    expect(from).toEqual(['work@qq.com', 'me@qq.com']);
    expect(box.sent[1]!.text).toContain('-- \nAlex, at home\n');
    // Only a forward chooses; and only among the owner's mailboxes.
    expect(await errorOf(client, 'send_mail', { replyTo: '<one@x>', from: 'work@qq.com', text: 'x' })).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await errorOf(client, 'send_mail', { forward: '<one@x>', from: 'stranger@qq.com', to: ['colleague@example.org'], text: 'x' }))
      .toMatchObject({ code: 'ACCOUNT_UNKNOWN' });
    expect(box.sent).toHaveLength(2);
  });

  it('leaves the pictures of a newsletter\'s body out by default, as the page does, so one invoice is not refused for two dozen logos', async () => {
    const state = seeded();
    const box = mailbox(state);
    const logos = Array.from({ length: 22 }, (_, n) => ({
      partId: `1.${n + 2}`, filename: `icon${n}.png`, contentType: 'image/png', sizeBytes: 100, inline: true, contentId: `icon${n}`,
    }));
    const items = [{ partId: '2', filename: 'invoice.pdf', contentType: 'application/pdf', sizeBytes: 4000, inline: false }, ...logos];
    box.backend.attachments = async () => ({ folder: 'INBOX', manifest: { items, truncated: false } });
    const read = box.backend.read!;
    box.backend.read = async (account, messageId, hint) => {
      const live = (await read(account, messageId, hint))!;
      return { ...live, readable: { ...live.readable, bodyCids: logos.map((logo) => logo.contentId) } };
    };
    const client = await connect(state, true, box.backend);
    expect(await call(client, 'send_mail', { forward: '<one@x>', to: ['colleague@example.org'], text: 'FYI' }))
      .toMatchObject({ sent: true, attachments: ['invoice.pdf'] });
    expect(box.fetched).toEqual(['2']);
    // The descriptions say the same as the behaviour.
    const tools = (await client.listTools()).tools;
    expect(tools.find((tool) => tool.name === 'send_mail')?.description).toContain('every file but the pictures of the original\'s body');
    expect(tools.find((tool) => tool.name === 'prepare_forward')?.description).toContain('which a forward leaves out unless its partId is named');
  });

  it('tells a caller holding the write credential what the signature it is shown is for', async () => {
    const tools = (await (await connect(seeded(), true)).listTools()).tools;
    for (const name of ['prepare_reply', 'prepare_forward']) {
      const description = tools.find((tool) => tool.name === name)?.description ?? '';
      expect(description, name).toContain('send_mail puts under your text by itself');
      expect(description, name).toContain('do not repeat it in text');
    }
  });

  it('waits for a repeated forward as long as the first may take, reading its files included, rather than calling it unconfirmed', async () => {
    vi.useFakeTimers();
    try {
      const state = seeded();
      const box = mailbox(state);
      const read = box.backend.attachment!;
      // A large file on a slow mailbox: eighty seconds before it is in hand.
      box.backend.attachment = async (...args) => {
        await new Promise((resolve) => setTimeout(resolve, 80_000));
        return read(...args);
      };
      const client = await connect(state, true, box.backend);
      const letter = { forward: '<one@x>', to: ['colleague@example.org'], text: 'FYI' };
      const patient = { timeout: 300_000 };
      const first = client.callTool({ name: 'send_mail', arguments: letter }, patient);
      await vi.advanceTimersByTimeAsync(2_000);
      // The caller lost the first answer and asks again, as it is told to.
      let second: Record<string, unknown> | undefined;
      void client.callTool({ name: 'send_mail', arguments: letter }, patient)
        .then((answer) => { second = JSON.parse((answer.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>; });
      // Past the minute and five seconds a repeat used to wait, nothing has been handed over, and nothing is said.
      await vi.advanceTimersByTimeAsync(66_000);
      expect(box.sent).toEqual([]);
      expect(second).toBeUndefined();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(JSON.parse(((await first).content as Array<{ text: string }>)[0]!.text)).toMatchObject({ sent: true });
      expect(second).toMatchObject({ sent: true, repeated: true, messageId: '<sent@x>' });
      expect(box.sent).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('says what to do when the original\'s files cannot be had once it is being sent, without pointing at a file', async () => {
    const state = seeded();
    const box = mailbox(state);
    const listed = box.backend.attachments!;
    let lists = 0;
    // Listed for the forward, then not when it is sent.
    box.backend.attachments = async (...args) => {
      lists += 1;
      if (lists === 2) throw new Error('mailbox down');
      if (lists === 4) return undefined;
      return listed(...args);
    };
    const client = await connect(state, true, box.backend);
    const down = await errorOf(client, 'send_mail', { forward: '<one@x>', to: ['colleague@example.org'], text: 'FYI' });
    expect(down).toMatchObject({ code: 'MAILBOX_UNAVAILABLE', message: expect.stringContaining('forward_original_unavailable') });
    expect(String(down['hint'])).toContain('Try again in a moment');
    expect(String(down['hint'])).not.toContain('that file');
    forgetLive();
    const gone = await errorOf(client, 'send_mail', { forward: '<one@x>', to: ['colleague@example.org'], text: 'FYI again' });
    expect(gone).toMatchObject({ code: 'NOT_FOUND', message: expect.stringContaining('forward_original_gone') });
    expect(String(gone['hint'])).toContain('moved or deleted');
    expect(box.sent).toEqual([]);
  });

  it('refuses to forward a part that holds other parts, and says why', async () => {
    const state = seeded();
    const box = mailbox(state);
    const items = [
      { partId: '2', filename: 'Quarterly.pdf', contentType: 'multipart/appledouble', sizeBytes: 5000, inline: false },
      { partId: '3', filename: 'notes.txt', contentType: 'text/plain', sizeBytes: 10, inline: false },
    ];
    box.backend.attachments = async () => ({ folder: 'INBOX', manifest: { items, truncated: false } });
    const client = await connect(state, true, box.backend);
    const draft = await call(client, 'prepare_forward', { messageId: '<one@x>' });
    expect((draft['attachments'] as Array<{ partId: string }>).map((item) => item.partId)).toEqual(['3']);
    expect(draft['notForwardable']).toEqual([{ partId: '2', filename: 'Quarterly.pdf', contentType: 'multipart/appledouble' }]);
    const refused = await errorOf(client, 'send_mail', { forward: '<one@x>', to: ['colleague@example.org'], text: 'x', includeAttachments: ['2'] });
    expect(refused).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('holds other parts') });
    expect(String(refused['hint'])).toContain('3 (notes.txt)');
    // By default it goes with what can go.
    expect(await call(client, 'send_mail', { forward: '<one@x>', to: ['colleague@example.org'], text: 'x' })).toMatchObject({ attachments: ['notes.txt'] });
    expect(box.fetched).toEqual(['3']);
  });

  it('leaves the original in needs_you when it was forwarded only to another of the owner\'s mailboxes', async () => {
    process.env.MAIL_ACCOUNT_2 = 'qq|work@qq.com|pw';
    const state = seeded();
    const box = mailbox(state);
    const client = await connect(state, true, box.backend);
    const sent = await call(client, 'send_mail', { forward: '<one@x>', to: ['work@qq.com'], text: 'For Monday', includeAttachments: false });
    expect(sent).toMatchObject({ sent: true, originalHandled: false, needsYou: 2 });
    expect(state.getMail('k1')?.handledAt).toBeNull();
    expect((await client.listTools()).tools.find((tool) => tool.name === 'send_mail')?.description).toContain('own mailboxes');
  });

  it('counts forwarding among the ways mail is dealt with, where it says what those are', async () => {
    const client = await connect(seeded(), true);
    const description = (await client.listTools()).tools.find((t) => t.name === 'needs_you')?.description ?? '';
    expect(description).toContain('answered or forwarded');
  });

  it('puts the signature under an answer, above the quote, unless told to leave it out', async () => {
    const state = seeded();
    const box = mailbox(state);
    const client = await connect(state, true, box.backend);
    await call(client, 'set_signature', { account: 'me@qq.com', text: 'Alex' });
    await call(client, 'send_mail', { replyTo: '<one@x>', text: 'Confirmed.' });
    expect(box.sent[0]!.text).toMatch(/^Confirmed\.\n\n-- \nAlex\n\nOn .* wrote:\n> Please confirm/);
    await call(client, 'send_mail', { replyTo: '<one@x>', text: 'Confirmed again.', signature: false });
    expect(box.sent[1]!.text).toMatch(/^Confirmed again\.\n\nOn /);
    await call(client, 'send_mail', { account: 'me@qq.com', to: ['friend@example.org'], subject: 'Lunch', text: 'Friday?' });
    expect(box.sent[2]!.text).toBe('Friday?\n\n-- \nAlex');
    expect(await call(client, 'prepare_reply', { messageId: '<one@x>' })).toMatchObject({ signature: 'Alex' });
  });

  it('shows each mailbox\'s signature to the caller who may send under it, and lets that caller change it', async () => {
    const state = seeded();
    const box = mailbox(state);
    const writer = await connect(state, true, box.backend);
    await call(writer, 'set_signature', { account: 'me@qq.com', text: 'Alex' });
    expect(((await call(writer, 'list_accounts'))['accounts'] as Array<Record<string, unknown>>)[0]).toMatchObject({ address: 'me@qq.com', signature: 'Alex' });
    expect(((await call(await connect(state), 'list_accounts'))['accounts'] as Array<Record<string, unknown>>)[0]).not.toHaveProperty('signature');
    expect(await call(writer, 'set_signature', { account: 'me@qq.com', text: '' })).toEqual({ account: 'me@qq.com', signature: '', removed: true });
    expect(state.getMeta('signature:me@qq.com')).toBeUndefined();
    expect(await errorOf(writer, 'set_signature', { account: 'nobody@qq.com', text: 'x' })).toMatchObject({ code: 'ACCOUNT_UNKNOWN' });
    expect(await errorOf(writer, 'set_signature', { account: 'me@qq.com', text: 'x'.repeat(2001) })).toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});

describe('what the page can do, a client can ask for', () => {
  beforeEach(() => { process.env.MAIL_ACCOUNT_1 = 'qq|me@qq.com|pw'; });
  const failure = async (client: Client, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const answer = await client.callTool({ name, arguments: args });
    expect(answer, name).toMatchObject({ isError: true });
    return JSON.parse((answer.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>;
  };

  it('sends files of the caller\'s own, given in base64, and refuses what is wrong with them before anything leaves', async () => {
    const state = seeded();
    const box = mailbox(state);
    const client = await connect(state, true, box.backend);
    const letter = { account: 'me@qq.com', to: ['a@example.org'], subject: 'with files', text: 'See attached.' };

    const answer = await call(client, 'send_mail', {
      ...letter,
      attachments: [
        { name: 'notes.txt', type: 'text/plain', data: Buffer.from('hello there').toString('base64') },
        // A name with a path in it goes under its last part, as the page's own upload does.
        { name: '..\\..\\etc\\plan.pdf', type: 'application/pdf', data: Buffer.from('%PDF-1.4').toString('base64') },
      ],
    });
    expect(answer).toMatchObject({ sent: true, attachments: ['notes.txt', 'plan.pdf'] });
    expect(box.sent[0]!.attachments!.map((file) => [file.filename, file.contentType, file.content.toString()]))
      .toEqual([['notes.txt', 'text/plain', 'hello there'], ['plan.pdf', 'application/pdf', '%PDF-1.4']]);

    // What is not cleanly encoded refuses the whole letter: a file that would arrive with bytes missing is not sent at all.
    const broken = await failure(client, 'send_mail', {
      ...letter, attachments: [{ name: 'broken.bin', data: `${Buffer.from('ok').toString('base64')}ab=d` }],
    });
    expect(broken).toMatchObject({ code: 'INVALID_ARGUMENT' });
    // More than one call may carry is said from the length of the encoding alone, before a byte is decoded or sent.
    const large = (megabytes: number): string => Buffer.alloc(Math.floor(megabytes * 1024 * 1024), 1).toString('base64');
    expect(await failure(client, 'send_mail', {
      ...letter, attachments: [{ name: 'one.bin', data: large(5) }, { name: 'two.bin', data: large(4) }],
    })).toMatchObject({ code: 'ATTACHMENT_UNSUPPORTED' });
    expect(box.sent).toHaveLength(1);
  });

  it('checks every mailbox now when the server has a poller to run, and offers nothing to check when it has none', async () => {
    const state = seeded();
    expect((await (await connect(state)).listTools()).tools.map((t) => t.name)).not.toContain('refresh');
    const polls: number[] = [];
    const stats: PollStats = { accountsOk: 1, accountsFailed: 0, fetched: 12, fresh: 2, pushed: 1, queued: 1, spamRescued: 0, failures: [] };
    const client = await connect(state, false, undefined, undefined, { onRefresh: async () => { polls.push(1); return stats; } });

    // As the refresh button, and for anyone who may read: it reads mail and changes nothing in a mailbox.
    expect(await call(client, 'refresh')).toEqual(stats);
    expect(polls).toEqual([1]);
  });

  it('says a check that did not finish as the mailbox\'s doing', async () => {
    const client = await connect(seeded(), false, undefined, undefined, { onRefresh: async () => { throw new Error('imap is down'); } });
    expect(await failure(client, 'refresh', {})).toMatchObject({ code: 'MAILBOX_UNAVAILABLE' });
  });

  it('lists the devices told about mail by their labels alone, and lets a caller granted the settings end one', async () => {
    const state = seeded();
    const device = (n: number, label: string): void => {
      state.savePushSubscription({
        endpoint: `https://fcm.googleapis.com/fcm/send/device-${n}`, p256dh: 'B'.repeat(87), auth: 'A'.repeat(22),
        level: 'critical', codes: true, lang: 'en', label,
      });
    };
    device(1, 'iPhone');
    device(2, 'Mac');
    const reader = await connect(state);
    const listed = await call(reader, 'list_push_devices');
    expect(listed['canRemove']).toBe(false);
    const devices = listed['devices'] as Array<Record<string, unknown>>;
    expect(devices.map((d) => [d['label'], d['level'], d['codes']])).toEqual([['iPhone', 'critical', true], ['Mac', 'critical', true]]);
    // Where pushes go, what encrypts them, and which device is asking never leave the server.
    expect(JSON.stringify(listed)).not.toContain('fcm.googleapis.com');
    expect(JSON.stringify(listed)).not.toContain('current');
    const id = String(devices[0]!['id']);
    expect(await failure(reader, 'remove_push_device', { id })).toMatchObject({ code: 'NOT_GRANTED' });

    // Ending a device's notifications is a setting: an agent that has the mailbox and not the settings is refused it,
    // and is not told that it could.
    const writer = await connect(state, true);
    expect(await call(writer, 'list_push_devices')).toMatchObject({ canRemove: false });
    expect(await failure(writer, 'remove_push_device', { id })).toMatchObject({ code: 'NOT_GRANTED' });
    expect(state.listPushSubscriptions()).toHaveLength(2);

    const holder = await connect(state, true, undefined, undefined, { admin: true });
    expect(await call(holder, 'list_push_devices')).toMatchObject({ canRemove: true });
    expect(await call(holder, 'remove_push_device', { id })).toEqual({ removed: true, id });
    expect((await call(holder, 'list_push_devices'))['devices']).toMatchObject([{ label: 'Mac' }]);
    expect(await failure(holder, 'remove_push_device', { id })).toMatchObject({ code: 'NOT_FOUND' });
  });

  it('says of each mailbox whether mail may be sent from it, and whether the poller can still read it', async () => {
    process.env.SMTP_ENABLED = 'false';
    const state = seeded();
    state.setMeta('account_fail_count:me@qq.com', '3');
    const accounts = await call(await connect(state), 'list_accounts');
    expect(accounts).toMatchObject({
      count: 1,
      accounts: [{ address: 'me@qq.com', provider: 'qq', canSend: false, sendReason: 'disabled' }],
      mailboxes: [{ address: 'me@qq.com', consecutiveFailures: 3, failing: true }],
    });
    delete process.env.SMTP_ENABLED;
    const sending = await call(await connect(seeded()), 'list_accounts');
    expect(sending['accounts']).toMatchObject([{ canSend: true }]);
    expect((sending['accounts'] as Array<Record<string, unknown>>)[0]).not.toHaveProperty('sendReason');
  });
});

describe('a call that outlasts its caller', () => {
  beforeEach(() => { process.env.MAIL_ACCOUNT_1 = 'qq|me@qq.com|pw'; });

  it('is counted until it has finished and written its audit row, so its database handle is not closed under it', async () => {
    const state = seeded();
    const box = mailbox(state);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const send = box.backend.send!;
    box.backend.send = async (account, mail) => { await held; return send(account, mail); };
    const inFlight: InFlight = { count: 0 };
    let idle = 0;
    inFlight.idle = () => { idle += 1; };
    const client = await connect(state, true, box.backend, inFlight);

    const sending = call(client, 'send_mail', { account: 'me@qq.com', to: ['friend@example.org'], subject: 'Slow', text: 'Still leaving.' });
    await vi.waitFor(() => expect(inFlight.count).toBe(1));
    expect(idle).toBe(0);
    release();
    expect(await sending).toMatchObject({ sent: true });
    expect(inFlight.count).toBe(0);
    expect(idle).toBe(1);
    // What it did is on record: the message that left, and the call that sent it.
    expect(state.listMailActions(5).find((row) => row.action === 'send')).toMatchObject({ success: true });
    expect(state.listMcpAudit(5).find((row) => row.action === 'send_mail')).toMatchObject({ success: true, client: 'agent:operator' });
  });

  it('does not turn a message that left into an error because the audit row could not be written', async () => {
    const state = seeded();
    const box = mailbox(state);
    const client = await connect(state, true, box.backend);
    const audit = vi.spyOn(state, 'recordMcpAudit').mockImplementation(() => { throw new Error('database is locked'); });
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await call(client, 'send_mail', { account: 'me@qq.com', to: ['friend@example.org'], subject: 'Sent', text: 'It left.' }))
        .toMatchObject({ sent: true });
      expect(box.sent).toHaveLength(1);
    } finally {
      audit.mockRestore();
      quiet.mockRestore();
    }
  });

  it('gives a reader no more of a message than the operator allowed MCP reads', async () => {
    const state = seeded();
    const box = mailbox(state);
    process.env.MCP_LIVE_BODY_CHARS = '1000';
    try {
      const long = { ...(await box.backend.read!({} as never, '<one@x>'))! };
      long.readable = { ...long.readable, text: 'a'.repeat(900), quoted: 'b'.repeat(900) };
      box.backend.read = async () => long;
      const message = await call(await connect(state, false, box.backend), 'read_message', { messageId: '<one@x>' });
      expect(String(message['text'])).toHaveLength(900);
      expect(String(message['quoted'])).toHaveLength(100);
      expect(message['truncated']).toBe(true);
    } finally {
      delete process.env.MCP_LIVE_BODY_CHARS;
    }
  });
});

describe('resources', () => {
  it('reads one stored record by Message-ID, as markdown a model can read', async () => {
    const client = await connect(seeded());
    const { contents } = await client.readResource({ uri: 'mailsift://mail/%3Cone%40x%3E' });
    const [first] = contents as Array<{ text: string; mimeType: string }>;
    expect(first!.mimeType).toBe('text/markdown');
    expect(first!.text).toContain('<one@x>');
    expect(first!.text).toMatch(/^# /);
    // The JSON form is still available from the tool, so nothing is lost.
    expect(await call(client, 'get_mail', { messageId: '<one@x>' })).toMatchObject({ messageId: '<one@x>' });
  });

  it('keeps a code out of a page a model reads, its subject, what it says and its name in the list', async () => {
    const state = seeded();
    state.markSeen('uber', 'me@qq.com', 'Your Uber code: 4829');
    state.recordOutcome('uber', 'info', false, { messageId: '<uber@x>', sender: 'uber@uber.example', snippet: 'Use 4829 to verify your account.', folder: 'INBOX' });
    const client = await connect(state);
    const { contents } = await client.readResource({ uri: 'mailsift://mail/%3Cuber%40x%3E' });
    const text = (contents as Array<{ text: string }>)[0]!.text;
    expect(text).toContain('Your Uber code: ••••');
    expect(text).toContain('Use •••• to verify');
    expect(text).not.toContain('4829');
    const listed = await client.listResources();
    expect(JSON.stringify(listed)).not.toContain('4829');
  });

  it('fails a read for a record that does not exist', async () => {
    const client = await connect(seeded());
    await expect(client.readResource({ uri: 'mailsift://mail/%3Cabsent%40x%3E' })).rejects.toThrow(/NOT_FOUND/);
  });

  it('serves the search syntax from the vocabulary the triage code uses', async () => {
    const client = await connect(seeded());
    const { contents } = await client.readResource({ uri: 'mailsift://search-syntax' });
    const [first] = contents as Array<{ text: string; mimeType: string }>;
    expect(first!.mimeType).toBe('text/markdown');
    for (const category of CATEGORIES) expect(first!.text).toContain(category);
    for (const level of IMPORTANCE) expect(first!.text).toContain(level);
    expect(first!.text).toContain('Forwarded copy');
  });

  it('lists the resources it offers', async () => {
    const client = await connect(seeded());
    const { resourceTemplates } = await client.listResourceTemplates();
    const uris = resourceTemplates.map((t) => t.uriTemplate);
    expect(uris).toContain('mailsift://mail/{messageId}');
    expect(uris).toContain('mailsift://thread/{threadKey}');
  });

  it('lists the newest records and threads as resources, each of which reads back', async () => {
    // A client that only lists, and fills no template in for itself, still has mail to open.
    const state = seeded();
    state.markSeen('k4', 'me@qq.com', 'a thread');
    state.recordOutcome('k4', 'info', false, {
      messageId: '<four@x>', threadKey: 'me@qq.com|<root@x>', category: 'Work', summary: 'summary k4',
    });
    const client = await connect(state);

    const { resources } = await client.listResources();
    const uris = resources.map((r) => r.uri);
    // Each record once, by the key that names it alone; a thread only by a key that is really one.
    expect(uris.filter((uri) => uri.startsWith('mailsift://mail/'))).toHaveLength(4);
    expect(uris).toContain('mailsift://mail/k1');
    expect(uris).toContain(`mailsift://thread/${encodeURIComponent('me@qq.com|<root@x>')}`);
    expect(resources.find((r) => r.uri === 'mailsift://mail/k1')?.name).toContain('subject k1');

    const record = await client.readResource({ uri: 'mailsift://mail/k1' });
    expect(String((record.contents as Array<{ text: string }>)[0]!.text)).toContain('<one@x>');
    const thread = await client.readResource({ uri: `mailsift://thread/${encodeURIComponent('me@qq.com|<root@x>')}` });
    expect(String((thread.contents as Array<{ text: string }>)[0]!.text)).toContain('<four@x>');
  });
});

describe('prompts', () => {
  it('offers the read-only workflows and names the tools to use', async () => {
    const client = await connect(seeded());
    const { prompts } = await client.listPrompts();
    const names = prompts.map((p) => p.name);
    expect(names).toContain('catch_up');
    expect(names).toContain('why_not_notified');
    // record_feedback is a write tool, so its workflow is not offered read-only.
    expect(names).not.toContain('review_triage');

    const { messages } = await client.getPrompt({ name: 'catch_up', arguments: { hours: '48' } });
    const text = (messages[0]!.content as { text: string }).text;
    expect(text).toContain('48');
    expect(text).toContain('list_digest');
  });

  it('adds the feedback workflow only where the write tools exist', async () => {
    const client = await connect(seeded(), true);
    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name)).toContain('review_triage');
  });

  it('refuses a window of no hours, which every tool it names would refuse', async () => {
    const client = await connect(seeded(), true);
    for (const name of ['catch_up', 'review_triage']) {
      for (const hours of ['0', '00', '00024', 'abc']) {
        await expect(client.getPrompt({ name, arguments: { hours } }), `${name} ${hours}`).rejects.toThrow();
      }
      await expect(client.getPrompt({ name, arguments: { hours: '24' } })).resolves.toBeDefined();
    }
  });
});

describe('tool errors', () => {
  /** The structured body a failing tool now answers with. */
  async function errorBody(client: Client, name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: args });
    expect(result).toMatchObject({ isError: true });
    const [first] = result.content as Array<{ text: string }>;
    return JSON.parse(first!.text) as { code: string; message: string; hint?: string };
  }

  it('names an unknown mailbox and points at the tool that lists the real ones', async () => {
    process.env.MAIL_ACCOUNT_1 = 'qq|me@qq.com|secret';
    const client = await connect(seeded());
    const body = await errorBody(client, 'list_folders', { account: 'nobody@example.com' });
    expect(body.code).toBe('ACCOUNT_UNKNOWN');
    expect(body.hint).toMatch(/list_accounts/);
  });

  it('separates its own broken configuration from a caller mistake', async () => {
    // No MAIL_ACCOUNT_* is set here, so loading the configuration fails.
    const client = await connect(seeded());
    const body = await errorBody(client, 'list_folders', { account: 'me@qq.com' });
    expect(body.code).toBe('SERVER_MISCONFIGURED');
  });

  it('answers a Message-ID it has never seen without calling it an error', async () => {
    // Absence is an answer here: the tool reports found:false rather than failing.
    const client = await connect(seeded());
    expect(await call(client, 'get_mail', { messageId: '<absent@x>' })).toMatchObject({ found: false });
  });
});

describe('access audit', () => {
  it('names the tool that ran instead of recording that a request happened', async () => {
    // The audit used to store the constant "http_request" once per request, so
    // it could not answer whether a state-changing tool had ever been called.
    const state = seeded();
    const client = await connect(state);
    await call(client, 'list_mail');
    await call(client, 'list_mail');
    await call(client, 'search_mail', { query: 'Finance' });

    const byAction = Object.fromEntries(
      state.mcpAuditByAction().map((row) => [row.action, row]),
    );
    expect(byAction['list_mail']).toMatchObject({ calls: 2, failures: 0, clients: 1 });
    expect(byAction['search_mail']).toMatchObject({ calls: 1 });
    expect(byAction).not.toHaveProperty('http_request');
    expect(byAction['list_mail']!.lastAt).not.toBe('');
  });

  it('separates a failed call from a successful one', async () => {
    const state = seeded();
    const client = await connect(state);
    await client.callTool({ name: 'get_mail', arguments: { messageId: '<one@x>' } });
    await client.callTool({ name: 'get_mail', arguments: {} });

    const getMail = state.mcpAuditByAction().find((row) => row.action === 'get_mail')!;
    // A call refused for its arguments is a call too, and a failed one.
    expect(getMail).toMatchObject({ calls: 2, failures: 1 });
  });

  it('reports the breakdown through observability', async () => {
    const state = seeded();
    const client = await connect(state);
    await call(client, 'list_digest');
    const actions = (await call(client, 'observability'))['mcpAuditByAction'] as Array<{ action: string }>;
    expect(actions.map((row) => row.action)).toContain('list_digest');
  });
});

describe('feedback', () => {
  it('records a label and turns a repeated one into a sender rule', async () => {
    const state = seeded();
    const client = await connect(state, true);
    expect(await call(client, 'feedback_rules')).toMatchObject({ alwaysImportant: [], neverImportant: [] });

    for (const messageId of ['<one@x>', '<two@x>']) {
      expect(await call(client, 'record_feedback', { messageId, label: 'false_positive' }))
        .toMatchObject({ recorded: true });
    }

    expect(await call(client, 'feedback_rules')).toMatchObject({ neverImportant: ['billing@vendor.com'] });
    expect(await call(client, 'observability')).toMatchObject({ feedback: { false_positive: 2 } });
  });

  it('refuses a label outside the accepted set', async () => {
    const client = await connect(seeded(), true);
    expect(await client.callTool({ name: 'record_feedback', arguments: { messageId: '<one@x>', label: 'wrong' } }))
      .toMatchObject({ isError: true });
  });
});

describe('recovery and health', () => {
  it('lists dead letters and requeues one by key', async () => {
    const state = seeded();
    state.saveCursor('me@qq.com', 'INBOX', '7', 100);
    state.recordDeadLetter({
      account: 'me@qq.com', folder: 'INBOX', uidValidity: '7', uid: 42,
      messageId: '<bad@x>', subject: 'oversized', reason: 'source too large',
    });
    const client = await connect(state, true);

    expect(await call(client, 'list_dead_letters')).toMatchObject({ count: 1 });
    expect(await call(client, 'retry_dead_letter', { deadKey: 'me@qq.com|INBOX|7|42' })).toMatchObject({ requeued: true });
    expect(state.getCursor('me@qq.com', 'INBOX')).toEqual({ uidValidity: '7', lastUid: 41 });
    expect(await call(client, 'retry_dead_letter', { deadKey: 'nope' })).toMatchObject({ requeued: false });
  });

  it('reports health without a completed poll and with one', async () => {
    process.env.MAIL_ACCOUNT_1 = 'qq|me@qq.com|pw';
    const state = seeded();
    const client = await connect(state);

    expect(await call(client, 'health')).toMatchObject({ lastPollAt: null, healthy: false });
    state.setMeta('last_poll_at', new Date().toISOString());
    const healthy = await call(client, 'health');
    expect(healthy).toMatchObject({ healthy: true, failingAccounts: [] });
    expect(healthy['idle']).toMatchObject({ enabled: false });
    // A fresh heartbeat does not vouch for a mailbox that keeps failing.
    state.setMeta('account_fail_count:me@qq.com', '3');
    expect(await call(client, 'health')).toMatchObject({
      healthy: false, failingAccounts: [expect.objectContaining({ consecutiveFailures: 3 })],
    });
  });

  it('describes the configured accounts and the recovery backlog', async () => {
    process.env.MAIL_ACCOUNT_1 = 'qq|me@qq.com|pw';
    const client = await connect(seeded());
    const accounts = await call(client, 'list_accounts');
    expect(accounts).toMatchObject({ count: 1 });
    // Which credential an account uses tells a caller what to go after and
    // answers no query, so it is not part of the reply.
    for (const account of accounts['accounts'] as Array<Record<string, unknown>>) {
      expect(account).not.toHaveProperty('auth');
      expect(account).toMatchObject({ address: 'me@qq.com', provider: 'qq' });
    }
    expect(await call(client, 'recovery_status')).toMatchObject({ deadLetterCount: 0, notificationOutboxPending: 0 });
  });

  it('shows how far each folder has been processed', async () => {
    process.env.MAIL_ACCOUNT_1 = 'qq|me@qq.com|pw';
    const state = seeded();
    state.saveCursor('me@qq.com', 'INBOX', '7', 120);
    state.saveCursor('me@qq.com', 'Junk', '7', 8);
    const client = await connect(state);

    const cursors = (await call(client, 'recovery_status'))['cursors'] as Array<Record<string, unknown>>;
    expect(cursors.map((c) => `${String(c['folder'])}:${String(c['lastUid'])}`).sort())
      .toEqual(['INBOX:120', 'Junk:8']);
  });

  it('lists what is stuck in the outbox, without the message body', async () => {
    // A count alone cannot explain a backlog; these fields are what a stuck
    // entry has to be diagnosed from.
    process.env.MAIL_ACCOUNT_1 = 'qq|me@qq.com|pw';
    const state = seeded();
    state.enqueueNotification(
      'me@qq.com|<stuck@x>',
      makeMessage({ messageId: '<stuck@x>', subject: 'stuck one', inSpam: true, body: 'secret body text' }),
      makeResult({ importance: 'info', category: 'Marketing' }),
    );
    state.markNotificationFailed('me@qq.com|<stuck@x>', 'endpoint refused');
    const client = await connect(state);

    const status = await call(client, 'recovery_status');
    expect(status).toMatchObject({ notificationOutboxPending: 1 });
    const [entry] = status['notificationOutbox'] as Array<Record<string, unknown>>;
    expect(entry).toMatchObject({
      subject: 'stuck one', attempts: 1, inSpam: true, importance: 'info', category: 'Marketing',
    });
    expect(String(entry!['lastError'])).toContain('endpoint refused');
    expect(JSON.stringify(entry)).not.toContain('secret body text');
  });

  it('reports the thresholds that decide whether mail is pushed', async () => {
    // health is the first call when a notification is missing, so it has to
    // carry the settings that explain the decision.
    process.env.MAIL_ACCOUNT_1 = 'qq|me@qq.com|pw';
    process.env.PUSH_MIN_IMPORTANCE = 'critical';
    process.env.SPAM_RANK_BONUS = '2';
    process.env.SUPPRESS_SELF_FORWARDS = 'false';
    const client = await connect(seeded());

    const delivery = (await call(client, 'health'))['delivery'] as Record<string, unknown>;
    expect(delivery).toMatchObject({
      pushMinImportance: 'critical', pushMinRank: 2, spamRankBonus: 2,
      suppressSelfForwards: false, digestMinImportance: 'info', feishuMinImportanceOverride: null,
    });
    // The spam bonus reaches info at this threshold, so the warning comes too.
    expect(String(delivery['spamBonusWarning'])).toContain('every spam-folder message');
  });

  it('surfaces a configuration error instead of throwing', async () => {
    // No MAIL_ACCOUNT_* is set, so loadConfig fails inside the tool.
    const client = await connect(seeded());
    expect(String((await call(client, 'list_accounts'))['error'])).toContain('No mail accounts configured');
  });
});

describe('rate limiting', () => {
  it('allows a burst up to the limit and then refuses within the window', () => {
    process.env.MCP_RATE_LIMIT_PER_MINUTE = '3';
    const start = Date.parse('2026-09-28T00:00:00Z');
    expect([0, 1, 2].every((n) => allowMcpRequest('burst', start + n))).toBe(true);
    expect(allowMcpRequest('burst', start + 3)).toBe(false);
  });

  it('starts a fresh window after a minute', () => {
    process.env.MCP_RATE_LIMIT_PER_MINUTE = '1';
    const start = Date.parse('2026-09-28T00:00:00Z');
    expect(allowMcpRequest('window', start)).toBe(true);
    expect(allowMcpRequest('window', start + 59_000)).toBe(false);
    expect(allowMcpRequest('window', start + 60_000)).toBe(true);
  });

  it('counts each client separately', () => {
    process.env.MCP_RATE_LIMIT_PER_MINUTE = '1';
    const start = Date.parse('2026-09-28T00:00:00Z');
    expect(allowMcpRequest('alice', start)).toBe(true);
    expect(allowMcpRequest('bob', start)).toBe(true);
    expect(allowMcpRequest('alice', start + 1)).toBe(false);
  });

  it('falls back to the default when the limit is not a usable number', () => {
    process.env.MCP_RATE_LIMIT_PER_MINUTE = 'lots';
    const start = Date.parse('2026-09-28T00:00:00Z');
    expect(Array.from({ length: 120 }, (_, n) => allowMcpRequest('default', start + n)).every(Boolean)).toBe(true);
    expect(allowMcpRequest('default', start + 121)).toBe(false);
  });
});

describe('the owner\'s own mail', () => {
  beforeEach(() => { process.env.MAIL_ACCOUNT_1 = 'qq|me@qq.com|pw'; });

  it('stores what send_mail sent as the owner\'s, in the conversation it answers', async () => {
    const state = seeded();
    const box = mailbox(state);
    const client = await connect(state, true, box.backend);
    await call(client, 'send_mail', { replyTo: '<one@x>', text: 'Confirmed, thank you.', bcc: ['books@qq.com'] });
    const thread = state.sentInThread('me@qq.com|<root@x>');
    expect(thread).toHaveLength(1);
    expect(thread[0]).toMatchObject({
      source: 'mcp', answers: '<one@x>', text: 'Confirmed, thank you.', bcc: [{ name: '', address: 'books@qq.com' }],
    });
  });

  it('reads a thread with the owner\'s messages in it, marked as theirs, with whom each went to and what it said', async () => {
    const state = seeded();
    state.markSeen('t1', 'me@qq.com', 'Lunch?');
    state.recordOutcome('t1', 'info', false, {
      messageId: '<lunch@example.org>', threadKey: 'me@qq.com|<lunch@example.org>', sender: 'ann@example.org', senderName: 'Ann',
      summary: 'Ann asks about lunch.', mailDate: '2026-11-16T10:00:00.000Z',
    });
    state.recordSent({
      account: 'me@qq.com', messageId: '<r@qq.com>', threadKey: 'me@qq.com|<lunch@example.org>', answers: '<lunch@example.org>',
      subject: 'Re: Lunch?', fromAddr: 'me@qq.com', to: [{ name: 'Ann', address: 'ann@example.org' }], cc: [],
      bcc: [{ name: '', address: 'books@qq.com' }], date: '2026-11-16T11:00:00.000Z', text: 'Thursday works.',
      attachmentCount: 1, attachmentNames: ['menu.pdf'], folder: 'Sent', source: 'poll',
    });
    // A conversation the owner began, that nobody has answered yet.
    state.recordSent({
      account: 'me@qq.com', messageId: '<new@qq.com>', threadKey: 'me@qq.com|<new@qq.com>', subject: 'Hello',
      fromAddr: 'me@qq.com', to: [{ name: '', address: 'bob@example.org' }], cc: [], bcc: [], date: '2026-11-16T12:00:00.000Z',
      text: 'Hi Bob.', attachmentCount: 0, attachmentNames: [], source: 'page',
    });
    const client = await connect(state);
    const page = String(((await client.readResource({ uri: `mailsift://thread/${encodeURIComponent('me@qq.com|<lunch@example.org>')}` }))
      .contents[0] as { text: string }).text);
    expect(page).toContain('- Messages: 2 (1 sent by the owner)');
    expect(page.indexOf('## 1. From Ann on')).toBeLessThan(page.indexOf('## 2. From the owner to Ann <ann@example.org>'));
    expect(page).toContain('- Bcc: books@qq.com');
    expect(page).toContain('- Files: menu.pdf');
    expect(page).toContain('### What the owner wrote\n\nThursday works.');
    const begun = String(((await client.readResource({ uri: `mailsift://thread/${encodeURIComponent('me@qq.com|<new@qq.com>')}` }))
      .contents[0] as { text: string }).text);
    expect(begun).toContain('# Hello');
    expect(begun).toContain('Hi Bob.');

    // The thread list counts them, and stays the received mail's.
    const threads = (await call(client, 'list_threads', { hours: 24 * 365 * 5 }))['threads'] as Array<Record<string, unknown>>;
    expect(threads.find((t) => t['threadKey'] === 'me@qq.com|<lunch@example.org>')).toMatchObject({ sentCount: 1, lastWordYours: true });
    expect(threads.some((t) => t['threadKey'] === 'me@qq.com|<new@qq.com>')).toBe(false);
    // And the tools about received mail never return it.
    expect((await call(client, 'search_mail', { query: 'Thursday' }))['count']).toBe(0);
    expect((await call(client, 'get_mail', { messageId: '<r@qq.com>' }))['found']).toBe(false);
  });

  it('reads a long thread\'s newest messages, says how many older ones are left out, and shows a copy of the owner\'s message once', async () => {
    const state = seeded();
    const thread = 'me@qq.com|<root@list.example>';
    const day = Date.parse('2026-11-01T00:00:00.000Z');
    for (let n = 1; n <= 60; n += 1) {
      state.markSeen(`m${n}`, 'me@qq.com', 'Release planning');
      state.recordOutcome(`m${n}`, 'info', false, {
        messageId: `<m${n}@list.example>`, threadKey: thread, sender: `user${n}@list.example`, senderName: `User${n}`,
        mailDate: new Date(day + n * 3_600_000).toISOString(),
      });
    }
    state.recordSent({
      account: 'me@qq.com', messageId: '<mine@qq.com>', threadKey: thread, answers: '<m55@list.example>',
      subject: 'Re: Release planning', fromAddr: 'me@qq.com', to: [{ name: '', address: 'list@list.example' }], cc: [], bcc: [],
      date: new Date(day + 55.5 * 3_600_000).toISOString(), text: 'Friday works for me.', attachmentCount: 0, attachmentNames: [], source: 'poll',
    });
    // The list sends the post back to its poster.
    state.markSeen('echo', 'me@qq.com', 'Re: Release planning');
    state.recordOutcome('echo', 'info', false, {
      messageId: '<mine@qq.com>', threadKey: thread, sender: 'me@qq.com', mailDate: new Date(day + 55.6 * 3_600_000).toISOString(),
    });
    const client = await connect(state);
    const page = String(((await client.readResource({ uri: `mailsift://thread/${encodeURIComponent(thread)}` }))
      .contents[0] as { text: string }).text);
    expect(page).toContain('- Messages: 50 (1 sent by the owner)');
    expect(page).toContain('- Older messages not shown: 11 (this page holds the newest)');
    // The newest are there, in order, the owner's reply among them and not last.
    expect(page.indexOf('From User55')).toBeLessThan(page.indexOf('From the owner to list@list.example'));
    expect(page.indexOf('From the owner to list@list.example')).toBeLessThan(page.indexOf('From User56'));
    expect(page).toContain('From User60');
    expect(page).not.toContain('From User11 ');
    // The copy that came back is the owner's message, shown once.
    expect(page.match(/Friday works for me\./g)).toHaveLength(1);
    expect(page).not.toContain('From me@qq.com');
    // "Re:" the thread's own subject is not said again.
    expect(page).not.toContain('- Subject: Re: Release planning');
    const threads = (await call(client, 'list_threads', { hours: 24 * 365 * 5 }))['threads'] as Array<Record<string, unknown>>;
    expect(threads.find((t) => t['threadKey'] === thread)).toMatchObject({ messageCount: 60, sentCount: 1, lastWordYours: false });
  });

  it('names a sent message\'s subject on the thread page when it says something new', async () => {
    const state = seeded();
    state.markSeen('t1', 'me@qq.com', 'Lunch?');
    state.recordOutcome('t1', 'info', false, { messageId: '<lunch@example.org>', threadKey: 'me@qq.com|<lunch@example.org>', mailDate: '2026-11-16T10:00:00.000Z' });
    state.recordSent({
      account: 'me@qq.com', messageId: '<r@qq.com>', threadKey: 'me@qq.com|<lunch@example.org>', subject: 'Change of plan: dinner instead',
      fromAddr: 'me@qq.com', to: [{ name: '', address: 'ann@example.org' }], cc: [], bcc: [], date: '2026-11-16T11:00:00.000Z',
      text: 'Dinner?', attachmentCount: 0, attachmentNames: [], source: 'poll',
    });
    state.recordSent({
      account: 'me@qq.com', messageId: '<r2@qq.com>', threadKey: 'me@qq.com|<lunch@example.org>', subject: 'Re: Lunch?',
      fromAddr: 'me@qq.com', to: [{ name: '', address: 'ann@example.org' }], cc: [], bcc: [], date: '2026-11-16T12:00:00.000Z',
      text: 'Or lunch after all.', attachmentCount: 0, attachmentNames: [], source: 'poll',
    });
    const client = await connect(state);
    const page = String(((await client.readResource({ uri: `mailsift://thread/${encodeURIComponent('me@qq.com|<lunch@example.org>')}` }))
      .contents[0] as { text: string }).text);
    expect(page).toContain('- Subject: Change of plan: dinner instead');
    // "Re:" the thread's own subject is not said again.
    expect(page).not.toContain('- Subject: Re: Lunch?');
    expect(page).not.toContain('Older messages not shown');
  });

  it('says in the search syntax that sent mail is stored, apart from what is not in the store', async () => {
    const client = await connect(seeded());
    const text = String(((await client.readResource({ uri: 'mailsift://search-syntax' })).contents[0] as { text: string }).text);
    const notStored = text.slice(text.indexOf('## What is not in the store'), text.indexOf('## The owner\'s own mail'));
    expect(notStored).not.toContain('sent');
    expect(text).toContain('## The owner\'s own mail: stored, but not searched here');
  });

  it('tells a withheld message from quiet digest mail, and says sentCount counts the window', async () => {
    const state = seeded();
    state.recordSent({
      account: 'me@qq.com', messageId: '<r@qq.com>', threadKey: 'me@qq.com|<q@x>', answers: '<q@x>', subject: 'Re: q',
      fromAddr: 'me@qq.com', to: [{ name: '', address: 'ann@example.org' }], cc: [], bcc: [], date: new Date().toISOString(),
      text: 'Done.', attachmentCount: 0, attachmentNames: [], source: 'poll',
    });
    state.markSeen('me@qq.com|<q@x>', 'me@qq.com', 'q');
    state.answerStored('me@qq.com|<q@x>', ['me@qq.com'], true, '<q@x>');
    state.recordOutcome('me@qq.com|<q@x>', 'warning', false, { messageId: '<q@x>', folder: 'INBOX' });
    state.setHandled('me@qq.com|<q@x>', false);
    const client = await connect(state);
    const queue = await call(client, 'needs_you');
    expect(queue['mail']).toEqual(expect.arrayContaining([expect.objectContaining({ messageId: '<q@x>', pushed: false, withheld: true })]));
    const tools = (await client.listTools()).tools;
    expect(tools.find((t) => t.name === 'needs_you')?.description).toContain('withheld');
    expect(tools.find((t) => t.name === 'list_threads')?.description).toContain('holds in that same window');
    const page = String(((await client.readResource({ uri: `mailsift://mail/${encodeURIComponent('<q@x>')}` })).contents[0] as { text: string }).text);
    expect(page).toContain('not notified: it was due a notification, withheld because the owner had already answered it');
  });

  it('turns a name into addresses with the read credential alone', async () => {
    const state = seeded();
    state.recordSent({
      account: 'me@qq.com', messageId: '<r@qq.com>', threadKey: 'me@qq.com|<r@qq.com>', subject: 's', fromAddr: 'me@qq.com',
      to: [{ name: 'Alice Chen', address: 'alice@acme.example' }], cc: [], bcc: [], date: new Date().toISOString(), text: '',
      attachmentCount: 0, attachmentNames: [], source: 'poll',
    });
    const client = await connect(state);
    expect(await call(client, 'find_contacts', { query: 'alice' })).toEqual({
      query: 'alice',
      contacts: [expect.objectContaining({ address: 'alice@acme.example', name: 'Alice Chen', sent: 1, source: 'sent' })],
    });
    expect(await client.callTool({ name: 'find_contacts', arguments: { query: 'alice', limit: 21 } })).toMatchObject({ isError: true });
    expect(await client.callTool({ name: 'find_contacts', arguments: { query: '' } })).toMatchObject({ isError: true });
  });
});

describe('the rest of the mailbox, live', () => {
  const OLD = liveHandle({ account: 'me@qq.com', folder: 'Archive', uidValidity: '5', uid: 9, messageId: '<old@x>' });
  const ONE = liveHandle({ account: 'me@qq.com', folder: 'Archive', uidValidity: '5', uid: 3, messageId: '<one@x>' });
  const item = (uid: number, messageId: string, subject: string): LiveItem => ({
    handle: liveHandle({ account: 'me@qq.com', folder: 'Archive', uidValidity: '5', uid, messageId }), account: 'me@qq.com', folder: 'Archive',
    uid, uidValidity: '5', messageId, storedId: messageId, subject, from: { name: 'Ann', address: 'ann@example.com' }, to: [],
    date: '2025-01-02T03:04:05.000Z', size: 1200, flags: { seen: true, flagged: false, answered: false }, attachments: false,
  });
  async function failed(client: Client, name: string, args: Record<string, unknown>): Promise<{ code: string; message: string; hint?: string }> {
    const result = await client.callTool({ name, arguments: args });
    expect(result).toMatchObject({ isError: true });
    return JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as { code: string; message: string; hint?: string };
  }
  function live(state: StateStore): Mailbox {
    const box = mailbox(state);
    box.backend = {
      ...box.backend,
      folders: async () => [{
        path: 'Archive', name: 'Archive', parent: null, depth: 0, delimiter: '/', flags: [], specialUse: '\\Archive', specialUseSource: null,
        role: 'archive', selectable: true, subscribed: true, messages: 2, unseen: 0,
      }],
      browse: async (_account, folder) => ({ account: 'me@qq.com', folder, uidValidity: '5', total: 2, items: [item(9, '<old@x>', 'Old news'), item(3, '<one@x>', 'subject k1')], next: '5.3' }),
      search: async (_account, options) => ({
        account: 'me@qq.com', query: options.query, folders: ['INBOX'], items: [item(9, '<old@x>', 'Old news')], total: 1, next: null,
        limited: { reason: 'provider', scanned: 2000 },
      }),
    };
    return box;
  }
  beforeEach(() => { process.env.MAIL_ACCOUNT_1 = 'qq|me@qq.com|secret'; });
  /** The seeded <one@x> stored where the listing finds it: Archive, UID 3, UIDVALIDITY 5. */
  const placed = (): StateStore => {
    const state = seeded();
    state.updateMailLocation('k1', 'Archive', false, { uid: 3, uidValidity: '5' });
    return state;
  };

  it('browses a folder and searches the mailbox with the read token, handing out handles and keys', async () => {
    const state = placed();
    const client = await connect(state, false, live(state).backend);
    const page = await call(client, 'browse_folder', { account: 'me@qq.com', folder: 'Archive', limit: 2 });
    expect(page).toMatchObject({ folder: 'Archive', total: 2, next: '5.3' });
    const items = page['items'] as Array<Record<string, unknown>>;
    expect(items[0]).toMatchObject({ handle: OLD, subject: 'Old news' });
    expect(items[0]).not.toHaveProperty('key');
    expect(items[1]).toMatchObject({ handle: ONE, key: 'k1', stored: { importance: 'critical' } });
    const found = await call(client, 'search_mailbox', { account: 'me@qq.com', query: 'old' });
    // The read token is an agent not granted codes: it searches subjects and senders, and is not told how many matched.
    expect(found).toMatchObject({ total: null, subjectsOnly: true, limited: { reason: 'provider', scanned: 2000 }, items: [{ handle: OLD }] });
    const folders = await call(client, 'list_folders', { account: 'me@qq.com' });
    expect(folders).toMatchObject({ count: 1, folders: [{ path: 'Archive', role: 'archive', messages: 2 }] });
    // Which folder was browsed is on record; the query is not.
    const audit = state.listMcpAudit(10).find((row) => row.action === 'browse_folder');
    expect(audit?.target).toContain('Archive');
  });

  it('reads, prepares an answer to and acts on a message by its handle, exactly where it was listed', async () => {
    const state = seeded();
    const box = live(state);
    const client = await connect(state, true, box.backend);
    const read = await call(client, 'read_message', { messageId: OLD });
    expect(read).toMatchObject({ handle: OLD, stored: false, handledAt: null, importance: null });
    expect(box.read[0]).toEqual({ folder: 'Archive', uid: 9, uidValidity: '5', exact: true });
    const reply = await call(client, 'prepare_reply', { messageId: OLD });
    expect(reply).toMatchObject({ account: 'me@qq.com', to: ['billing@vendor.com'] });
    box.act = () => ({ destinationFolder: 'Projects', destinationUid: 40, destinationUidValidity: '6' });
    const moved = await call(client, 'manage_mail', { messageId: OLD, action: 'move', destination: 'Projects' });
    expect(moved).toMatchObject({ success: true, folder: 'Projects', account: 'me@qq.com' });
    expect(moved['handle']).toBe(liveHandle({ account: 'me@qq.com', folder: 'Projects', uidValidity: '6', uid: 40, messageId: '<old@x>' }));
    expect(box.acted[0]).toMatchObject({ messageId: '<old@x>', action: 'move', hint: { exact: true, uid: 9 } });
  });

  it('refuses a handle that no longer fits, and points at listing the folder again', async () => {
    const state = seeded();
    const box = live(state);
    box.backend.read = async () => { throw new LiveMailError('moved', 'gone'); };
    box.backend.act = async () => { throw new LiveMailError('stale', 'rebuilt'); };
    const client = await connect(state, true, box.backend);
    expect(await failed(client, 'read_message', { messageId: OLD })).toMatchObject({ code: 'NOT_FOUND', hint: expect.stringMatching(/again/) });
    expect(await failed(client, 'manage_mail', { messageId: OLD, action: 'star' })).toMatchObject({ code: 'NOT_FOUND' });
    expect(await failed(client, 'read_message', { messageId: 'live:forged' })).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await failed(client, 'read_message', { messageId: OLD, account: 'other@qq.com' })).toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('answers get_mail for a handle with the record of that very message, and with nothing for another sharing its Message-ID', async () => {
    const state = placed();
    const client = await connect(state, false, live(state).backend);
    expect(await call(client, 'get_mail', { messageId: ONE })).toMatchObject({ found: true, dedupKey: 'k1', importance: 'critical' });
    // Its Message-ID, at another place: not the stored message.
    const copy = liveHandle({ account: 'me@qq.com', folder: 'Sent', uidValidity: '5', uid: 3, messageId: '<one@x>' });
    expect(await call(client, 'get_mail', { messageId: copy })).toMatchObject({ found: false, stored: false });
    expect(await call(client, 'get_mail', { messageId: OLD })).toMatchObject({ found: false });
    expect(await failed(client, 'get_mail', { messageId: 'live:forged' })).toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('keeps the queue to what mailsift stored', async () => {
    const state = placed();
    const client = await connect(state, true, live(state).backend);
    expect(await failed(client, 'mark_handled', { messageId: OLD })).toMatchObject({ code: 'ACTION_REFUSED' });
    expect(await failed(client, 'snooze', { messageId: OLD, until: 'now' })).toMatchObject({ code: 'ACTION_REFUSED' });
    expect(await failed(client, 'record_feedback', { messageId: OLD, label: 'correct' })).toMatchObject({ code: 'ACTION_REFUSED' });
    // The same message as stored: its handle reaches its record.
    expect(await call(client, 'mark_handled', { messageId: ONE })).toMatchObject({ handled: true, account: 'me@qq.com' });
    expect(state.getMail('k1')?.handledAt).not.toBeNull();
  });

  it('answers a message by its handle, and says nothing of a queue it was never in', async () => {
    const state = seeded();
    const box = live(state);
    const client = await connect(state, true, box.backend);
    const sent = await call(client, 'send_mail', { replyTo: OLD, text: 'Thanks' });
    expect(sent).toMatchObject({ sent: true, account: 'me@qq.com', to: ['billing@vendor.com'] });
    expect(sent).not.toHaveProperty('originalHandled');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(box.acted).toContainEqual(expect.objectContaining({ messageId: '<old@x>', action: 'answered', hint: expect.objectContaining({ exact: true }) }));
  });
  it('titles an answer to a message it can no longer read from its record, and asks for a subject when there is none', async () => {
    // The handle's message moved away (another client, or manage_mail): it cannot be read where it was listed.
    const state = placed();
    const box = live(state);
    box.backend.read = async () => { throw new LiveMailError('moved', 'gone'); };
    const client = await connect(state, true, box.backend);
    // Stored: "Re:" the subject its record has, not "Re:" and nothing.
    const stored = await call(client, 'send_mail', { replyTo: ONE, text: 'Thanks', to: ['bob@acme.example'], quote: false });
    expect(stored).toMatchObject({ sent: true, subject: 'Re: subject k1' });
    expect(box.sent.at(-1)?.subject).toBe('Re: subject k1');
    // Never stored: nothing says what it was about, so it is not sent until the caller says.
    const unknown = await failed(client, 'send_mail', { replyTo: OLD, text: 'Thanks', to: ['bob@acme.example'], quote: false });
    expect(unknown).toMatchObject({ code: 'INVALID_ARGUMENT', hint: expect.stringMatching(/subject/) });
    expect(box.sent).toHaveLength(1);
    const titled = await call(client, 'send_mail', { replyTo: OLD, text: 'Thanks', to: ['bob@acme.example'], quote: false, subject: 'Re: Old news' });
    expect(titled).toMatchObject({ sent: true, subject: 'Re: Old news' });
  });
});

describe('several messages at once, and spam', () => {
  beforeEach(() => { process.env.MAIL_ACCOUNT_1 = 'qq|me@qq.com|secret'; forgetBulk(); });
  function batching(state: StateStore): Mailbox & { batches: Array<{ action: string; ids: string[] }> } {
    const box = mailbox(state) as Mailbox & { batches: Array<{ action: string; ids: string[] }> };
    box.batches = [];
    box.backend.bulk = async (account, targets, action, _options, each) => {
      box.batches.push({ action, ids: targets.map((target) => target.messageId) });
      return targets.map((target, index) => {
        const outcome = {
          done: {
            action, account: account.username, messageId: target.messageId, sourceFolder: 'INBOX',
            ...(action === 'spam' ? { destinationFolder: 'Junk', destinationIsSpam: true } : {}),
          },
        };
        each?.(index, outcome);
        return outcome;
      });
    };
    return box;
  }

  it('acts on several ids in one call, with a result for each, the unknown one failing on its own', async () => {
    const state = seeded();
    const box = batching(state);
    const client = await connect(state, true, box.backend);
    const answer = await call(client, 'manage_mail', { messageIds: ['<one@x>', '<two@x>', '<absent@x>'], action: 'spam' });
    expect(answer).toMatchObject({ action: 'spam', done: 2, failed: 1 });
    expect(answer['results']).toEqual([
      expect.objectContaining({ messageId: '<one@x>', status: 'done', folder: 'Junk' }),
      expect.objectContaining({ messageId: '<two@x>', status: 'done', folder: 'Junk' }),
      expect.objectContaining({ messageId: '<absent@x>', status: 'failed', code: 'NOT_FOUND' }),
    ]);
    expect(box.batches).toEqual([{ action: 'spam', ids: ['<one@x>', '<two@x>'] }]);
    expect(state.getMail('k1')?.handledAt).not.toBeNull();
    expect(state.feedbackSummary()['spam']).toBe(2);
    const none = await client.callTool({ name: 'manage_mail', arguments: { action: 'star' } });
    expect(none).toMatchObject({ isError: true });
    const both = await client.callTool({ name: 'manage_mail', arguments: { messageId: '<one@x>', messageIds: ['<two@x>'], action: 'star' } });
    expect(both).toMatchObject({ isError: true });
  });

  it('marks several done and puts several off, skipping what is already so', async () => {
    const state = seeded();
    const box = batching(state);
    const client = await connect(state, true, box.backend);
    state.setHandled('k2', true);
    const done = await call(client, 'mark_handled', { messageIds: ['<one@x>', '<two@x>'] });
    expect(done).toMatchObject({ action: 'done', done: 1, skipped: 1 });
    const later = '2027-01-04T09:00:00+08:00';
    // <one@x> was just marked done: a reminder for the batch leaves it done.
    const snoozed = await call(client, 'snooze', { messageIds: ['<one@x>', '<three@x>'], until: later });
    expect(snoozed).toMatchObject({ action: 'snooze', done: 1, skipped: 1 });
    expect(state.getMail('k1')).toMatchObject({ snoozedUntil: null });
    expect(state.getMail('k3')?.snoozedUntil).toBe(new Date(later).toISOString());
  });

  it('puts each message a batch marks done or puts off on record, as one call for it alone would', async () => {
    const state = seeded();
    const client = await connect(state, true, batching(state).backend);
    await call(client, 'mark_handled', { messageIds: ['<one@x>', '<two@x>'] });
    const later = '2027-01-04T09:00:00+08:00';
    await call(client, 'snooze', { messageIds: ['<three@x>'], until: later });
    const targets = (action: string) => state.listMcpAudit(20).filter((row) => row.action === action && row.target?.startsWith('{'))
      .map((row) => JSON.parse(row.target!) as Record<string, unknown>).filter((target) => 'messageId' in target);
    expect(targets('mark_handled')).toEqual(expect.arrayContaining([
      expect.objectContaining({ messageId: '<one@x>', handled: true }), expect.objectContaining({ messageId: '<two@x>', handled: true }),
    ]));
    expect(targets('snooze')).toEqual([expect.objectContaining({ messageId: '<three@x>', until: new Date(later).toISOString() })]);
  });

  it('puts on record every id a batch was asked to mark or put off, the ones skipped and refused too', async () => {
    const state = seeded();
    const client = await connect(state, true, batching(state).backend);
    state.setHandled('k2', true);
    await call(client, 'mark_handled', { messageIds: ['<one@x>', '<two@x>', '<absent@x>'] });
    const rows = state.listMcpAudit(20).filter((row) => row.action === 'mark_handled' && row.target?.includes('outcome'));
    expect(rows.map((row) => [JSON.parse(row.target!)['messageId'], JSON.parse(row.target!)['outcome'], row.success])).toEqual(expect.arrayContaining([
      ['<one@x>', 'done', true], ['<two@x>', 'skipped', false], ['<absent@x>', 'failed', false],
    ]));
    expect(rows).toHaveLength(3);
  });

  it('records spam and not_spam feedback, and offers both actions', async () => {
    const state = seeded();
    const client = await connect(state, true, batching(state).backend);
    expect(await call(client, 'record_feedback', { messageId: '<three@x>', label: 'spam' })).toMatchObject({ recorded: true, label: 'spam' });
    const { tools } = await client.listTools();
    const manage = tools.find((tool) => tool.name === 'manage_mail')!;
    const actions = ((manage.inputSchema.properties as Record<string, { enum?: string[] }>)['action']!.enum ?? []);
    expect(actions).toEqual(expect.arrayContaining(['spam', 'not_spam']));
  });
});

describe('what a QA pass found', () => {
  /** The typed body a failing tool answers with. */
  async function failure(client: Client, name: string, args: Record<string, unknown>): Promise<{ code: string; message: string; hint?: string }> {
    const result = await client.callTool({ name, arguments: args });
    expect(result, `${name} ${JSON.stringify(args)}`).toMatchObject({ isError: true });
    const text = (result.content as Array<{ text: string }>)[0]!.text;
    return JSON.parse(text) as { code: string; message: string; hint?: string };
  }

  it('answers arguments the schema refuses with the typed body, naming the argument, and audits the call', async () => {
    process.env.MAIL_ACCOUNT_1 = 'qq|me@qq.com|pw';
    const state = seeded();
    const client = await connect(state, true, mailbox(state).backend);
    for (const [name, args, named] of [
      ['list_mail', { hours: 0 }, 'hours'],
      ['snooze', { messageId: '<two@x>', until: '2026-11-18T09:00:00' }, 'until'],
      ['browse_folder', { account: 'me@qq.com', folder: 'INBOX', limit: 101 }, 'limit'],
      ['search_mail', { query: '' }, 'query'],
      ['record_feedback', { messageId: '<one@x>', label: 'bogus' }, 'label'],
    ] as Array<[string, Record<string, unknown>, string]>) {
      const body = await failure(client, name, args);
      expect(body.code).toBe('INVALID_ARGUMENT');
      expect(body.message).toContain(`invalid arguments for ${name}`);
      expect(body.message).toContain(named);
      // Where what the operation takes is written down.
      expect(body.hint).toMatch(/list_operations, or tools\/list/);
    }
    // On record, as a failed call of that tool.
    expect(state.mcpAuditByAction().find((row) => row.action === 'snooze')).toMatchObject({ calls: 1, failures: 1 });
    // An operation this caller is not granted is refused as that, and one there is none of as a wrong name.
    const reader = await connect(state);
    expect(await failure(reader, 'manage_mail', { messageId: '<one@x>', action: 'star' })).toMatchObject({ code: 'NOT_GRANTED', hint: expect.stringMatching(/whoami/) });
    expect(await failure(reader, 'no_such_tool', {})).toMatchObject({ code: 'INVALID_ARGUMENT', hint: expect.stringMatching(/list_operations/) });
  });

  it('puts back in needs_you a message spam counted as dealt with when it is recorded as not spam', async () => {
    const state = seeded();
    const client = await connect(state, true);
    // Counted done by spam, then brought back to the inbox (by manage_mail inbox, or another client).
    state.setHandled('k1', true, true);
    // Marked done by the owner: not spam does not undo that.
    state.setHandled('k2', true);
    expect((await call(client, 'needs_you'))['count']).toBe(0);
    expect(await call(client, 'record_feedback', { messageId: '<one@x>', label: 'not_spam' })).toMatchObject({ recorded: true, handledAt: null });
    expect(await call(client, 'record_feedback', { messageId: '<two@x>', label: 'not_spam' })).toMatchObject({ recorded: true });
    expect(state.getMail('k1')?.handledAt).toBeNull();
    expect(state.getMail('k2')?.handledAt).toBeTruthy();
    const queue = await call(client, 'needs_you');
    expect((queue['mail'] as Array<{ messageId: string }>).map((m) => m.messageId)).toEqual(['<one@x>']);
    // Its description says so, as docs/mcp.md does.
    const { tools } = await client.listTools();
    expect(tools.find((tool) => tool.name === 'record_feedback')?.description).toContain('puts back in needs_you');
  });

  it('describes in the search syntax only the filters each tool takes', async () => {
    const { FILTERS } = await import('../src/mcp-syntax.js');
    const client = await connect(seeded());
    const { tools } = await client.listTools();
    for (const filter of FILTERS) {
      for (const tool of filter.tools.split(',').map((name) => name.trim())) {
        const schema = tools.find((candidate) => candidate.name === tool);
        expect(schema, tool).toBeDefined();
        expect(Object.keys(schema!.inputSchema.properties ?? {}), `${filter.name} in ${tool}`).toContain(filter.name);
      }
    }
  });

  it('searches one mailbox when told which', async () => {
    const state = seeded();
    state.markSeen('w1', 'me@work.com', 'subject w1');
    state.recordOutcome('w1', 'info', false, { messageId: '<w1@x>', sender: 'billing@vendor.com', folder: 'INBOX' });
    const client = await connect(state);
    const all = await call(client, 'search_mail', { query: 'subject' });
    expect(all['count']).toBe(4);
    const one = await call(client, 'search_mail', { query: 'subject', account: 'me@work.com' });
    expect((one['mail'] as Array<{ dedupKey: string }>).map((m) => m.dedupKey)).toEqual(['w1']);
  });

  it('never hands a verification code to an MCP caller, however it asks', async () => {
    process.env.MAIL_ACCOUNT_1 = 'qq|me@qq.com|pw';
    const state = seeded();
    state.markSeen('code', 'me@qq.com', 'Your sign-in code');
    state.recordOutcome('code', 'warning', true, {
      messageId: '<code@x>', threadKey: 'me@qq.com|<code@x>', sender: 'noreply@github.com', category: 'Security',
      summary: 'A verification code arrived.', folder: 'INBOX', verificationCode: '482913',
    });
    state.setSnoozed('code', new Date(Date.now() - 60_000).toISOString());
    // The page still has it, for its code lane.
    expect(state.getMail('code')?.verificationCode).toBe('482913');
    const client = await connect(state, true, mailbox(state).backend);
    const answers = [
      await call(client, 'get_mail', { messageId: '<code@x>' }),
      await call(client, 'list_mail'),
      await call(client, 'list_threads'),
      await call(client, 'search_mail', { query: 'code' }),
      await call(client, 'needs_you', { includeDone: true, includeSnoozed: true }),
      await call(client, 'mark_handled', { messageId: '<code@x>' }),
      await call(client, 'needs_you', { includeDone: true }),
    ];
    for (const answer of answers) {
      const text = JSON.stringify(answer);
      expect(text).not.toContain('482913');
      expect(text).not.toContain('verificationCode');
    }
    expect(JSON.stringify(answers[0])).toContain('A verification code arrived.');
  });

  it('matches what was typed literally, and not the record\'s own bookkeeping', async () => {
    const state = seeded();
    state.markSeen('pct', 'me@qq.com', 'Save 50% on report_q3.pdf');
    state.recordOutcome('pct', 'info', false, {
      messageId: '<pct@mail.example>', threadKey: 'me@qq.com|<pct@mail.example>', sender: 'shop@example.com', folder: 'INBOX',
      attachmentManifest: { items: [{ partId: '2', filename: 'report_q3.pdf', contentType: 'application/pdf', inline: false }], truncated: false },
    });
    const client = await connect(state);
    const keys = async (query: string): Promise<string[]> =>
      ((await call(client, 'search_mail', { query }))['mail'] as Array<{ dedupKey: string }>).map((m) => m.dedupKey).sort();
    expect(await keys('%')).toEqual(['pct']);
    expect(await keys('_')).toEqual(['pct']);
    expect(await keys('50%')).toEqual(['pct']);
    expect(await keys('report_q3')).toEqual(['pct']);
    expect(await keys('report-q3')).toEqual([]);
    // Not the mailbox's own address in every thread key, nor the attachment list's field names.
    expect(await keys('me@qq')).toEqual([]);
    expect(await keys('filename')).toEqual([]);
    // A file's name and type still are.
    expect(await keys('application/pdf')).toEqual(['pct']);
    // A Message-ID whole, with or without its brackets, but not a piece of one.
    expect(await keys('<pct@mail.example>')).toEqual(['pct']);
    expect(await keys('pct@mail.example')).toEqual(['pct']);
    expect(await keys('mail.example')).toEqual([]);
  });

  it('says which of a message\'s files is too large or not there, rather than that the mailbox is down', async () => {
    // test/mcp-attachments.test.ts runs this through the real resource and scan paths; here, the advertised types.
    const client = await connect(seeded());
    const { resourceTemplates } = await client.listResourceTemplates();
    expect(resourceTemplates.find((template) => template.name === 'mail-source')).toMatchObject({ mimeType: 'application/json' });
  });

  it('refuses a mailbox search with nothing to search for in its own argument\'s name', async () => {
    process.env.MAIL_ACCOUNT_1 = 'qq|me@qq.com|pw';
    const client = await connect(seeded());
    const body = await failure(client, 'search_mailbox', { account: 'me@qq.com', query: '   ' });
    expect(body.code).toBe('INVALID_ARGUMENT');
    expect(body.message).toContain('query');
    expect(body.message).not.toMatch(/\bq\b/);
  });

  it('puts on record whether a message was marked done or put back, and the label a judgement was given', async () => {
    process.env.MAIL_ACCOUNT_1 = 'qq|me@qq.com|pw';
    const state = seeded();
    const client = await connect(state, true, mailbox(state).backend);
    await call(client, 'mark_handled', { messageId: '<one@x>' });
    await call(client, 'mark_handled', { messageId: '<one@x>', handled: false });
    await call(client, 'record_feedback', { messageId: '<two@x>', label: 'missed' });
    const targets = (action: string) => state.listMcpAudit(20).filter((row) => row.action === action)
      .map((row) => JSON.parse(row.target!) as Record<string, unknown>);
    expect(targets('mark_handled')).toEqual(expect.arrayContaining([
      { messageId: '<one@x>', handled: 'true' }, { messageId: '<one@x>', handled: 'false' },
    ]));
    expect(targets('record_feedback')).toEqual([{ messageId: '<two@x>', label: 'missed' }]);
  });
});
