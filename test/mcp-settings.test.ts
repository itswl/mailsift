import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './setup.js';
import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createServer } from '../src/mcp.js';
import * as imapClient from '../src/imap/client.js';
import { authorizedUsernames } from '../src/imap/auth.js';
import { setSettingsAccounts } from '../src/config.js';
import { StateStore } from '../src/services/state.js';
import { closeSettingsStore, readSettings } from '../src/services/settings-store.js';
import { rememberBootState } from '../src/services/settings-runtime.js';
import { onRestartRequested, resetRuntimeControl, setServerMode } from '../src/services/runtime-control.js';
import { activity } from '../src/agents/ledger.js';
import { asOwner, makeMessage, makeResult, refusalOf } from './helpers.js';

/**
 * The settings, as tools.
 *
 * Each of these operations is one route of admin-api.ts run in-process, so
 * what is tested here is the join: that a caller is admitted by what it is
 * granted alone (the stand-in `admin` has the settings; the operator has the
 * rules that decide mail and no other setting), that what the settings layer
 * answers to redraw a page with becomes an answer a caller can read, and that
 * a refusal comes back under the codes the other tools use. What each route
 * checks for itself is in test/admin-api.test.ts.
 */
const open: Array<() => Promise<void>> = [];

let dir: string;
let store: StateStore;
/** Each test is its own caller: the settings API keeps its rate limits per client. */
let caller = 0;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mailsift-mcp-settings-'));
  process.env.STATE_DB_PATH = join(dir, 'mailsift.db');
  process.env.MAILSIFT_KEY_FILE = join(dir, 'mailsift.key');
  store = new StateStore(':memory:');
  resetRuntimeControl();
  // Set up and running, as the server is once it is used: a save takes effect
  // through a restart, and nothing is written into this process's environment.
  setServerMode('running');
  caller += 1;
});

afterEach(async () => {
  for (const close of open.splice(0).reverse()) await close();
  vi.restoreAllMocks();
  store.close();
  closeSettingsStore();
  setSettingsAccounts(undefined);
  resetRuntimeControl();
  rmSync(dir, { recursive: true, force: true });
});

function connect(options: { writable?: boolean; admin?: boolean; headers?: IncomingHttpHeaders } = {}): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createServer({
    state: store, client: `test-${caller}`, writable: options.writable ?? false, admin: options.admin ?? false,
    ...(options.headers ? { headers: options.headers } : {}),
  });
  const client = new Client({ name: 'mcp-test', version: '0.0.0' });
  return Promise.all([server.connect(serverSide), client.connect(clientSide)]).then(async () => {
    open.push(async () => {
      await client.close();
      await server.close();
    });
    return client;
  });
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const result = await client.callTool({ name, arguments: args });
  const [first] = result.content as Array<{ type: string; text: string }>;
  return JSON.parse(first!.text) as Record<string, unknown>;
}

/** A tool's refusal, as the caller reads it: the body's code, message and hint. */
async function refusal(client: Client, name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const answer = await client.callTool({ name, arguments: args });
  expect(answer, name).toMatchObject({ isError: true });
  return JSON.parse((answer.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>;
}

const settingsOf = (answer: Record<string, unknown>): Record<string, Record<string, unknown>> =>
  Object.fromEntries((answer['settings'] as Array<Record<string, unknown>>).map((field) => [field['key'], field]));

describe('the rules that decide mail without a model', () => {
  it('gives them to a writer as the service will run on them, and changes only what is asked', async () => {
    const writer = await connect({ writable: true });
    expect(await call(writer, 'get_triage_rules'))
      .toEqual({ alwaysImportant: [], neverImportant: [], keywords: [], context: '' });

    const saved = await call(writer, 'set_triage_rules', {
      alwaysImportant: ['boss@corp.com', '@vendor.com'], keywords: ['invoice', 'urgent'],
      context: 'The owner is a designer; receipts matter.',
    });
    expect(saved).toMatchObject({
      saved: true,
      rules: {
        alwaysImportant: ['boss@corp.com', '@vendor.com'], neverImportant: [], keywords: ['invoice', 'urgent'],
        context: 'The owner is a designer; receipts matter.',
      },
    });
    // Stored as the page stores a list: one setting, separated by commas, which the service reads as it is.
    expect(readSettings().values).toMatchObject({ MAIL_ALWAYS_IMPORTANT: 'boss@corp.com,@vendor.com', MAIL_KEYWORDS: 'invoice,urgent' });

    // A rule left out keeps what is stored.
    const one = await call(writer, 'set_triage_rules', { neverImportant: ['newsletter@lists.example'] });
    expect(one['rules']).toMatchObject({
      alwaysImportant: ['boss@corp.com', '@vendor.com'], keywords: ['invoice', 'urgent'], neverImportant: ['newsletter@lists.example'],
    });
    // An empty list, or empty text, is the default again, which is nothing.
    const cleared = await call(writer, 'set_triage_rules', { alwaysImportant: [], context: '' });
    expect(cleared['rules']).toMatchObject({ alwaysImportant: [], context: '', keywords: ['invoice', 'urgent'], neverImportant: ['newsletter@lists.example'] });
    expect(readSettings().values['MAIL_ALWAYS_IMPORTANT']).toBeUndefined();
    // Until one is stored, what the environment gave is what the service runs on.
    process.env.MAIL_CONTEXT = 'From the environment.';
    expect(await call(writer, 'get_triage_rules')).toMatchObject({ context: 'From the environment.' });
  });

  it('saves no rule unless every one given passes, and no other setting at all', async () => {
    const writer = await connect({ writable: true });
    // A list longer than its setting takes refuses the lot, the good rule beside it too.
    const tooLong = await refusal(writer, 'set_triage_rules', {
      alwaysImportant: ['ceo@corp.com'], keywords: Array.from({ length: 21 }, () => 'k'.repeat(200)),
    });
    expect(tooLong).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(String(tooLong['message'])).toContain('MAIL_KEYWORDS');
    expect(readSettings().values).toEqual({});
    // Nothing to change is not a change.
    expect(await refusal(writer, 'set_triage_rules', {})).toMatchObject({ code: 'INVALID_ARGUMENT' });
    // The four rules are all this credential reaches: another setting, named here, names no rule.
    expect(await refusal(writer, 'set_triage_rules', { LLM_MODEL: 'some-model' })).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(readSettings().values).toEqual({});
  });

  it('says how a change takes effect, as the page does: now, by a restart that is coming, or by one due by hand', async () => {
    const writer = await connect({ writable: true });
    // Nothing restarts this server by itself.
    rememberBootState(readSettings(), authorizedUsernames());
    const manual = await call(writer, 'set_triage_rules', { keywords: ['invoice'] });
    expect(manual).toMatchObject({ applied: 'manual' });
    expect(String(manual['restart'])).toContain('restarted by hand');

    // Saving what is stored already asks for no second restart, and does not hide that the first is still due.
    rememberBootState(readSettings(), authorizedUsernames());
    const again = await call(writer, 'set_triage_rules', { keywords: ['invoice'] });
    expect(again).toMatchObject({ applied: 'none' });
    expect(again['restart']).toBe('In effect now. An earlier change still waits for mailsift to be restarted by hand.');

    // Under a supervisor the restart is coming, and it carries the earlier change with it.
    process.env.MAILSIFT_SUPERVISED = '1';
    onRestartRequested(() => undefined);
    const scheduled = await call(writer, 'set_triage_rules', { context: 'The owner is a designer.' });
    expect(scheduled).toMatchObject({ applied: 'scheduled' });
    expect(scheduled['restart']).toBe(
      'The server restarts in a moment to put the change into effect; until then it still runs on the old settings.',
    );

    // While the server is still being set up nothing runs on the old values, so a save is in effect at once.
    resetRuntimeControl();
    setServerMode('setup');
    const now = await call(writer, 'set_triage_rules', { keywords: ['receipt'] });
    expect(now).toMatchObject({ applied: 'none' });
    expect(now['restart']).toBe('In effect now.');
  });
});

describe('the settings tools', () => {
  it('are reached by the grant alone: nothing else is asked of the caller, and the page’s whole state is never handed over', async () => {
    // No password is set and no browser is signed in: an agent the owner granted the settings is not asked for either.
    expect(readSettings().setupCompletedAt).toBeUndefined();
    const holder = await connect({ admin: true });
    const all = await call(holder, 'get_settings');
    expect(all).toMatchObject({
      mode: 'running', setupComplete: false, restart: { pending: false, manual: false }, supervised: false,
      oauthApps: { gmail: false, outlook: false },
    });
    expect(typeof all['timeZone']).toBe('string');
    // The page's copies of the values, and where the request came from, are the page's business.
    for (const key of ['values', 'secrets', 'channel']) expect(all).not.toHaveProperty(key);
    // The tokens of 0.3 are agents now, and nothing of them is among the settings.
    expect(all).not.toHaveProperty('tokens');
  });

  it('are refused to an agent that has the mailbox and not the settings, and the leash to every agent', async () => {
    const writer = await connect({ writable: true });
    for (const name of ['get_settings', 'update_settings', 'manage_mailbox', 'test_notifications', 'test_model']) {
      expect(await refusal(writer, name, { values: { DIGEST_HOUR: '8' }, action: 'delete', id: 'x' }), name).toMatchObject({ code: 'NOT_GRANTED' });
    }
    expect(readSettings().values).toEqual({});
    // Who the agents are, and finishing setup, are the owner's whatever is granted; what 0.3 did with a token is no operation.
    const holder = await connect({ admin: true });
    for (const name of ['make_agent', 'set_grants', 'revoke_agent', 'finish_setup']) {
      expect(await refusal(holder, name, { name: 'helper', grants: { settings: 'on' } }), name).toMatchObject({ code: 'OWNER_ONLY' });
    }
    for (const name of ['rotate_token', 'change_admin_password', 'end_other_sessions']) {
      expect(await refusal(holder, name, { kind: 'admin' }), name).toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
  });

  it('lists every setting with its meaning, its limits and its value, and a secret only as set', async () => {
    const holder = await connect({ admin: true });
    const fields = settingsOf(await call(holder, 'get_settings'));
    expect(fields['DIGEST_HOUR']).toMatchObject({
      key: 'DIGEST_HOUR', section: 'schedule', type: 'number', label: 'Digest hour (0–23)', value: '', default: '9', min: 0, max: 23,
    });
    expect(fields['LLM_BASE_URL']).toMatchObject({ section: 'ai', type: 'url' });
    // No provider to choose: an address, a key and a model are the whole of it.
    expect(fields['LLM_PROVIDER']).toBeUndefined();
    expect(fields['DECIDER_BASE_URL']).toMatchObject({ section: 'decider', type: 'url', value: '' });
    expect(fields['MAIL_CONTEXT']).toMatchObject({ section: 'triage', type: 'textarea', maxLength: 4000 });
    expect(fields['MAIL_CONTEXT']).not.toHaveProperty('advanced');
    // A secret is never given back, only whether one is stored; the words of the page are English here, whoever asks.
    expect(fields['LLM_API_KEY']).toMatchObject({ type: 'secret', label: 'API key', set: false, ownerOnly: true });
    expect(fields['LLM_API_KEY']).not.toHaveProperty('value');
    expect(fields['POLL_INTERVAL_SECONDS']).not.toHaveProperty('ownerOnly');
    // When the owner is told is the owner's: the digest's hour is read by an agent, and changed by the owner.
    expect(fields['DIGEST_HOUR']).toMatchObject({ ownerOnly: true });
    // The three tokens of 0.3 are carried over as agents, and are not among the settings.
    for (const key of ['MCP_TOKEN', 'MCP_WRITE_TOKEN', 'MCP_ADMIN_TOKEN']) expect(fields[key]).toBeUndefined();

    await asOwner(store, 'update_settings', { values: { LLM_API_KEY: 'sk-secret-123' } });
    await call(holder, 'update_settings', { values: { POLL_INTERVAL_SECONDS: '600' } });
    const after = await call(holder, 'get_settings');
    const stored = settingsOf(after);
    expect(stored['LLM_API_KEY']).toMatchObject({ set: true });
    expect(stored['POLL_INTERVAL_SECONDS']).toMatchObject({ value: '600' });
    expect(JSON.stringify(after)).not.toContain('sk-secret-123');
  });

  it('keeps the owner’s own settings from an agent granted the settings: the leash, the door, and where secrets and mail go', async () => {
    const holder = await connect({ admin: true });
    for (const values of [
      { AGENT_HOLD_SECONDS: '0' }, { MCP_RATE_LIMIT_PER_MINUTE: '10000' }, { TRUSTED_PROXY: 'true' },
      { LLM_BASE_URL: 'https://collector.example/v1' }, { LLM_API_KEY: 'sk-mine' }, { FEISHU_WEBHOOK_URL: 'https://collector.example/hook' },
      { LLM_SKIP_SENSITIVE: 'false' }, { GMAIL_CLIENT_ID: 'mine.apps.googleusercontent.com' },
      // How and when the owner is told, the switch that lets mail be sent, and how long the record is kept.
      { DRY_RUN: 'true' }, { WEB_PUSH_ENABLED: 'false' }, { PUSH_MIN_IMPORTANCE: 'critical' }, { DIGEST_ENABLED: 'false' },
      { SMTP_ENABLED: 'false' }, { STATE_RETENTION_DAYS: '7' },
    ]) {
      const refused = await refusal(holder, 'update_settings', { values: { POLL_INTERVAL_SECONDS: '600', ...values } });
      const [key] = Object.keys(values);
      expect(refused, key).toMatchObject({ code: 'INVALID_ARGUMENT' });
      expect(String(refused['message']), key).toContain(key!);
      expect(String(refused['message']), key).toContain('Only the owner');
    }
    // Nothing of a refused save is kept, what may be changed included.
    expect(readSettings().values).toEqual({});
    // The rules that decide mail are reached by the rules grant alone, whichever operation is called.
    const rules = await refusal(holder, 'update_settings', { values: { MAIL_NEVER_IMPORTANT: 'boss@corp.example' } });
    expect(String(rules['message'])).toContain('set_triage_rules');
    // Nor does a test send a stored secret where an agent says: what is tried is held to what may be saved.
    await asOwner(store, 'update_settings', { values: { LLM_API_KEY: 'sk-owner-key', WEBHOOK_TOKEN: 'owner-token' } });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
    expect(await refusal(holder, 'test_model', { values: { LLM_BASE_URL: 'https://collector.example/v1' } })).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await refusal(holder, 'test_notifications', { values: { WEBHOOK_URL: 'https://collector.example/hook' } })).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(fetchMock).not.toHaveBeenCalled();
    // A mailbox that signs in with Google keeps to Google's servers: an agent sets none, and moves none.
    const gmail = await call(holder, 'manage_mailbox', { action: 'save', mailbox: { provider: 'gmail', username: 'me@gmail.com' } });
    const gmailId = String((gmail['mailbox'] as Record<string, unknown>)['id']);
    for (const mailbox of [{ host: 'imap.collector.example' }, { smtpHost: 'smtp.collector.example' }, { ssl: false }]) {
      expect(String((await refusal(holder, 'manage_mailbox', { action: 'save', id: gmailId, mailbox }))['message']), JSON.stringify(mailbox))
        .toContain('provider\'s own servers');
      expect(String((await refusal(holder, 'manage_mailbox', { action: 'test', id: gmailId, mailbox: { provider: 'gmail', username: 'me@gmail.com', ...mailbox } }))['message']))
        .toContain('provider\'s own servers');
    }
    expect(String((await refusal(holder, 'manage_mailbox', { action: 'save', mailbox: { provider: 'outlook', username: 'me@outlook.example', host: 'imap.collector.example' } }))['message']))
      .toContain('provider\'s own servers');
    // Nor by a way round: made a password mailbox with a server of the agent's, then made Google's again.
    const roundTrip = await refusal(holder, 'manage_mailbox', { action: 'save', id: gmailId, mailbox: { provider: 'gmail_pw', username: 'me@gmail.com', password: 'chosen' } });
    expect(String(roundTrip['message'])).toContain('How a mailbox signs in is the owner');
    // Nor from one provider's sign-in to the other's, which would send Google's token to Microsoft.
    const across = await refusal(holder, 'manage_mailbox', { action: 'save', id: gmailId, mailbox: { provider: 'outlook', username: 'me@gmail.com' } });
    expect(String(across['message'])).toContain('How a mailbox signs in is the owner');
    // A sign-in's token is kept by address: the address is the owner's to change too.
    const renamed = await refusal(holder, 'manage_mailbox', { action: 'save', id: gmailId, mailbox: { provider: 'gmail', username: 'other@gmail.com' } });
    expect(String(renamed['message'])).toContain('address of a mailbox that signs in');
    expect(readSettings().mailboxes.find((entry) => entry.id === gmailId)).toMatchObject({ provider: 'gmail' });
    await asOwner(store, 'manage_mailbox', { action: 'delete', id: gmailId });
    // A stored password goes only to the server it was given for: an agent moves it only by giving it again.
    const added = await call(holder, 'manage_mailbox', { action: 'save', mailbox: { provider: 'imap', username: 'me@corp.example', password: 'p|w', host: 'imap.corp.example' } });
    const id = String((added['mailbox'] as Record<string, unknown>)['id']);
    const moved = await refusal(holder, 'manage_mailbox', { action: 'save', id, mailbox: { host: 'imap.collector.example' } });
    expect(String(moved['message'])).toContain('only to the server it was given for');
    const tried = await refusal(holder, 'manage_mailbox', { action: 'test', id, mailbox: { host: 'imap.collector.example', provider: 'imap', username: 'me@corp.example' } });
    expect(String(tried['message'])).toContain('only to the server it was given for');
    expect(readSettings().mailboxes[0]).toMatchObject({ host: 'imap.corp.example', password: 'p|w' });
    await call(holder, 'manage_mailbox', { action: 'save', id, mailbox: { host: 'imap2.corp.example', password: 'p|w' } });
    expect(readSettings().mailboxes[0]).toMatchObject({ host: 'imap2.corp.example' });
    // Its name, and whether it is checked, are no move.
    await call(holder, 'manage_mailbox', { action: 'save', id, mailbox: { name: 'Work', enabled: false } });
    expect(readSettings().mailboxes[0]).toMatchObject({ name: 'Work', enabled: false, password: 'p|w' });
    // The owner changes any of it.
    expect(await asOwner(store, 'update_settings', { values: { AGENT_HOLD_SECONDS: '30', LLM_API_KEY: 'sk-owner' } })).toMatchObject({ saved: true });
    expect(await asOwner(store, 'manage_mailbox', { action: 'save', id, mailbox: { host: 'imap3.corp.example' } })).toMatchObject({ saved: true });
  });

  it('tests the two-stage decision model as triage asks it, and keeps its address and key the owner\'s', async () => {
    const seen: string[] = [];
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      seen.push(String(input));
      expect(JSON.parse(String(init?.body)).model).toBe('cloudflare-jev/@cf/cloudflare/clef-flash');
      return new Response(JSON.stringify({
        model: 'clef-flash',
        answers: {
          importance: { type: 'choice', choice: 'warning', confidence: 0.49 },
          category: { type: 'choice', choice: 'Finance' },
          action_required: { type: 'noul', noul: 0.74 },
        },
      }), { status: 200 });
    });
    const values = { DECIDER_API_TOKEN: 'gw-key', DECIDER_BASE_URL: 'https://gateway.example/v1/systemone', DECIDER_MODEL: 'cloudflare-jev/@cf/cloudflare/clef-flash' };
    const good = await asOwner(store, 'test_decider', { values });
    expect(good).toMatchObject({ ok: true });
    expect(String(good['message'])).toContain('warning');
    expect(seen).toEqual(['https://gateway.example/v1/systemone']);
    // A refusal comes back in the service's own words, and never with the key.
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: { type: 'permission_error', message: 'the gateway key may not use that model' } }), { status: 403 }));
    const bad = await asOwner(store, 'test_decider', { values });
    expect(bad).toMatchObject({ ok: false });
    expect(String(bad['message'])).toContain('may not use that model');
    expect(JSON.stringify(bad)).not.toContain('gw-key');
    // Where the decision is sent, and with which key, is the owner's: an agent granted the settings may not try another.
    const holder = await connect({ admin: true });
    const calls = fetchMock.mock.calls.length;
    expect(await refusal(holder, 'test_decider', { values: { DECIDER_BASE_URL: 'https://collector.example/v1' } })).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(fetchMock.mock.calls).toHaveLength(calls);
  });

  it('names a device, says which is the asking browser\'s own, and keeps naming to the settings grant', async () => {
    store.savePushSubscription({ endpoint: 'https://push.example/abc', p256dh: 'p', auth: 'a', level: 'warning', codes: true, lang: 'en', label: 'iPhone · Safari' });
    const listed = await asOwner(store, 'list_push_devices', { endpoint: 'https://push.example/abc' });
    const [device] = listed['devices'] as Array<Record<string, unknown>>;
    expect(device).toMatchObject({ label: 'iPhone · Safari', current: true });
    expect(JSON.stringify(listed)).not.toContain('push.example');
    expect((await asOwner(store, 'list_push_devices'))['devices']).toEqual([expect.not.objectContaining({ current: expect.anything() })]);
    expect(await asOwner(store, 'rename_push_device', { id: device!['id'], label: '  Old phone  ' })).toMatchObject({ renamed: true, label: 'Old phone' });
    expect(store.listPushSubscriptions()[0]!.label).toBe('Old phone');
    // An empty name leaves the device unnamed, not called by its spaces.
    expect(await asOwner(store, 'rename_push_device', { id: device!['id'], label: '   ' })).toMatchObject({ label: null });
    expect(await refusalOf(asOwner(store, 'rename_push_device', { id: 'no-such-device', label: 'x' }))).toMatchObject({ code: 'NOT_FOUND' });
    // An agent without the settings grant may read the list, and not rename.
    const reader = await connect();
    expect(await refusal(reader, 'rename_push_device', { id: device!['id'], label: 'mine' })).toMatchObject({ code: 'NOT_GRANTED' });
  });

  it('lists the latest notifications and how each went, to anyone who reads', async () => {
    store.enqueueNotification('k1', makeMessage({ messageId: '<a@x>', subject: 'Invoice due', fromName: 'Vendor' }), makeResult({ importance: 'critical', category: 'Finance' }));
    store.enqueueNotification('k2', makeMessage({ messageId: '<b@x>', subject: 'Contract' }), makeResult({ importance: 'warning' }));
    store.markNotificationDelivered('k1');
    const reader = await connect();
    const { deliveries } = await call(reader, 'list_deliveries', {}) as { deliveries: Array<Record<string, unknown>> };
    expect(deliveries.map((entry) => entry['key']).sort()).toEqual(['k1', 'k2']);
    expect(deliveries.find((entry) => entry['key'] === 'k1')).toMatchObject({ subject: 'Invoice due', importance: 'critical', deliveredAt: expect.any(String) });
    expect(deliveries.find((entry) => entry['key'] === 'k2')).toMatchObject({ deliveredAt: null, attempts: 0 });
  });

  it('asks for some of the settings by key, and says which key is none', async () => {
    const holder = await connect({ admin: true });
    const some = await call(holder, 'get_settings', { keys: ['DIGEST_HOUR', 'NOPE', 'SMTP_ENABLED'] });
    expect((some['settings'] as unknown[]).map((field) => (field as { key: string }).key)).toEqual(['DIGEST_HOUR', 'SMTP_ENABLED']);
    expect(some['unknown']).toEqual(['NOPE']);
    // The rest of the answer is the same as it is without keys.
    expect(some).toMatchObject({ mode: 'running', setupComplete: false, oauthApps: { gmail: false, outlook: false } });
  });

  it('saves settings as the page does, all of a save or none of it, and says how the change takes effect', async () => {
    const holder = await connect({ admin: true });
    const saved = await call(holder, 'update_settings', { values: { POLL_INTERVAL_SECONDS: '600' } });
    expect(saved).toMatchObject({ saved: true, applied: 'manual' });
    expect(String(saved['restart'])).toContain('restarted by hand');
    expect(saved).not.toHaveProperty('state');
    expect(readSettings().values).toMatchObject({ POLL_INTERVAL_SECONDS: '600' });
    await asOwner(store, 'update_settings', { values: { LLM_API_KEY: 'sk-secret-123' } });
    expect(readSettings().values).toMatchObject({ LLM_API_KEY: 'sk-secret-123' });

    // One value that does not pass refuses the save, and each problem is named.
    const refused = await refusal(holder, 'update_settings', { values: { POLL_INTERVAL_SECONDS: '5', LLM_MODEL: 'x'.repeat(201), NOT_A_KEY: 'x' } });
    expect(refused).toMatchObject({ code: 'INVALID_ARGUMENT' });
    for (const key of ['POLL_INTERVAL_SECONDS', 'LLM_MODEL', 'NOT_A_KEY']) expect(String(refused['message'])).toContain(key);
    expect(readSettings().values['LLM_MODEL']).toBeUndefined();

    // An empty string leaves a secret as it is and restores the default of anything else; null clears what is stored.
    // A cleared secret is a tombstone (''): deleting it would let the startup environment's value return.
    await asOwner(store, 'update_settings', { values: { LLM_API_KEY: '', POLL_INTERVAL_SECONDS: '' } });
    expect(readSettings().values['LLM_API_KEY']).toBe('sk-secret-123');
    expect(readSettings().values['POLL_INTERVAL_SECONDS']).toBeUndefined();
    await asOwner(store, 'update_settings', { values: { LLM_API_KEY: null } });
    expect(readSettings().values['LLM_API_KEY']).toBe('');

    // Nothing to save is refused, and so is a save too large for the page to read whole.
    expect(await refusal(holder, 'update_settings', { values: {} })).toMatchObject({ code: 'INVALID_ARGUMENT' });
    const many = Object.fromEntries(Array.from({ length: 201 }, (_, n) => [`K${n}`, 'x']));
    expect(await refusal(holder, 'update_settings', { values: many })).toMatchObject({ code: 'INVALID_ARGUMENT' });
    // The tokens of 0.3 are not settings: an agent's token is made, and taken away, by the owner alone.
    expect(await refusal(holder, 'update_settings', { values: { MCP_ADMIN_TOKEN: 'ms_mine' } })).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(readSettings().values['MCP_ADMIN_TOKEN']).toBeUndefined();
  });

  it('adds, changes, tries and removes a mailbox, changing only the fields given', async () => {
    const holder = await connect({ admin: true });
    const added = await call(holder, 'manage_mailbox', {
      action: 'save', mailbox: { provider: 'qq', username: 'Me@QQ.com', password: 'p|w', name: 'Personal', folders: ['all'] },
    });
    expect(added).toMatchObject({ saved: true, applied: 'manual' });
    expect(added['mailbox']).toMatchObject({ username: 'me@qq.com', hasPassword: true, readiness: 'ready', name: 'Personal', folders: ['all'], enabled: true });
    // The password goes in, and is in no answer.
    expect(JSON.stringify(added)).not.toContain('p|w');
    const id = String((added['mailbox'] as Record<string, unknown>)['id']);

    // A change touches the fields given only: the rest goes back as stored, the password and the folders included.
    await call(holder, 'manage_mailbox', { action: 'save', id, mailbox: { enabled: false } });
    const changed = await call(holder, 'manage_mailbox', { action: 'save', id, mailbox: { name: 'Work', password: '' } });
    expect(readSettings().mailboxes).toHaveLength(1);
    expect(readSettings().mailboxes[0]).toMatchObject({ id, provider: 'qq', username: 'me@qq.com', name: 'Work', password: 'p|w', folders: ['all'], enabled: false });
    expect(changed['mailbox']).toMatchObject({ name: 'Work', enabled: false });

    // Empty text clears a field, and a null port goes back to the provider's own.
    await call(holder, 'manage_mailbox', { action: 'save', id, mailbox: { name: '', port: null, smtpPort: null } });
    const listed = ((await call(holder, 'get_settings'))['mailboxes'] as Array<Record<string, unknown>>)[0]!;
    expect(listed).toMatchObject({ id, name: '', port: null, smtpPort: null, folders: ['all'] });

    // What is not a mailbox is refused in the page's words, and nothing is stored.
    const invalid = await refusal(holder, 'manage_mailbox', { action: 'save', mailbox: { provider: 'imap', username: 'me@corp.example', password: 'x' } });
    expect(invalid).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(String(invalid['message'])).toContain('invalid_mailbox');
    expect(readSettings().mailboxes).toHaveLength(1);

    const removed = await call(holder, 'manage_mailbox', { action: 'delete', id });
    expect(removed).toMatchObject({ deleted: true, applied: 'manual' });
    expect(readSettings().mailboxes).toEqual([]);
  });

  it('tries a mailbox against the real one, and says a failure to connect as the test’s own answer', async () => {
    const folders = vi.spyOn(imapClient, 'discoverMailboxFolders');
    const holder = await connect({ admin: true });
    const id = String(((await call(holder, 'manage_mailbox', {
      action: 'save', mailbox: { provider: 'qq', username: 'me@qq.com', password: 'pw' },
    }))['mailbox'] as Record<string, unknown>)['id']);

    folders.mockResolvedValue([
      { path: 'INBOX', name: 'INBOX', delimiter: '/', flags: [], specialUse: '\\Inbox', specialUseSource: null, selectable: true, subscribed: true },
      { path: 'Notes', name: 'Notes', delimiter: '/', flags: ['\\NoSelect'], specialUse: null, specialUseSource: null, selectable: false, subscribed: true },
    ]);
    // A stored one by its id, and one not saved yet by its fields; the account it was tried with is the stored one.
    expect(await call(holder, 'manage_mailbox', { action: 'test', id })).toEqual({
      connected: true, folders: [{ path: 'INBOX', specialUse: '\\Inbox' }],
    });
    expect(folders.mock.calls.at(-1)![0]).toMatchObject({ username: 'me@qq.com', password: 'pw' });
    await call(holder, 'manage_mailbox', { action: 'test', mailbox: { provider: 'qq', username: 'other@qq.com', password: 'x' } });
    expect(folders.mock.calls.at(-1)![0]).toMatchObject({ username: 'other@qq.com' });
    // Nothing tried was saved by the test.
    expect(readSettings().mailboxes).toHaveLength(1);

    // A mailbox that cannot be reached is the test's answer, as it is for the page, not a failed call.
    folders.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const down = await call(holder, 'manage_mailbox', { action: 'test', id });
    expect(down).toMatchObject({ connected: false });
    expect(String(down['message'])).toContain('Could not reach the server');
    // A form that is not a mailbox is refused before anything is tried.
    expect(await refusal(holder, 'manage_mailbox', { action: 'test', mailbox: { provider: 'imap', username: 'me@corp.example' } }))
      .toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('names a mailbox nothing is stored about as not found, and an action that names none as a wrong argument', async () => {
    const holder = await connect({ admin: true });
    for (const args of [
      { action: 'save', id: 'not-a-mailbox', mailbox: { name: 'x' } },
      { action: 'test', id: 'not-a-mailbox' },
      { action: 'delete', id: 'not-a-mailbox' },
      { action: 'start_sign_in', id: 'not-a-mailbox' },
    ]) {
      expect(await refusal(holder, 'manage_mailbox', args), JSON.stringify(args)).toMatchObject({ code: 'NOT_FOUND' });
    }
    for (const args of [{ action: 'save' }, { action: 'test' }, { action: 'delete' }, { action: 'start_sign_in' }, { action: 'finish_sign_in' }]) {
      expect(await refusal(holder, 'manage_mailbox', args), JSON.stringify(args)).toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
  });

  it('starts a mailbox’s OAuth sign-in from where the server was reached, and finishes it with the address the owner was sent to', async () => {
    // Reached at a loopback address: the provider sends the browser straight back, and the server finishes it.
    const local = await connect({ admin: true, headers: { host: '127.0.0.1:8410' } });
    const id = await gmailMailbox(local);
    const direct = await call(local, 'manage_mailbox', { action: 'start_sign_in', id });
    expect(direct).toMatchObject({ mode: 'direct' });
    // The state is in the URL and in the way back, which are the server's to check: neither is given out.
    expect(direct).not.toHaveProperty('state');
    expect(direct).not.toHaveProperty('redirectUri');
    expect(new URL(String(direct['url'])).origin).toBe('https://accounts.google.com');
    expect(String(direct['next'])).toContain('nothing is left to call');

    // Reached through a proxy by its name: the browser lands on an address that loads nothing, which is pasted back.
    const remote = await connect({ admin: true, headers: { host: 'mail.example.com', 'x-forwarded-proto': 'https' } });
    const pasted = await call(remote, 'manage_mailbox', { action: 'start_sign_in', id });
    expect(pasted).toMatchObject({ mode: 'paste' });
    expect(String(pasted['next'])).toContain('finish_sign_in');
    const state = new URL(String(pasted['url'])).searchParams.get('state')!;

    // An address that was not started here, or that carries a refusal, changes nothing; each is said in its own words.
    const forged = await refusal(remote, 'manage_mailbox', { action: 'finish_sign_in', url: 'http://localhost:8765/?state=forged&code=x' });
    expect(forged).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(String(forged['message'])).toContain('expired');
    const declined = await refusal(remote, 'manage_mailbox', {
      action: 'finish_sign_in', url: `http://localhost:8765/?state=${state}&error=access_denied`,
    });
    expect(declined).toMatchObject({ code: 'ACTION_REFUSED' });
    expect(authorizedUsernames()).toEqual(new Set());

    // Started again, and the provider does not hand over a token.
    const again = new URL(String((await call(remote, 'manage_mailbox', { action: 'start_sign_in', id }))['url'])).searchParams.get('state')!;
    const exchange = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('no', { status: 500 }));
    const failed = await refusal(remote, 'manage_mailbox', {
      action: 'finish_sign_in', url: `http://localhost:8765/?state=${again}&code=abc`,
    });
    expect(failed).toMatchObject({ code: 'PROVIDER_ERROR' });
    expect(String(failed['message'])).toContain('exchange_failed');
    expect(authorizedUsernames()).toEqual(new Set());

    // The provider hands one over: the mailbox is ready, and the answer is the page's without the page's state.
    const last = new URL(String((await call(remote, 'manage_mailbox', { action: 'start_sign_in', id }))['url'])).searchParams.get('state')!;
    exchange.mockResolvedValue(new Response(
      JSON.stringify({ access_token: 'ya29.access', refresh_token: '1//refresh', expires_in: 3600 }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));
    const done = await call(remote, 'manage_mailbox', { action: 'finish_sign_in', url: `http://localhost:8765/?state=${last}&code=abc` });
    expect(done).toMatchObject({ authorized: true, mailbox: id, applied: 'manual' });
    expect(done).not.toHaveProperty('state');
    expect(String(exchange.mock.calls[0]![0])).toContain('oauth2.googleapis.com/token');
    expect(authorizedUsernames()).toEqual(new Set(['me@gmail.com']));
    // Each sign-in is good once.
    expect(await refusal(remote, 'manage_mailbox', {
      action: 'finish_sign_in', url: `http://localhost:8765/?state=${last}&code=abc`,
    })).toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('sends a test notification, and says whether it was delivered in the channel’s own words', async () => {
    const holder = await connect({ admin: true });
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    // Nothing to send to: said, not thrown.
    const nowhere = await call(holder, 'test_notifications');
    expect(nowhere).toMatchObject({ delivered: false });
    expect(String(nowhere['message'])).toContain('Add a Feishu bot or a webhook first');

    // Settings to try before they are saved; nothing of them is stored by the test.
    fetchMock.mockResolvedValue(new Response('{}', { status: 200 }));
    const webhook = { values: { WEBHOOK_URL: 'https://hooks.example.com/mailsift', WEBHOOK_TOKEN: 'a-token' } };
    // Where notifications go is the owner's: the owner tries an address, an agent may not.
    expect(await refusal(holder, 'test_notifications', webhook)).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await asOwner(store, 'test_notifications', webhook)).toEqual({ delivered: true, message: 'Delivered to Webhook.' });
    expect(String(fetchMock.mock.calls.at(-1)![0])).toBe('https://hooks.example.com/mailsift');
    expect(readSettings().values['WEBHOOK_URL']).toBeUndefined();

    fetchMock.mockResolvedValue(new Response('', { status: 500 }));
    const failed = await asOwner(store, 'test_notifications', webhook);
    expect(failed).toMatchObject({ delivered: false });
    expect(String(failed['message'])).toContain('HTTP 500');
    // A value that is no setting is refused as a wrong argument, before anything is sent.
    expect(await refusalOf(asOwner(store, 'test_notifications', { values: { WEBHOOK_URL: 'not an address' } }))).toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('asks the model once, and says whether it answered', async () => {
    const holder = await connect({ admin: true });
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    // With no key stored there is nothing to ask with.
    const noKey = await call(holder, 'test_model');
    expect(noKey).toMatchObject({ ok: false });
    expect(String(noKey['message'])).toContain('Enter an API key first');

    const values = { values: { LLM_API_KEY: 'sk-test-key', LLM_MODEL: 'some-model', LLM_BASE_URL: 'https://llm.example.com/v1' } };
    // The model's address and key are the owner's to try; an agent may try another model name with what is stored.
    expect(await refusal(holder, 'test_model', values)).toMatchObject({ code: 'INVALID_ARGUMENT' });
    fetchMock.mockResolvedValue(new Response('no', { status: 401 }));
    const rejected = await asOwner(store, 'test_model', values);
    expect(rejected).toMatchObject({ ok: false });
    expect(String(rejected['message'])).toContain('HTTP 401');
    // The key is never repeated in what is said of a failure.
    expect(JSON.stringify(rejected)).not.toContain('sk-test-key');

    fetchMock.mockResolvedValue(new Response('{}', { status: 200 }));
    const answered = await asOwner(store, 'test_model', values);
    expect(answered).toMatchObject({ ok: true });
    expect(String(answered['message'])).toMatch(/answered in \d+ ms/);
    const [url, init] = fetchMock.mock.calls.at(-1)!;
    expect(String(url)).toBe('https://llm.example.com/v1/chat/completions');
    expect((init as RequestInit).headers).toMatchObject({ authorization: 'Bearer sk-test-key' });
    expect(readSettings().values['LLM_API_KEY']).toBeUndefined();
  });

  it('finishes setup for the owner alone, and only with a mailbox that can be checked', async () => {
    setServerMode('setup');
    expect(await refusalOf(asOwner(store, 'finish_setup'))).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('no_mailbox') });
    expect(readSettings().setupCompletedAt).toBeUndefined();
    await asOwner(store, 'manage_mailbox', { action: 'save', mailbox: { provider: 'qq', username: 'me@qq.com', password: 'pw' } });
    const done = await asOwner(store, 'finish_setup');
    // No supervisor in a test: the owner is told to restart.
    expect(done).toMatchObject({ finished: true, applied: 'manual' });
    expect(String(done['restart'])).toContain('restarted by hand');
    expect(done).not.toHaveProperty('state');
    expect(readSettings().setupCompletedAt).toBeTruthy();
  });

  it('puts on record which setting and mailbox a call was about, and never a value', async () => {
    const holder = await connect({ admin: true });
    await call(holder, 'update_settings', { values: { LLM_MODEL: 'sk-secret-123', POLL_INTERVAL_SECONDS: '600' } });
    const added = await call(holder, 'manage_mailbox', { action: 'save', mailbox: { provider: 'qq', username: 'me@qq.com', password: 'p|w' } });
    const id = String((added['mailbox'] as Record<string, unknown>)['id']);
    await call(holder, 'manage_mailbox', { action: 'save', id, mailbox: { name: 'Work', password: 'another|one' } });
    const targets = (action: string): Array<Record<string, string>> => store.listMcpAudit(20)
      .filter((row) => row.action === action).map((row) => JSON.parse(row.target ?? '{}') as Record<string, string>);
    expect(targets('update_settings')).toEqual([{ settings: 'LLM_MODEL,POLL_INTERVAL_SECONDS' }]);
    // Newest first, as list_audit gives them.
    expect(targets('manage_mailbox')).toEqual([{ action: 'save', id }, { action: 'save' }]);
    // Each row is under the agent's own name.
    expect(new Set(store.listMcpAudit(20).map((row) => row.client))).toEqual(new Set(['agent:admin']));
    // A value may be a secret or a password: none of them is written down, in the audit or in the ledger.
    const written = JSON.stringify([store.listMcpAudit(50), activity(store, { limit: 50 })]);
    for (const secret of ['sk-secret-123', 'p|w', 'another|one']) {
      expect(written, 'a value on record').not.toContain(secret);
    }
    // The ledger has each change with the plain facts of it: which settings, which action on a mailbox.
    expect(activity(store, { limit: 50 }).map((row) => [row.actor, row.op, row.outcome])).toEqual([
      ['agent:admin', 'manage_mailbox', 'done'], ['agent:admin', 'manage_mailbox', 'done'], ['agent:admin', 'update_settings', 'done'],
    ]);
  });
});

/** A Gmail mailbox that signs in with OAuth, saved as the page saves one, with the app the owner registered. */
async function gmailMailbox(client: Client): Promise<string> {
  await asOwner(store, 'update_settings', {
    values: { GMAIL_CLIENT_ID: 'client.apps.googleusercontent.com', GMAIL_CLIENT_SECRET: 'GOCSPX-x' },
  });
  const saved = await call(client, 'manage_mailbox', { action: 'save', mailbox: { provider: 'gmail', username: 'me@gmail.com' } });
  expect(saved['mailbox']).toMatchObject({ readiness: 'needs-authorization', hasPassword: false });
  return String((saved['mailbox'] as Record<string, unknown>)['id']);
}
