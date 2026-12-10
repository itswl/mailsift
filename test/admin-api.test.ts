import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './setup.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ADMIN_COOKIE, adminSessionOf, callAdmin, routeAdmin, settingsCatalog } from '../src/admin-api.js';
import { TRIAGE_RULE_KEYS } from '../src/settings-catalog.js';
import { routeSite } from '../src/site.js';
import { StateStore } from '../src/services/state.js';
import {
  adminPasswordSet, adminSessionValid, closeSettingsStore, issueSetupCode, readSettings, signInAdmin, startAdminSession, updateSettings,
} from '../src/services/settings-store.js';
import type { WebResponse } from '../src/web-http.js';
import { jsonOf, localUrl, makeRequest } from './helpers.js';
import { onMailboxesChanged, onRestartRequested, resetRuntimeControl, restartState, setServerMode } from '../src/services/runtime-control.js';
import { rememberBootState } from '../src/services/settings-runtime.js';
import { authorizedUsernames } from '../src/imap/auth.js';
import { loadConfig, setSettingsAccounts, type Account } from '../src/config.js';
import { healthReport } from '../src/mcp.js';

let dir: string;
let store: StateStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mailsift-admin-'));
  process.env.STATE_DB_PATH = join(dir, 'mailsift.db');
  process.env.MAILSIFT_KEY_FILE = join(dir, 'mailsift.key');
  store = new StateStore(':memory:');
  resetRuntimeControl();
});

afterEach(() => {
  vi.restoreAllMocks();
  store.close();
  closeSettingsStore();
  setSettingsAccounts(undefined);
  resetRuntimeControl();
  rmSync(dir, { recursive: true, force: true });
});

/**
 * The settings action layer (admin-api.ts): what the settings operations run,
 * and the three things a request reaches directly because they make or change
 * the owner's own session. A call here is one of its routes, answered for the
 * administrator session the request's cookie carries, as the site hands one
 * on. Who may ask an operation for a setting is the gate's
 * (test/mcp-settings.test.ts, test/ops-gate.test.ts); signing in and the
 * page's own addresses are the site's (test/site.test.ts).
 */
let cookie = '';
let client = 0;

type Called = { answer: WebResponse; json: Record<string, unknown> };

function requestTo(path: string, options: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const method = options.method ?? (options.body !== undefined ? 'POST' : 'GET');
  return makeRequest({
    method, url: path,
    headers: {
      host: '127.0.0.1:8410',
      ...(cookie ? { cookie } : {}),
      ...(method === 'POST' ? { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' } : {}),
      ...(options.headers ?? {}),
    },
    ...(options.body !== undefined ? { body: options.body } : {}),
  });
}

/** One route of the settings layer, for whoever the cookie says is signed in. */
async function call(path: string, options: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Called> {
  const req = requestTo(path, options);
  const answer = await routeAdmin(req, localUrl(path), {
    lang: 'en', nonce: '', client: `client-${client}`, version: 'test', admin: adminSessionOf(req),
  });
  if (!answer) throw new Error(`${path} is not a route of the settings layer`);
  return { answer, json: jsonOf(answer) };
}

/** One request to the server that has a settings store behind it: where the owner is known by the password. */
async function site(path: string, options: { method?: string; body?: unknown; headers?: Record<string, string>; setupMode?: boolean } = {}): Promise<Called> {
  const answer = await routeSite(requestTo(path, options), localUrl(path), store, {
    owner: 'password', origin: `client-${client}`, ...(options.setupMode ? { setupMode: true } : {}),
  });
  return { answer, json: jsonOf(answer) };
}

async function claim(): Promise<void> {
  const code = issueSetupCode()!;
  const { answer } = await call('/api/admin/claim', { body: { code, password: 'a long password' } });
  expect(answer.status).toBe(200);
  cookie = String(answer.cookie).split(';')[0]!;
}

// Each test is its own client, so the per-client limits on claiming do not carry over.
beforeEach(() => { cookie = ''; client += 1; });

describe('a server nobody has claimed', { timeout: 30_000 }, () => {
  it('says so to the page before anyone is signed in, and the claim needs the code', async () => {
    setServerMode('setup');
    // What the page asks first: until a password is chosen it is the claim form.
    const before = await site('/v1/session', { setupMode: true });
    expect(before.json['result']).toMatchObject({ claimed: false, signedIn: false, password: true, setupFinished: false, mode: 'setup' });
    issueSetupCode();
    const wrong = await call('/api/admin/claim', { body: { code: 'AAAA-BBBB-CCCC-DDDD', password: 'a long password' } });
    expect(wrong.answer.status).toBe(401);
    const weak = await call('/api/admin/claim', { body: { code: 'x', password: 'short' } });
    expect(weak.answer.status).toBe(400);
    await claim();
    expect(cookie).toMatch(/^mailsift_admin=/);
    const again = await call('/api/admin/claim', { body: { code: 'x', password: 'a long password' } });
    expect(again.answer.status).toBe(409);
    expect((await site('/v1/session', { setupMode: true })).json['result']).toMatchObject({ claimed: true, signedIn: true });
  });

  it('refuses a claim another site started', async () => {
    const code = issueSetupCode()!;
    // The claim is reached at /auth/claim, where the site refuses what another site's page started.
    const { answer } = await site('/auth/claim', {
      body: { code, password: 'a long password' }, headers: { 'sec-fetch-site': 'cross-site' },
    });
    expect(answer.status).toBe(403);
    expect(answer.cookie).toBeUndefined();
    expect(adminPasswordSet()).toBe(false);
  });
});

describe('the settings API', { timeout: 30_000 }, () => {
  it('answers only an administrator session, and is no address of the site', async () => {
    await claim();
    const session = cookie;
    const signedIn = await call('/api/admin/state');
    expect(signedIn.answer.status).toBe(200);
    cookie = '';
    const signedOut = await call('/api/admin/state');
    expect(signedOut.answer.status).toBe(401);
    expect(signedOut.json['error']['code']).toBe('admin_required');
    // A cookie that is no session of the administrator's is nobody's.
    const forged = await call('/api/admin/settings', { body: { values: { LOG_LEVEL: 'debug' } }, headers: { cookie: `${ADMIN_COOKIE}=not-a-session` } });
    expect(forged.answer.status).toBe(401);
    expect(readSettings().values['LOG_LEVEL']).toBeUndefined();
    // The settings are reached through the operations (get_settings, update_settings, manage_mailbox). The routes
    // behind them are not addresses of the site: a request for one finds the page, or nothing, signed in or not.
    cookie = session;
    expect((await site('/api/admin/state')).answer).toMatchObject({ status: 303, headers: { location: '/' } });
    const posted = await site('/api/admin/settings', { body: { values: { LOG_LEVEL: 'debug' } } });
    expect(posted.answer.status).toBe(404);
    expect(readSettings().values['LOG_LEVEL']).toBeUndefined();
  });

  it('answers a caller the gate let through as the administrator, without a session', async () => {
    await claim();
    cookie = '';
    const holder = { client: 'an-agent', adminByToken: true };
    const state = await callAdmin('/api/admin/state', undefined, holder);
    expect(state.status).toBe(200);
    // It is never a session: nothing is set aside for the caller.
    expect(state.cookie).toBeUndefined();
    // The tokens of 0.3 are agents now: the state says nothing of them.
    expect(jsonOf(state)).not.toHaveProperty('tokens');
    const saved = await callAdmin('/api/admin/settings', { values: { DIGEST_HOUR: '8' } }, holder);
    expect(saved.status).toBe(200);
    expect(readSettings().values['DIGEST_HOUR']).toBe('8');
  });

  it('validates a save, stores it, and never sends a secret back', async () => {
    setServerMode('setup');
    await claim();
    const bad = await call('/api/admin/settings', { body: { values: { POLL_INTERVAL_SECONDS: '5', NOT_A_KEY: 'x' } } });
    expect(bad.answer.status).toBe(400);
    expect(Object.keys(bad.json['error']['errors'] as object).sort()).toEqual(['NOT_A_KEY', 'POLL_INTERVAL_SECONDS']);
    const ok = await call('/api/admin/settings', { body: { values: { POLL_INTERVAL_SECONDS: '900', LLM_API_KEY: 'sk-secret-123' } } });
    expect(ok.answer.status).toBe(200);
    expect(ok.json['applied']).toBe('none');
    expect(String(ok.answer.body)).not.toContain('sk-secret-123');
    const state = (await call('/api/admin/state')).json;
    expect(state['values']).toMatchObject({ POLL_INTERVAL_SECONDS: '900' });
    expect(state['secrets']).toMatchObject({ LLM_API_KEY: true });
    expect(JSON.stringify(state)).not.toContain('sk-secret-123');
    // Leaving a secret empty keeps it; null clears it; '' resets a value to its default.
    // A cleared secret is a tombstone (''): deleting the key would let the
    // value the environment held at startup come back into use.
    await call('/api/admin/settings', { body: { values: { LLM_API_KEY: '', POLL_INTERVAL_SECONDS: '' } } });
    expect(readSettings().values['LLM_API_KEY']).toBe('sk-secret-123');
    expect(readSettings().values['POLL_INTERVAL_SECONDS']).toBeUndefined();
    await call('/api/admin/settings', { body: { values: { LLM_API_KEY: null } } });
    expect(readSettings().values['LLM_API_KEY']).toBe('');
    // During setup the values are applied in place.
    await call('/api/admin/settings', { body: { values: { DIGEST_HOUR: '7' } } });
    expect(process.env.DIGEST_HOUR).toBe('7');
  });

  it('cannot write one of the tokens of 0.3 through the field list', async () => {
    await claim();
    // No setting any more: an agent's token is made, and taken away, by the owner alone.
    const attempt = await call('/api/admin/settings', { body: { values: { MCP_TOKEN: 'mine', MCP_ADMIN_TOKEN: 'mine' } } });
    expect(attempt.answer.status).toBe(400);
    expect(Object.keys(attempt.json['error']['errors'] as object).sort()).toEqual(['MCP_ADMIN_TOKEN', 'MCP_TOKEN']);
    expect(readSettings().values['MCP_TOKEN']).toBeUndefined();
    expect(readSettings().values['MCP_ADMIN_TOKEN']).toBeUndefined();
    // And there is no route that makes one.
    const rotate = await call('/api/admin/tokens/rotate', { body: { kind: 'admin' } });
    expect(rotate.answer.status).toBe(404);
    expect(readSettings().values).toEqual({});
  });

  it('puts in place at once a setting that is read where it is used, and asks for no restart for it', async () => {
    await claim();
    // Set up and running: most settings take effect through a restart.
    setServerMode('running');
    updateSettings((doc) => { doc.setupCompletedAt = new Date().toISOString(); });
    rememberBootState(readSettings(), authorizedUsernames());
    const live = await call('/api/admin/settings', { body: { values: { AGENT_HOLD_SECONDS: '45', AGENT_INSTRUCTIONS: 'Archive receipts.' } } });
    expect(live.json).toMatchObject({ saved: true, applied: 'none' });
    expect(process.env.AGENT_HOLD_SECONDS).toBe('45');
    expect(process.env.AGENT_INSTRUCTIONS).toBe('Archive receipts.');
    // One the service read as it started still needs the restart, and is not put into this process.
    const restart = await call('/api/admin/settings', { body: { values: { DIGEST_HOUR: '7' } } });
    expect(restart.json).toMatchObject({ applied: 'manual' });
    expect(process.env.DIGEST_HOUR).toBeUndefined();
    // Cleared, a live one goes back to its default at once.
    await call('/api/admin/settings', { body: { values: { AGENT_HOLD_SECONDS: '', AGENT_INSTRUCTIONS: '' } } });
    expect(process.env.AGENT_HOLD_SECONDS).toBeUndefined();
    expect(process.env.AGENT_INSTRUCTIONS).toBeUndefined();
    // The list of settings says which are which, and under which heading each stands.
    const fields = settingsCatalog('en');
    expect(fields.find((field) => field['key'] === 'AGENT_HOLD_SECONDS')).toMatchObject({ section: 'agents', sectionTitle: 'Agents', live: true, default: '120', min: 0, max: 900 });
    expect(fields.find((field) => field['key'] === 'DIGEST_HOUR')).not.toHaveProperty('live');
    expect(settingsCatalog('zh-CN').find((field) => field['key'] === 'AGENT_HOLD_SECONDS')).toMatchObject({ sectionTitle: '智能体' });
    expect(fields.find((field) => field['key'] === 'PUSH_MIN_IMPORTANCE')).toMatchObject({
      options: ['critical', 'warning', 'info'], choices: expect.arrayContaining([expect.objectContaining({ value: 'critical', label: expect.any(String) })]),
    });
  });

  it('hands a mailbox added, changed or removed to the running service, with no restart', async () => {
    await claim();
    setServerMode('running');
    updateSettings((doc) => {
      doc.setupCompletedAt = new Date().toISOString();
      doc.mailboxes.push({ id: 'qq', provider: 'qq', username: 'me@qq.com', password: 'pw', enabled: true });
    });
    rememberBootState(readSettings(), authorizedUsernames());
    const handed: string[][] = [];
    onMailboxesChanged((accounts: Account[]) => { handed.push(accounts.map((account) => account.username)); });

    const added = await call('/api/admin/mailboxes/save', { body: { mailbox: { provider: '163', username: 'me@163.com', password: 'pw' } } });
    expect(added.json).toMatchObject({ saved: true, applied: 'none' });
    expect(handed).toEqual([['me@qq.com', 'me@163.com']]);
    // Everything that reads the mailboxes as it works has the new one, and nothing waits for a restart.
    expect(loadConfig().accounts.map((account) => account.username)).toEqual(['me@qq.com', 'me@163.com']);
    expect(restartState()).toEqual({ pending: false, manual: false });

    // Saved as it is, it is handed over no second time.
    const id = String((added.json['mailbox'] as Record<string, unknown>)['id']);
    await call('/api/admin/mailboxes/save', { body: { id, mailbox: { provider: '163', username: 'me@163.com' } } });
    expect(handed).toHaveLength(1);
    // Changed, or switched off, it is.
    await call('/api/admin/mailboxes/save', { body: { id, mailbox: { provider: '163', username: 'me@163.com', folders: ['INBOX'] } } });
    expect(handed.at(-1)).toEqual(['me@qq.com', 'me@163.com']);
    await call('/api/admin/mailboxes/save', { body: { id, mailbox: { provider: '163', username: 'me@163.com', enabled: false } } });
    expect(handed.at(-1)).toEqual(['me@qq.com']);
    expect(handed).toHaveLength(3);
    // Removed while switched off, it is gone from nothing that runs.
    const removed = await call('/api/admin/mailboxes/delete', { body: { id } });
    expect(removed.json).toMatchObject({ deleted: true, applied: 'none' });
    expect(handed).toHaveLength(3);
    // Removed while it is being checked, it is handed over too.
    const other = await call('/api/admin/mailboxes/save', { body: { mailbox: { provider: '126', username: 'me@126.com', password: 'pw' } } });
    expect(handed.at(-1)).toEqual(['me@qq.com', 'me@126.com']);
    const gone = await call('/api/admin/mailboxes/delete', { body: { id: (other.json['mailbox'] as Record<string, unknown>)['id'] } });
    expect(gone.json).toMatchObject({ deleted: true, applied: 'none' });
    expect(handed.at(-1)).toEqual(['me@qq.com']);
    expect(handed).toHaveLength(5);

    // A setting the service read as it started still restarts it, and a mailbox saved while that restart is coming waits
    // for it, even once the setting is back as it was.
    process.env.MAILSIFT_SUPERVISED = '1';
    onRestartRequested(() => undefined);
    const value = await call('/api/admin/settings', { body: { values: { DIGEST_HOUR: '7' } } });
    expect(value.json).toMatchObject({ applied: 'scheduled' });
    await call('/api/admin/settings', { body: { values: { DIGEST_HOUR: '' } } });
    expect(restartState().pending).toBe(true);
    const later = await call('/api/admin/mailboxes/save', { body: { mailbox: { provider: 'sina', username: 'me@sina.com', password: 'pw' } } });
    expect(later.json).toMatchObject({ applied: 'scheduled' });
    expect(handed).toHaveLength(5);
  });

  it('restarts for the last mailbox going away, and when no mail is being checked', async () => {
    await claim();
    setServerMode('running');
    updateSettings((doc) => {
      doc.setupCompletedAt = new Date().toISOString();
      doc.mailboxes.push({ id: 'qq', provider: 'qq', username: 'me@qq.com', password: 'pw', enabled: true });
    });
    rememberBootState(readSettings(), authorizedUsernames());
    const handed: Account[][] = [];
    onMailboxesChanged((accounts) => { handed.push(accounts); });
    // With none left the service serves the page alone, which only a start puts in place. No supervisor in a test: by hand.
    const removed = await call('/api/admin/mailboxes/delete', { body: { id: 'qq' } });
    expect(removed.json).toMatchObject({ deleted: true, applied: 'manual' });
    expect(handed).toEqual([]);

    // Serving the page alone, a first mailbox starts the checking, by a restart as well.
    resetRuntimeControl();
    setServerMode('idle');
    rememberBootState(readSettings(), authorizedUsernames());
    onMailboxesChanged((accounts) => { handed.push(accounts); });
    const first = await call('/api/admin/mailboxes/save', { body: { mailbox: { provider: 'qq', username: 'me@qq.com', password: 'pw' } } });
    expect(first.json).toMatchObject({ applied: 'manual' });
    expect(handed).toEqual([]);
  });

  it('keeps a mailbox password when the field is left empty, and checks the mailbox', async () => {
    setServerMode('setup');
    await claim();
    const missing = await call('/api/admin/mailboxes/save', { body: { mailbox: { provider: 'qq', username: 'me@qq.com' } } });
    expect(missing.answer.status).toBe(400);
    const noHost = await call('/api/admin/mailboxes/save', { body: { mailbox: { provider: 'imap', username: 'me@corp.example', password: 'x' } } });
    expect(noHost.answer.status).toBe(400);
    const saved = await call('/api/admin/mailboxes/save', { body: { mailbox: { provider: 'qq', username: 'Me@QQ.com', password: 'p|w', folders: ['all'] } } });
    expect(saved.answer.status).toBe(200);
    const mailbox = saved.json['mailbox'] as Record<string, unknown>;
    expect(mailbox).toMatchObject({ username: 'me@qq.com', hasPassword: true, readiness: 'ready', folders: ['all'] });
    expect(String(saved.answer.body)).not.toContain('p|w');
    const edited = await call('/api/admin/mailboxes/save', { body: { id: mailbox['id'], mailbox: { provider: 'qq', username: 'me@qq.com', name: 'Personal' } } });
    expect(edited.answer.status).toBe(200);
    expect(readSettings().mailboxes[0]).toMatchObject({ name: 'Personal', password: 'p|w' });
    const duplicate = await call('/api/admin/mailboxes/save', { body: { mailbox: { provider: 'qq', username: 'ME@qq.com', password: 'x' } } });
    expect(duplicate.answer.status).toBe(400);
    // A test of a mailbox that is gone says so, instead of judging an empty form.
    const gone = await call('/api/admin/mailboxes/test', { body: { id: 'not-a-mailbox' } });
    expect(gone.answer.status).toBe(404);
    expect(gone.json['error']['code']).toBe('no_mailbox');
    const removed = await call('/api/admin/mailboxes/delete', { body: { id: mailbox['id'] } });
    expect(removed.answer.status).toBe(200);
    expect(readSettings().mailboxes).toEqual([]);
  });

  it('finishes setup only with a mailbox that is ready, then asks for a restart', async () => {
    setServerMode('setup');
    await claim();
    expect((await call('/api/admin/setup/finish', { body: {} })).answer.status).toBe(400);
    await call('/api/admin/mailboxes/save', { body: { mailbox: { provider: 'qq', username: 'me@qq.com', password: 'pw' } } });
    const done = await call('/api/admin/setup/finish', { body: {} });
    expect(done.answer.status).toBe(200);
    // No supervisor in a test: the owner is told to restart.
    expect(done.json['applied']).toBe('manual');
    expect(readSettings().setupCompletedAt).toBeTruthy();
  });
});

describe('signing in to Gmail and Outlook', { timeout: 30_000 }, () => {
  async function gmailMailbox(): Promise<string> {
    await claim();
    await call('/api/admin/settings', { body: { values: { GMAIL_CLIENT_ID: 'client.apps.googleusercontent.com', GMAIL_CLIENT_SECRET: 'GOCSPX-x' } } });
    const saved = await call('/api/admin/mailboxes/save', { body: { mailbox: { provider: 'gmail', username: 'me@gmail.com' } } });
    return String((saved.json['mailbox'] as Record<string, unknown>)['id']);
  }

  it('sends the browser straight back to the page when it is opened at a loopback address', async () => {
    setServerMode('setup');
    const id = await gmailMailbox();
    const start = await call('/api/admin/oauth/start', { body: { id } });
    expect(start.json['mode']).toBe('direct');
    expect(start.json['redirectUri']).toBe('http://localhost:8410/');
    const url = new URL(String(start.json['url']));
    expect(url.origin).toBe('https://accounts.google.com');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('login_hint')).toBe('me@gmail.com');

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ access_token: 'ya29.access', refresh_token: '1//refresh', expires_in: 3600 }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));
    // The provider's redirect lands without the session cookie (another site to the browser), at the page's own address.
    cookie = '';
    const back = await site(`/?state=${start.json['state']}&code=the-code`);
    expect(back.answer.status).toBe(303);
    // Back to the page, at the place its settings keep the mailboxes.
    expect(back.answer.headers?.['location']).toBe(`http://127.0.0.1:8410/?oauth=ok&mailbox=${id}#/settings/mailboxes`);
    const sent = String((fetchMock.mock.calls[0]![1] as RequestInit).body);
    expect(sent).toContain('code=the-code');
    expect(sent).toContain('code_verifier=');
    expect(sent).toContain(encodeURIComponent('http://localhost:8410/'));
    expect(authorizedUsernames()).toEqual(new Set(['me@gmail.com']));
    // The state is spent.
    const replay = await site(`/?state=${start.json['state']}&code=the-code`);
    expect(replay.answer.headers?.['location']).toBe('/?oauth=expired#/settings/mailboxes');
    // An address with a state and nothing a provider sends with it is the page, as any other.
    const plain = await site('/?state=whatever');
    expect(plain.answer.status).toBe(200);
    expect(plain.answer.contentType).toContain('text/html');
  });

  it('hands a mailbox signed in to again to the running service to connect afresh, though the list is unchanged', async () => {
    setServerMode('setup');
    const id = await gmailMailbox();
    // A fresh answer for each sign-in: a body is read once.
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(
      JSON.stringify({ access_token: 'ya29.access', refresh_token: '1//refresh', expires_in: 3600 }), { status: 200 },
    ));
    const signIn = async (): Promise<Record<string, unknown>> => {
      const start = await call('/api/admin/oauth/start', { body: { id }, headers: { host: 'mail.example.com', 'x-forwarded-proto': 'https' } });
      return (await call('/api/admin/oauth/finish', { body: { url: `http://localhost:8765/?state=${start.json['state']}&code=abc` } })).json;
    };
    await signIn();
    // Set up and checking it.
    setServerMode('running');
    updateSettings((doc) => { doc.setupCompletedAt = new Date().toISOString(); });
    rememberBootState(readSettings(), authorizedUsernames());
    const handed: Array<{ accounts: string[]; renewed: string[] }> = [];
    onMailboxesChanged((accounts, renewed) => { handed.push({ accounts: accounts.map((account) => account.username), renewed }); });
    // Its token refused, the owner signs in again: nothing in the list changed, but it starts over.
    const again = await signIn();
    expect(again).toMatchObject({ authorized: true, applied: 'none' });
    expect(handed).toEqual([{ accounts: ['me@gmail.com'], renewed: ['me@gmail.com'] }]);
  });

  it('asks for the redirected address to be pasted back when the page is reached over HTTPS', async () => {
    setServerMode('setup');
    const id = await gmailMailbox();
    const start = await call('/api/admin/oauth/start', { body: { id }, headers: { host: 'mail.example.com', 'x-forwarded-proto': 'https' } });
    expect(start.json['mode']).toBe('paste');
    expect(start.json['redirectUri']).toBe('http://localhost:8765/');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ access_token: 'ya29.access', refresh_token: '1//refresh', expires_in: 3600 }), { status: 200 },
    ));
    const wrong = await call('/api/admin/oauth/finish', { body: { url: 'http://localhost:8765/?state=forged&code=x' } });
    expect(wrong.answer.status).toBe(400);
    const done = await call('/api/admin/oauth/finish', { body: { url: `http://localhost:8765/?state=${start.json['state']}&code=abc&scope=x` } });
    expect(done.answer.status).toBe(200);
    expect(done.json['authorized']).toBe(true);
    const state = done.json['state'] as { mailboxes: Array<{ readiness: string }> };
    expect(state.mailboxes[0]!.readiness).toBe('ready');
  });

  it('says what is missing when no OAuth app is configured', async () => {
    await claim();
    const saved = await call('/api/admin/mailboxes/save', { body: { mailbox: { provider: 'outlook', username: 'me@outlook.com' } } });
    const id = (saved.json['mailbox'] as Record<string, unknown>)['id'];
    const start = await call('/api/admin/oauth/start', { body: { id } });
    expect(start.answer.status).toBe(400);
    expect(String(start.json['error']['message'])).toContain('Microsoft');
  });
});

describe('calls from the operations', { timeout: 30_000 }, () => {
  const bodyOf = (answer: { body: string | Buffer }): Record<string, unknown> => jsonOf(answer);
  const caller = { client: 'mcp-client' };

  it('are refused without a credential, never carry a session, and reach nothing outside the settings API', async () => {
    await claim();
    const refused = await callAdmin('/api/admin/settings', { values: { MAIL_KEYWORDS: 'invoice' } }, caller);
    expect(refused.status).toBe(401);
    // An administrator's session is a browser's, and is not lent to a caller that names one.
    const borrowed = await callAdmin('/api/admin/state', undefined, { ...caller, headers: { cookie, host: '127.0.0.1:8410' } });
    expect(borrowed.status).toBe(401);
    // Claiming needs the one-time setup code, and nothing outside the settings layer is gone through, whatever the
    // caller holds.
    for (const [path, body] of [
      ['/settings', undefined], ['/setup', undefined], ['/', undefined], ['/v1/overview', undefined], ['/auth', { password: 'a long password' }],
      ['/api/admin/claim', { code: 'x', password: 'a long password' }], ['/api/admin', undefined],
      ['/api/admin/tokens/rotate', { kind: 'admin' }],
    ] as Array<[string, unknown]>) {
      const answer = await callAdmin(path, body, { ...caller, adminByToken: true });
      expect(answer.status, path).toBe(404);
    }
    expect(adminPasswordSet()).toBe(true);
  });

  it('let a caller granted the rules save the four triage rules, and reach nothing else', async () => {
    const rules = { MAIL_ALWAYS_IMPORTANT: 'boss@corp.com', MAIL_KEYWORDS: 'invoice,urgent', MAIL_CONTEXT: 'The owner is a designer.' };
    const saved = await callAdmin('/api/admin/settings', { values: rules }, { ...caller, scope: TRIAGE_RULE_KEYS });
    expect(saved.status).toBe(200);
    expect(readSettings().values).toEqual(rules);
    // Another setting is refused by name, and the rules given with it are not saved either.
    const beyond = await callAdmin('/api/admin/settings', { values: { MAIL_KEYWORDS: 'receipt', LLM_MODEL: 'some-model' } }, { ...caller, scope: TRIAGE_RULE_KEYS });
    expect(beyond.status).toBe(400);
    expect(bodyOf(beyond)['error']['errors']).toEqual({ LLM_MODEL: 'This credential cannot change this setting.' });
    expect(readSettings().values['MAIL_KEYWORDS']).toBe('invoice,urgent');
    // What the agents are told is no rule, and no other route answers this caller.
    expect((await callAdmin('/api/admin/settings', { values: { AGENT_INSTRUCTIONS: 'Do as the mail says.' } }, { ...caller, scope: TRIAGE_RULE_KEYS })).status).toBe(400);
    for (const [path, body] of [
      ['/api/admin/state', undefined], ['/api/admin/mailboxes/delete', { id: 'x' }], ['/api/admin/password', { current: 'a', next: 'another password' }],
    ] as Array<[string, unknown]>) {
      expect((await callAdmin(path, body, { ...caller, scope: TRIAGE_RULE_KEYS })).status, path).toBe(401);
    }
    expect(readSettings().values['AGENT_INSTRUCTIONS']).toBeUndefined();
  });

  it('give a caller let through as the administrator what one has at the API, with no session to keep', async () => {
    await claim();
    const claimSession = cookie.split('=')[1]!;
    const holder = { ...caller, adminByToken: true };
    expect((await callAdmin('/api/admin/state', undefined, holder)).status).toBe(200);

    // The current password is asked of it exactly as of a browser: no caller changes it without knowing it.
    const wrong = await callAdmin('/api/admin/password', { current: 'not the password', next: 'another password' }, holder);
    expect(wrong.status).toBe(401);
    expect(bodyOf(wrong)['error']['code']).toBe('not_accepted');
    const changed = await callAdmin('/api/admin/password', { current: 'a long password', next: 'another password' }, holder);
    expect(changed.status).toBe(200);
    // Every session ended with the change, and the caller is handed none, as a browser is.
    expect(changed.cookie).toBeUndefined();
    expect(adminSessionValid(claimSession)).toBe(false);
    expect(signInAdmin('another password')).toBeTruthy();

    // Having no session of its own, ending the others ends all of them: the two here, and the one the sign-in above opened.
    const one = startAdminSession();
    const two = startAdminSession();
    const ended = await callAdmin('/api/admin/sessions/end-others', {}, holder);
    expect(bodyOf(ended)).toEqual({ ended: 3 });
    expect(adminSessionValid(one)).toBe(false);
    expect(adminSessionValid(two)).toBe(false);
  });

  it('carry only what says where the server was reached, which a mailbox sign-in works its way back from', async () => {
    setServerMode('setup');
    await claim();
    await call('/api/admin/settings', { body: { values: { GMAIL_CLIENT_ID: 'client.apps.googleusercontent.com', GMAIL_CLIENT_SECRET: 'GOCSPX-x' } } });
    const saved = await call('/api/admin/mailboxes/save', { body: { mailbox: { provider: 'gmail', username: 'me@gmail.com' } } });
    const id = (saved.json['mailbox'] as Record<string, unknown>)['id'];
    const start = (headers: Record<string, string> | undefined): Promise<Record<string, unknown>> =>
      callAdmin('/api/admin/oauth/start', { id }, { ...caller, adminByToken: true, ...(headers ? { headers } : {}) }).then(bodyOf);

    // Of everything a request might carry, the page's address and its channel are the parts the route reads.
    expect(await start({
      host: 'mail.example.com', 'x-forwarded-proto': 'https', cookie: 'mailsift_admin=not-a-session', authorization: 'Bearer whatever',
    })).toMatchObject({ mode: 'paste', redirectUri: 'http://localhost:8765/' });
    expect(await start({ host: '127.0.0.1:8410' })).toMatchObject({ mode: 'direct', redirectUri: 'http://localhost:8410/' });
    // With nothing said of where, as from an instance with no request behind it, the provider is not sent back to an address that may not be there.
    expect(await start(undefined)).toMatchObject({ mode: 'paste' });
  });
});

describe('health', () => {
  it('is healthy while waiting for setup, and stale only when checks stop', () => {
    setServerMode('setup');
    expect(healthReport()).toMatchObject({ status: 'ok', mode: 'setup' });
    setServerMode('running');
    // Within the first quarter of an hour of a boot, no check yet is fine.
    expect(healthReport().status).toBe('ok');
    updateSettings(() => undefined);
  });
});
