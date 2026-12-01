import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './setup.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { routeWeb } from '../src/web.js';
import { ADMIN_COOKIE, callAdmin } from '../src/admin-api.js';
import { TRIAGE_RULE_KEYS } from '../src/settings-catalog.js';
import { StateStore } from '../src/services/state.js';
import {
  adminPasswordSet, adminSessionValid, closeSettingsStore, issueSetupCode, readSettings, signInAdmin, startAdminSession, updateSettings,
} from '../src/services/settings-store.js';
import { resetRuntimeControl, setServerMode } from '../src/services/runtime-control.js';
import { authorizedUsernames } from '../src/imap/auth.js';
import { setSettingsAccounts } from '../src/config.js';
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

function request(options: { method?: string; url?: string; headers?: Record<string, string>; body?: string } = {}): IncomingMessage {
  const stream = Readable.from(options.body ? [Buffer.from(options.body)] : []);
  return Object.assign(stream, {
    method: options.method ?? 'GET',
    url: options.url ?? '/',
    headers: { host: '127.0.0.1:8410', ...(options.headers ?? {}) },
  }) as unknown as IncomingMessage;
}

let cookie = '';
let client = 0;

async function call(
  path: string,
  options: { method?: string; body?: unknown; headers?: Record<string, string>; setupMode?: boolean; adminToken?: string } = {},
) {
  const method = options.method ?? (options.body !== undefined ? 'POST' : 'GET');
  const headers: Record<string, string> = {
    ...(cookie ? { cookie } : {}),
    ...(method === 'POST' ? { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' } : {}),
    ...(options.headers ?? {}),
  };
  const answer = await routeWeb(
    request({ method, url: path, headers, ...(options.body !== undefined ? { body: typeof options.body === 'string' ? options.body : JSON.stringify(options.body) } : {}) }),
    new URL(path, 'http://127.0.0.1:8410'), 'read-token', store, `client-${client}`,
    { adminAuth: true, setupMode: options.setupMode ?? false, writeToken: 'write-token', adminToken: options.adminToken ?? '' },
  );
  let json: Record<string, unknown> = {};
  try { json = JSON.parse(String(answer.body)) as Record<string, unknown>; } catch { /* a page */ }
  return { answer, json };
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
  it('leads every page to the claim form, and the claim needs the code', async () => {
    setServerMode('setup');
    const home = await call('/', { setupMode: true });
    expect(home.answer.status).toBe(303);
    expect(home.answer.headers?.['location']).toBe('/setup');
    const page = await call('/setup', { setupMode: true });
    expect(String(page.answer.body)).toContain('id="claim"');
    issueSetupCode();
    const wrong = await call('/api/admin/claim', { body: { code: 'AAAA-BBBB-CCCC-DDDD', password: 'a long password' } });
    expect(wrong.answer.status).toBe(401);
    const weak = await call('/api/admin/claim', { body: { code: 'x', password: 'short' } });
    expect(weak.answer.status).toBe(400);
    await claim();
    expect(cookie).toMatch(/^mailsift_admin=/);
    const again = await call('/api/admin/claim', { body: { code: 'x', password: 'a long password' } });
    expect(again.answer.status).toBe(409);
  });

  it('refuses a claim another site started', async () => {
    issueSetupCode();
    const { answer } = await call('/api/admin/claim', {
      body: { code: 'x', password: 'a long password' }, headers: { 'sec-fetch-site': 'cross-site' },
    });
    expect(answer.status).toBe(403);
  });

  it('lets the admin token do nothing until a password has been set', async () => {
    // One the service was started with by its environment, on a server nobody has claimed:
    // there is no administrator yet for it to stand for.
    const ADMIN = 'a'.repeat(64);
    const bearer = { authorization: `Bearer ${ADMIN}` };
    const refused = await call('/api/admin/state', { headers: bearer, adminToken: ADMIN, setupMode: true });
    expect(refused.answer.status).toBe(401);
    expect(refused.json['code']).toBe('admin_required');
    const form = await routeWeb(
      request({ method: 'POST', url: '/auth', body: `token=${ADMIN}&next=%2Fsettings`, headers: { 'sec-fetch-site': 'same-origin' } }),
      new URL('/auth', 'http://127.0.0.1:8410'), 'read-token', store, `client-${client}`,
      { adminAuth: true, adminToken: ADMIN, setupMode: true },
    );
    expect(form.status).toBe(401);
    expect(form.cookie).toBeUndefined();
    // Once the password is set it stands for the administrator, as on any other server.
    await claim();
    cookie = '';
    expect((await call('/api/admin/state', { headers: bearer, adminToken: ADMIN })).answer.status).toBe(200);
  });
});

describe('the settings API', { timeout: 30_000 }, () => {
  it('answers only an administrator session, not an MCP token', async () => {
    await claim();
    const signedIn = await call('/api/admin/state');
    expect(signedIn.answer.status).toBe(200);
    cookie = '';
    expect((await call('/api/admin/state')).answer.status).toBe(401);
    const bearer = await call('/api/admin/state', { headers: { authorization: 'Bearer write-token' } });
    expect(bearer.answer.status).toBe(401);
    const tokenCookie = await call('/api/admin/settings', { body: { values: { LOG_LEVEL: 'debug' } }, headers: { cookie: 'mailsift_session=write-token' } });
    expect(tokenCookie.answer.status).toBe(401);
  });

  it('answers the admin token as the administrator, without a session, and signs a browser in with it', async () => {
    const ADMIN = 'a'.repeat(64);
    await claim();
    cookie = '';
    // No admin token issued: the value in the header is anybody's.
    expect((await call('/api/admin/state', { headers: { authorization: `Bearer ${ADMIN}` } })).answer.status).toBe(401);
    const bearer = { authorization: `Bearer ${ADMIN}` };
    const state = await call('/api/admin/state', { headers: bearer, adminToken: ADMIN });
    expect(state.answer.status).toBe(200);
    // It is never a session: nothing is set aside for the caller, and it is not read from a cookie.
    expect(state.answer.cookie).toBeUndefined();
    expect(state.json['tokens']).toEqual({ read: false, write: false, admin: false });
    expect((await call('/api/admin/state', { headers: { cookie: `${ADMIN_COOKIE}=${ADMIN}` }, adminToken: ADMIN })).answer.status).toBe(401);
    expect((await call('/api/admin/state', { headers: { authorization: 'Bearer not-the-admin-token' }, adminToken: ADMIN })).answer.status).toBe(401);
    const saved = await call('/api/admin/settings', { body: { values: { DIGEST_HOUR: '8' } }, headers: bearer, adminToken: ADMIN });
    expect(saved.answer.status).toBe(200);
    expect(readSettings().values['DIGEST_HOUR']).toBe('8');

    // The ordinary form takes it, and gives that browser a session of the administrator's own.
    const form = await routeWeb(
      request({ method: 'POST', url: '/auth', body: `token=${ADMIN}&next=%2Fsettings`, headers: { 'sec-fetch-site': 'same-origin' } }),
      new URL('/auth', 'http://127.0.0.1:8410'), 'read-token', store, `client-${client}`,
      { adminAuth: true, adminToken: ADMIN },
    );
    expect(form.status).toBe(303);
    expect(form.headers?.['location']).toBe('/settings');
    const session = String(form.cookie).split(';')[0]!;
    expect(session).toMatch(/^mailsift_admin=/);
    // The session, not the token, is what the browser now holds.
    expect(session).not.toContain(ADMIN);
    expect((await call('/api/admin/state', { headers: { cookie: session } })).answer.status).toBe(200);
  });

  it('links Settings from the mail view of a token session too, where the password is asked for', async () => {
    await claim();
    cookie = '';
    const page = await call('/', { headers: { cookie: 'mailsift_session=write-token' } });
    expect(page.answer.status).toBe(200);
    expect(String(page.answer.body)).toContain('href="/settings?back=1"');
    const settings = await call('/settings', { headers: { cookie: 'mailsift_session=write-token' } });
    expect(settings.answer.status).toBe(303);
    expect(settings.answer.headers?.['location']).toBe('/signin?next=%2Fsettings');
  });

  it('draws Settings from the page itself, in both languages, and signs out in one trip', async () => {
    setServerMode('setup');
    await claim();
    const page = String((await call('/setup')).answer.body);
    const boot = JSON.parse(/<script type="application\/json" id="boot">([^<]*)<\/script>/.exec(page)![1]!) as Record<string, any>;
    expect(boot['state']['setupComplete']).toBe(false);
    expect(Object.keys(boot['locales'])).toEqual(['en', 'zh-CN']);
    expect(boot['locales']['zh-CN']['strings']['mb.title']).toBe('邮箱');
    const out = await call('/auth/signout', { method: 'POST', headers: { 'sec-fetch-mode': 'navigate', accept: 'text/html' } });
    expect(out.answer.status).toBe(200);
    expect(String(out.answer.body)).toContain('action="/auth"');
    expect(out.answer.extraCookies?.[0]).toMatch(/^mailsift_admin=; .*Max-Age=0/);
    expect((await call('/api/admin/state')).answer.status).toBe(401);
  });

  it('tests the two-stage decision model with the address, key and model as typed, in either response shape', async () => {
    await claim();
    try {
      const seen: string[] = [];
      vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
        seen.push(String(input));
        expect(JSON.parse(String(init?.body)).model).toBe('cloudflare-jev/@cf/cloudflare/clef-flash');
        return new Response(JSON.stringify({
          model: 'clef-flash',
          answers: {
            importance: { type: 'choice', choice: 'warning', confidence: 0.49 },
            category: { type: 'choice', choice: 'Finance' },
            action_required: { type: 'noul', noul: 0.74 },
          },
          usage: { input_tokens: 434, output_tokens: 0 },
        }), { status: 200 });
      }));
      const values = { DECIDER_API_TOKEN: 'gw-key', DECIDER_BASE_URL: 'https://gateway.example/v1/systemone', DECIDER_MODEL: 'cloudflare-jev/@cf/cloudflare/clef-flash' };
      const good = await call('/api/admin/test/decider', { body: { values } });
      expect(good.answer.status).toBe(200);
      expect(String(good.json['message'])).toContain('warning');
      expect(seen).toEqual(['https://gateway.example/v1/systemone']);
      // A refusal comes back in the service's own words, and never with the key.
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
        error: { type: 'permission_error', message: 'the gateway key may not use that model' },
      }), { status: 403 })));
      const bad = await call('/api/admin/test/decider', { body: { values } });
      expect(bad.answer.status).toBe(400);
      expect(String(bad.json['error'])).toContain('may not use that model');
      expect(String(bad.json['error'])).not.toContain('gw-key');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('lists the devices told about mail, and ends one, from the settings page', async () => {
    await claim();
    store.savePushSubscription({ endpoint: 'https://push.example/abc', p256dh: 'p', auth: 'a', level: 'warning', codes: true, lang: 'en', label: 'iPhone' });
    const list = await call('/api/push/devices', { body: {} });
    expect(list.answer.status).toBe(200);
    const devices = list.json['devices'] as Array<Record<string, unknown>>;
    expect(devices).toHaveLength(1);
    expect(devices[0]).toMatchObject({ label: 'iPhone', level: 'warning', codes: true, current: false });
    // The page that says which push address it holds is told which line is its own.
    const own = await call('/api/push/devices', { body: { endpoint: 'https://push.example/abc' } });
    expect((own.json['devices'] as Array<Record<string, unknown>>)[0]).toMatchObject({ current: true });
    // The address pushes go to is never given to the page.
    expect(JSON.stringify(list.json)).not.toContain('push.example');
    const removed = await call('/api/push/remove', { body: { id: devices[0]!['id'] } });
    expect(removed.answer.status).toBe(200);
    expect(store.listPushSubscriptions()).toHaveLength(0);
  });

  it('gives a device a name the owner will know it by, and takes the name away again', async () => {
    await claim();
    store.savePushSubscription({ endpoint: 'https://push.example/abc', p256dh: 'p', auth: 'a', level: 'critical', codes: true, lang: 'en', label: 'iPhone · Safari' });
    const list = await call('/api/push/devices', { body: {} });
    const id = (list.json['devices'] as Array<Record<string, unknown>>)[0]!['id'];
    const renamed = await call('/api/push/rename', { body: { id, label: '  Old phone  ' } });
    expect(renamed.answer.status).toBe(200);
    expect(renamed.json['label']).toBe('Old phone');
    expect(store.listPushSubscriptions()[0]!.label).toBe('Old phone');
    // An empty name leaves the device unnamed, not called by its spaces.
    const cleared = await call('/api/push/rename', { body: { id, label: '   ' } });
    expect(cleared.answer.status).toBe(200);
    expect(cleared.json['label']).toBeNull();
    expect(store.listPushSubscriptions()[0]!.label).toBeNull();
    const missing = await call('/api/push/rename', { body: { id: 'no-such-device', label: 'x' } });
    expect(missing.answer.status).toBe(404);
  });

  it('serves each settings section at an address of its own, to the administrator only, and sends an unknown one home', async () => {
    await claim();
    // Settings pages wait for setup to be finished; the sections are reachable once it is.
    updateSettings((doc) => { doc.setupCompletedAt = new Date().toISOString(); });
    const page = await call('/settings/ai');
    expect(page.answer.status).toBe(200);
    expect(String(page.answer.body)).toContain('id="boot"');
    const nowhere = await call('/settings/nope');
    expect(nowhere.answer.status).toBe(303);
    expect(nowhere.answer.headers?.['location']).toBe('/');
  });

  it('signs in at the ordinary form with the administrator password', async () => {
    await claim();
    cookie = '';
    const form = await routeWeb(
      request({ method: 'POST', url: '/auth', body: 'token=a%20long%20password&next=%2Fsettings', headers: { 'sec-fetch-site': 'same-origin' } }),
      new URL('/auth', 'http://127.0.0.1:8410'), 'read-token', store, 'c2', { adminAuth: true, writeToken: 'write-token' },
    );
    expect(form.status).toBe(303);
    expect(form.headers?.['location']).toBe('/settings');
    expect(String(form.cookie)).toMatch(/^mailsift_admin=.*HttpOnly; SameSite=Lax/);
  });

  it('validates a save, stores it, and never sends a secret back', async () => {
    setServerMode('setup');
    await claim();
    const bad = await call('/api/admin/settings', { body: { values: { POLL_INTERVAL_SECONDS: '5', NOT_A_KEY: 'x' } } });
    expect(bad.answer.status).toBe(400);
    expect(Object.keys(bad.json['errors'] as object).sort()).toEqual(['NOT_A_KEY', 'POLL_INTERVAL_SECONDS']);
    const ok = await call('/api/admin/settings', { body: { values: { POLL_INTERVAL_SECONDS: '900', LLM_API_KEY: 'sk-secret-123' } } });
    expect(ok.answer.status).toBe(200);
    expect(ok.json['applied']).toBe('none');
    expect(String(ok.answer.body)).not.toContain('sk-secret-123');
    const state = (await call('/api/admin/state')).json;
    expect(state['values']).toMatchObject({ POLL_INTERVAL_SECONDS: '900' });
    expect(state['secrets']).toMatchObject({ LLM_API_KEY: true });
    expect(JSON.stringify(state)).not.toContain('sk-secret-123');
    expect(JSON.stringify(state)).not.toContain(readSettings().values['MCP_TOKEN'] ?? 'never');
    // Leaving a secret empty keeps it; null removes it; '' resets a value to its default.
    await call('/api/admin/settings', { body: { values: { LLM_API_KEY: '', POLL_INTERVAL_SECONDS: '' } } });
    expect(readSettings().values['LLM_API_KEY']).toBe('sk-secret-123');
    expect(readSettings().values['POLL_INTERVAL_SECONDS']).toBeUndefined();
    await call('/api/admin/settings', { body: { values: { LLM_API_KEY: null } } });
    expect(readSettings().values['LLM_API_KEY']).toBeUndefined();
    // During setup the values are applied in place.
    await call('/api/admin/settings', { body: { values: { DIGEST_HOUR: '7' } } });
    expect(process.env.DIGEST_HOUR).toBe('7');
  });

  it('cannot overwrite the API tokens through the field list', async () => {
    await claim();
    const before = readSettings().values['MCP_TOKEN'];
    const attempt = await call('/api/admin/settings', { body: { values: { MCP_TOKEN: 'mine', MCP_ADMIN_TOKEN: 'mine' } } });
    expect(attempt.answer.status).toBe(400);
    expect(readSettings().values['MCP_TOKEN']).toBe(before);
    expect(readSettings().values['MCP_ADMIN_TOKEN']).toBeUndefined();
  });

  it('issues the admin token only when an administrator asks for it, and then shows that one exists', async () => {
    // Nothing made one: an all-powerful credential does not come into being because the server was started.
    expect(readSettings().values['MCP_ADMIN_TOKEN']).toBeUndefined();
    await claim();
    expect((await call('/api/admin/state')).json['tokens']).toMatchObject({ admin: false });
    const { json } = await call('/api/admin/tokens/rotate', { body: { kind: 'admin' } });
    expect(json['token']).toMatch(/^ms_/);
    expect(readSettings().values['MCP_ADMIN_TOKEN']).toBe(json['token']);
    // Given once: the state that comes back says only that it exists.
    expect(JSON.stringify(json['state'])).not.toContain(String(json['token']));
    expect((json['state'] as Record<string, unknown>)['tokens']).toMatchObject({ admin: true });
    expect((await call('/api/admin/state')).json['tokens']).toMatchObject({ admin: true });
    expect((await call('/api/admin/tokens/rotate', { body: { kind: 'root' } })).answer.status).toBe(400);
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
    expect(gone.json['code']).toBe('no_mailbox');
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

  it('replaces an API token and shows the new one once', async () => {
    await claim();
    const before = readSettings().values['MCP_WRITE_TOKEN'];
    const { json } = await call('/api/admin/tokens/rotate', { body: { kind: 'write' } });
    expect(json['token']).toMatch(/^ms_/);
    expect(json['token']).not.toBe(before);
    expect(readSettings().values['MCP_WRITE_TOKEN']).toBe(json['token']);
    expect(JSON.stringify(json['state'])).not.toContain(String(json['token']));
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
    // The provider's redirect lands without the session cookie (another site to the browser).
    cookie = '';
    const back = await call(`/?state=${start.json['state']}&code=the-code`);
    expect(back.answer.status).toBe(303);
    expect(back.answer.headers?.['location']).toBe(`http://127.0.0.1:8410/settings/mailboxes?oauth=ok&mailbox=${id}`);
    const sent = String((fetchMock.mock.calls[0]![1] as RequestInit).body);
    expect(sent).toContain('code=the-code');
    expect(sent).toContain('code_verifier=');
    expect(sent).toContain(encodeURIComponent('http://localhost:8410/'));
    expect(authorizedUsernames()).toEqual(new Set(['me@gmail.com']));
    // The state is spent.
    const replay = await call(`/?state=${start.json['state']}&code=the-code`);
    expect(replay.answer.headers?.['location']).toContain('oauth=expired');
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
    expect(String(start.json['error'])).toContain('Microsoft');
  });
});

describe('calls from the MCP server', { timeout: 30_000 }, () => {
  const bodyOf = (answer: { body: string | Buffer }): Record<string, unknown> =>
    JSON.parse(String(answer.body)) as Record<string, unknown>;
  const caller = { client: 'mcp-client' };

  it('are refused without a credential, never carry a session, and reach nothing outside the settings API', async () => {
    await claim();
    const refused = await callAdmin('/api/admin/settings', { values: { MAIL_KEYWORDS: 'invoice' } }, caller);
    expect(refused.status).toBe(401);
    // An administrator's session is a browser's, and is not lent to a caller that names one.
    const borrowed = await callAdmin('/api/admin/state', undefined, { ...caller, headers: { cookie, host: '127.0.0.1:8410' } });
    expect(borrowed.status).toBe(401);
    // The pages need a browser, claiming needs the one-time setup code, and no other route is gone through, whatever
    // the caller holds.
    for (const [path, body] of [
      ['/settings', undefined], ['/settings/ai', undefined], ['/setup', undefined], ['/', undefined], ['/api/summary', undefined],
      ['/api/admin/claim', { code: 'x', password: 'a long password' }], ['/api/admin', undefined],
    ] as Array<[string, unknown]>) {
      const answer = await callAdmin(path, body, { ...caller, adminByToken: true });
      expect(answer.status, path).toBe(404);
    }
    expect(adminPasswordSet()).toBe(true);
  });

  it('let the write credential save the four triage rules, and reach nothing else', async () => {
    const rules = { MAIL_ALWAYS_IMPORTANT: 'boss@corp.com', MAIL_KEYWORDS: 'invoice,urgent', MAIL_CONTEXT: 'The owner is a designer.' };
    const saved = await callAdmin('/api/admin/settings', { values: rules }, { ...caller, scope: TRIAGE_RULE_KEYS });
    expect(saved.status).toBe(200);
    expect(readSettings().values).toEqual(rules);
    // Another setting is refused by name, and the rules given with it are not saved either.
    const beyond = await callAdmin('/api/admin/settings', { values: { MAIL_KEYWORDS: 'receipt', LLM_MODEL: 'some-model' } }, { ...caller, scope: TRIAGE_RULE_KEYS });
    expect(beyond.status).toBe(400);
    expect(bodyOf(beyond)['errors']).toEqual({ LLM_MODEL: 'This credential cannot change this setting.' });
    expect(readSettings().values['MAIL_KEYWORDS']).toBe('invoice,urgent');
    // The tokens are not rules, and no other route answers this credential.
    expect((await callAdmin('/api/admin/settings', { values: { MCP_ADMIN_TOKEN: 'ms_mine' } }, { ...caller, scope: TRIAGE_RULE_KEYS })).status).toBe(400);
    for (const [path, body] of [['/api/admin/state', undefined], ['/api/admin/tokens/rotate', { kind: 'write' }]] as Array<[string, unknown]>) {
      expect((await callAdmin(path, body, { ...caller, scope: TRIAGE_RULE_KEYS })).status, path).toBe(401);
    }
    expect(readSettings().values['MCP_ADMIN_TOKEN']).toBeUndefined();
  });

  it('give the admin token what an administrator has at the API, with no session to keep', async () => {
    await claim();
    const claimSession = cookie.split('=')[1]!;
    const holder = { ...caller, adminByToken: true };
    expect((await callAdmin('/api/admin/state', undefined, holder)).status).toBe(200);

    // The current password is asked of it exactly as of a browser: a token that leaked must not lock its owner out.
    const wrong = await callAdmin('/api/admin/password', { current: 'not the password', next: 'another password' }, holder);
    expect(wrong.status).toBe(401);
    expect(bodyOf(wrong)['code']).toBe('not_accepted');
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
