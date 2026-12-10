import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import './setup.js';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ADMIN_COOKIE } from '../src/admin-api.js';
import { activity } from '../src/agents/ledger.js';
import { getAgent, makeAgent, revokeAgent } from '../src/agents/registry.js';
import { setSettingsAccounts } from '../src/config.js';
import { resetRuntimeControl, setServerMode } from '../src/services/runtime-control.js';
import {
  adminPasswordSet, adminSessionValid, claimAdmin, closeSettingsStore, issueSetupCode, signInAdmin, startAdminSession, updateSettings,
} from '../src/services/settings-store.js';
import { StateStore } from '../src/services/state.js';
import { allowAuthAttempt, LANGUAGE_COOKIE, languageOf, publicAsset, routeSite, type SiteOptions } from '../src/site.js';
import type { WebBackend } from '../src/web-actions.js';
import { localHost, readCookie, type WebResponse } from '../src/web-http.js';
import { liveHub } from '../src/web-live.js';
import { jsonOf, localUrl, makeRequest } from './helpers.js';

/**
 * The site: who a request is from, the application shell, and the HTTP door
 * behind it. Two kinds of caller are told apart here and nowhere else: an
 * agent by its bearer token, and the owner by a session made with the
 * administrator password, or, where no settings store stands behind the page
 * (`owner: 'open'`), by asking at a localhost name.
 */

let store: StateStore;
let caller = 0;

interface Asked {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  /** The Host the request arrived under; null for none at all. A localhost name unless said otherwise. */
  host?: string | null;
  owner?: SiteOptions['owner'];
  setupMode?: boolean;
  /** The address the request came from, as the listener fingerprints it: what the sign-in budget is kept against. */
  origin?: string;
}

/**
 * The mailbox, stood in for: marking a message done marks it read there, in
 * the background, and no test here reaches a mail server.
 */
const mailbox = (): Partial<WebBackend> => ({
  act: async (account, messageId, action) => ({ action, account: account.username, messageId, sourceFolder: 'INBOX' }),
  openStore: () => Object.create(store, { close: { value: () => undefined } }) as StateStore,
});

async function site(path: string, asked: Asked = {}): Promise<{ answer: WebResponse; json: Record<string, unknown> }> {
  const host = asked.host === undefined ? '127.0.0.1:8410' : asked.host;
  const req = makeRequest({
    method: asked.method ?? (asked.body !== undefined ? 'POST' : 'GET'), url: path,
    headers: { ...(host === null ? {} : { host }), ...(asked.headers ?? {}) },
    ...(asked.body !== undefined ? { body: asked.body } : {}),
  });
  const answer = await routeSite(req, localUrl(path), store, {
    owner: asked.owner ?? 'open', origin: asked.origin ?? `site-caller-${caller}`, backend: mailbox(),
    ...(asked.setupMode ? { setupMode: true } : {}),
  });
  return { answer, json: jsonOf(answer) };
}

const bearer = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });
/** What a call under /v1 answered, when it answered. */
const resultOf = (json: Record<string, unknown>): Record<string, unknown> => json['result'] as Record<string, unknown>;
const errorOf = (json: Record<string, unknown>): Record<string, unknown> => json['error'] as Record<string, unknown>;

function seeded(): StateStore {
  const state = new StateStore(':memory:');
  state.markSeen('k1', 'me@qq.com', 'subject k1');
  state.recordOutcome('k1', 'critical', true, {
    messageId: '<one@x>', sender: 'billing@vendor.com', senderName: 'Vendor', summary: 'summary of k1', folder: 'INBOX',
  });
  return state;
}

beforeEach(() => {
  caller += 1;
  store = seeded();
  // What an operation reads of the settings (whether setup is finished) comes from a store of its own.
  process.env.STATE_DB_PATH = ':memory:';
  process.env.MAIL_ACCOUNT_1 = 'qq|me@qq.com|pw';
  delete process.env.MCP_ALLOWED_HOSTS;
  resetRuntimeControl();
});

afterEach(() => {
  store.close();
  closeSettingsStore();
  setSettingsAccounts(undefined);
  resetRuntimeControl();
});

describe('who a request is from, where no settings store stands behind the page', () => {
  it('takes a request at a localhost name for the owner, and anything else for nobody', async () => {
    for (const host of ['localhost:8410', '127.0.0.1:8410', '127.0.0.1', '[::1]:8410', 'mail.localhost', null]) {
      const { answer, json } = await site('/v1/whoami', { host });
      expect(answer.status, String(host)).toBe(200);
      expect(resultOf(json), String(host)).toMatchObject({ you: 'owner', kind: 'owner' });
    }
    // A page on another site that pointed its own name at 127.0.0.1.
    for (const host of ['evil.example', 'evil.example:8410', '127.0.0.1.evil.example', 'localhost.evil.example', '192.168.1.5:8410']) {
      const { answer, json } = await site('/v1/list_mail', { host });
      expect(answer.status, host).toBe(401);
      expect(errorOf(json), host).toMatchObject({ code: 'NOT_GRANTED' });
      expect(String(answer.body), host).not.toContain('subject');
      // Nothing is done for it either.
      expect((await site('/v1/mark_handled', { host, body: { messageId: 'k1' } })).answer.status, host).toBe(401);
    }
    expect(store.getMail('k1')?.handledAt).toBeNull();
    // A proxy on the same machine that forwards its public name is listed as one of this machine's.
    process.env.MCP_ALLOWED_HOSTS = 'mail.example.org, other.example';
    expect((await site('/v1/whoami', { host: 'mail.example.org' })).answer.status).toBe(200);
    expect((await site('/v1/whoami', { host: 'Mail.Example.org:443' })).answer.status).toBe(200);
    expect((await site('/v1/whoami', { host: 'evil.example' })).answer.status).toBe(401);
    expect(localHost('evil.example', '')).toBe(false);
  });

  it('names an agent by its bearer token, under whatever name the request arrived', async () => {
    const { token } = makeAgent(store, { name: 'hermes' });
    for (const host of ['127.0.0.1:8410', 'mail.example.org', null]) {
      const { answer, json } = await site('/v1/whoami', { host, headers: bearer(token) });
      expect(answer.status, String(host)).toBe(200);
      expect(resultOf(json), String(host)).toMatchObject({ you: 'agent:hermes', kind: 'agent', name: 'hermes', grants: { triage: 'on', send: 'ask' } });
    }
    // That it called is written beside it: what says whether an agent is there to take mail.
    expect(getAgent(store, 'hermes')?.lastSeenAt).toEqual(expect.any(String));
    // What it does is in the ledger under its own name, by the door it came through.
    const done = await site('/v1/mark_handled', { headers: bearer(token), body: { messageId: 'k1', reason: 'a receipt; nothing to do' } });
    expect(done.answer.status).toBe(200);
    expect(activity(store, { key: 'k1' })[0]).toMatchObject({
      actor: 'agent:hermes', op: 'mark_handled', outcome: 'done', via: 'http', reason: 'a receipt; nothing to do',
    });
    // Its grants are read with each call: moved down a rung, the next one is refused.
    store.testSql.prepare('UPDATE agents SET grants = ? WHERE name = ?').run('{}', 'hermes');
    const refused = await site('/v1/mark_handled', { headers: bearer(token), body: { messageId: 'k1', handled: false } });
    expect(refused.answer.status).toBe(403);
    expect(errorOf(refused.json)).toMatchObject({ code: 'NOT_GRANTED' });
  });

  it('refuses a token that names no agent, puts the attempt on record, and never takes it for the owner', async () => {
    const { token } = makeAgent(store, { name: 'hermes' });
    revokeAgent(store, 'hermes');
    for (const presented of ['ms_not-a-token', token, 'x'.repeat(600)]) {
      // At a localhost name, where a request without a token would be the owner's.
      const { answer, json } = await site('/v1/whoami', { headers: bearer(presented), origin: 'a-fingerprint' });
      expect(answer.status).toBe(401);
      expect(answer.headers?.['www-authenticate']).toBe('Bearer');
      expect(answer.cacheControl).toBe('no-store');
      expect(errorOf(json)).toMatchObject({ code: 'NOT_GRANTED' });
      expect(String(answer.body)).not.toContain('owner');
    }
    const rejected = store.listMcpAudit(10).filter((row) => row.action === 'unauthorized');
    expect(rejected).toHaveLength(3);
    expect(rejected[0]).toMatchObject({ success: false, client: 'a-fingerprint', target: null });
    // The value presented is never stored.
    expect(JSON.stringify(store.listMcpAudit(10))).not.toContain('ms_not-a-token');
    // An empty credential is no credential: the request is whoever it would be without one.
    expect((await site('/v1/whoami', { headers: { authorization: 'Bearer ' } })).answer.status).toBe(200);
    expect((await site('/v1/whoami', { headers: { authorization: 'Bearer ' }, host: 'evil.example' })).answer.status).toBe(401);
  });

  it('tells an agent to wait while setup is not finished, and serves the owner, whose page is the setup', async () => {
    const { token } = makeAgent(store, { name: 'hermes' });
    const waiting = await site('/v1/whoami', { headers: bearer(token), setupMode: true });
    expect(waiting.answer.status).toBe(500);
    expect(errorOf(waiting.json)).toMatchObject({ code: 'SERVER_MISCONFIGURED', message: 'setup is not finished' });
    expect(String(errorOf(waiting.json)['hint'])).toContain('The owner finishes it in the page');
    // Nothing of the mailbox is given meanwhile, and nothing is done.
    expect((await site('/v1/list_mail', { headers: bearer(token), setupMode: true })).answer.status).toBe(500);
    expect((await site('/v1/mark_handled', { headers: bearer(token), setupMode: true, body: { messageId: 'k1' } })).answer.status).toBe(500);
    expect(store.getMail('k1')?.handledAt).toBeNull();
    expect((await site('/v1/whoami', { setupMode: true })).answer.status).toBe(200);
    // Once it is finished the same token is answered.
    expect((await site('/v1/whoami', { headers: bearer(token) })).answer.status).toBe(200);
  });

  it('says who the page is talking to before it is anyone', async () => {
    const mine = await site('/v1/session');
    expect(mine.answer.status).toBe(200);
    expect(mine.answer.cacheControl).toBe('no-store');
    expect(mine.json).toMatchObject({ ok: true });
    expect(resultOf(mine.json)).toMatchObject({ claimed: true, signedIn: true, password: false, setupFinished: true, mode: 'setup' });
    expect(Object.keys(resultOf(mine.json)).sort()).toEqual(['boot', 'build', 'claimed', 'mode', 'password', 'setupFinished', 'signedIn', 'version']);
    // Asked from anywhere else it still answers, and says nobody is signed in: it holds nothing of the mailbox.
    const elsewhere = await site('/v1/session', { host: 'evil.example' });
    expect(elsewhere.answer.status).toBe(200);
    expect(resultOf(elsewhere.json)).toMatchObject({ signedIn: false });
    // It is the page's own question: an agent's token does not make it the agent's.
    const { token } = makeAgent(store, { name: 'hermes' });
    expect(resultOf((await site('/v1/session', { host: 'evil.example', headers: bearer(token) })).json)).toMatchObject({ signedIn: false });
    setServerMode('running');
    expect(resultOf((await site('/v1/session')).json)).toMatchObject({ mode: 'running' });
  });

  it('has no password to sign in with', async () => {
    for (const path of ['/auth', '/auth/signout', '/auth/claim', '/auth/password']) {
      const { answer, json } = await site(path, { body: { password: 'a long password' } });
      expect(answer.status, path).toBe(404);
      expect(errorOf(json), path).toMatchObject({ code: 'NOT_FOUND' });
      expect(answer.cookie, path).toBeUndefined();
    }
  });
});

describe('the page itself', () => {
  it('serves the shell at / under a policy that runs only the page’s own script, and holds no mail', async () => {
    store.markSeen('evil', 'me@qq.com', '<img src=x onerror=alert(1)>');
    store.recordOutcome('evil', 'info', false, { messageId: '<evil@x>', summary: '</script><script>alert(1)</script>' });
    const { answer } = await site('/');
    expect(answer.status).toBe(200);
    expect(answer.contentType).toBe('text/html; charset=utf-8');
    // Asked for afresh each time, and kept by the worker for when the network does not answer.
    expect(answer.cacheControl).toBe('no-cache');
    expect(answer.headers?.['x-mailsift-shell']).toBe('1');
    expect(answer.headers?.['x-frame-options']).toBe('DENY');
    expect(answer.headers?.['cross-origin-opener-policy']).toBe('same-origin');
    const policy = answer.headers?.['content-security-policy'] ?? '';
    for (const part of ["default-src 'none'", "connect-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'"]) {
      expect(policy, part).toContain(part);
    }
    expect(policy).not.toContain('unsafe-eval');
    const scripts = /script-src ([^;]+)/.exec(policy)?.[1] ?? '';
    expect(scripts).toContain("'self'");
    expect(scripts).not.toContain('unsafe-inline');
    // Whatever is written into the document itself to run is named by the policy, by its digest, and nothing else is.
    const page = String(answer.body);
    const inline = [...page.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((match) => match[1]!);
    for (const script of inline) {
      expect(scripts).toContain(`'sha256-${createHash('sha256').update(script).digest('base64')}'`);
    }
    expect((scripts.match(/'sha256-/g) ?? []).length).toBe(inline.length);
    // The shell is the same document for everyone: it carries no message, so there is nothing to escape wrongly.
    expect(page).not.toContain('onerror=alert');
    expect(page).not.toContain('alert(1)');
    expect(page).not.toContain('subject k1');
    // It is served to anyone: who is asking is settled when the page asks for the first thing it shows.
    expect((await site('/', { host: 'evil.example' })).answer.status).toBe(200);
    // HEAD as GET: an uptime check asks for the page without its body.
    expect((await site('/', { method: 'HEAD' })).answer.status).toBe(200);
  });

  it('sends an address that is not the page to the page, and has nothing at one that is asked to change something', async () => {
    for (const path of ['/index.html', '/settings', '/setup', '/signin', '/signout', '/nonexistent', '/api/mail', '/api/admin/state']) {
      const { answer } = await site(path);
      expect(answer.status, path).toBe(303);
      expect(answer.headers?.['location'], path).toBe('/');
      expect(answer.cacheControl, path).toBe('no-store');
    }
    for (const path of ['/', '/settings', '/api/handled', '/api/admin/settings']) {
      const { answer, json } = await site(path, { body: { key: 'k1' } });
      expect(answer.status, path).toBe(404);
      expect(errorOf(json), path).toMatchObject({ code: 'NOT_FOUND' });
    }
    expect(store.getMail('k1')?.handledAt).toBeNull();
  });

  it('has nothing under /assets but the files this build of the page names', async () => {
    for (const path of ['/assets/app-nope.js', '/assets/app.js', '/assets/', '/assets/app-nope.css', '/assets/sub/app.js']) {
      const { answer } = await site(path);
      expect(answer.status, path).toBe(404);
      expect(answer.cacheControl, path).toBe('no-store');
    }
    // The files the shell does name are there, under names a browser may keep for ever.
    const page = String((await site('/')).answer.body);
    for (const named of page.match(/\/assets\/[\w.-]+/g) ?? []) {
      const { answer } = await site(named);
      expect(answer.status, named).toBe(200);
      expect(answer.cacheControl, named).toContain('immutable');
    }
  });

  it('serves the manifest, the icons and the worker without asking who is there, since a browser asks before it is anyone', async () => {
    for (const path of ['/manifest.webmanifest', '/icon-192.png', '/icon-512.png', '/icon-maskable.png', '/apple-touch-icon.png', '/favicon.ico', '/sw.js']) {
      const { answer } = await site(path, { host: 'evil.example' });
      expect(answer.status, path).toBe(200);
      expect(answer.body.length, path).toBeGreaterThan(0);
    }
    // They are outside the page's request budget, with the shell and its files; nothing else is.
    for (const path of ['/', '/icon-192.png', '/sw.js', '/manifest.webmanifest', '/favicon.ico', '/assets/app-1.js']) expect(publicAsset(path), path).toBe(true);
    for (const path of ['/v1/overview', '/v1/session', '/auth', '/icon-192.png.html', '/mail-frame', '/settings']) expect(publicAsset(path), path).toBe(false);
  });

  it('describes an app that opens without browser chrome, with a maskable icon, in the language asked for', async () => {
    const { answer } = await site('/manifest.webmanifest');
    const m = JSON.parse(String(answer.body)) as {
      id: string; lang: string; display: string; display_override: string[]; start_url: string; scope: string;
      icons: Array<{ purpose: string; sizes: string }>; shortcuts: Array<{ name: string; url: string }>;
    };
    expect(answer.contentType).toBe('application/manifest+json');
    expect(m).toMatchObject({ id: '/', lang: 'en', display: 'standalone', display_override: ['standalone'], start_url: '/', scope: '/' });
    expect(m.icons.some((i) => i.purpose === 'maskable' && i.sizes === '512x512')).toBe(true);
    // A long press on the icon offers the two things worth a shortcut, both inside the page.
    expect(m.shortcuts.map((s) => s.url)).toEqual(['/?focus=code', '/']);
    const zh = await site('/manifest.webmanifest', { headers: { 'accept-language': 'zh-CN' } });
    expect((JSON.parse(String(zh.answer.body)) as typeof m).lang).toBe('zh-CN');
    expect((JSON.parse(String(zh.answer.body)) as typeof m).shortcuts[0]?.name).not.toBe(m.shortcuts[0]?.name);
    // One URL, two bodies: no shared cache may hand one reader's language to another.
    expect(answer.cacheControl).toContain('private');
    expect(answer.headers?.['vary']).toContain('Accept-Language');
  });

  it('sends real PNG bytes, not a placeholder', async () => {
    const { answer } = await site('/icon-512.png');
    const png = answer.body as Buffer;
    expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(png.readUInt32BE(16)).toBe(512);
    expect(answer.cacheControl).toContain('immutable');
  });

  it('keeps only the empty shell in the worker, never mail', async () => {
    // The shell lets an installed app open with no network. A list of
    // yesterday's judgements served as today's would be worse than none, so
    // nothing an operation answers is ever stored or answered from the cache.
    const worker = String((await site('/sw.js')).answer.body);
    expect(worker).toContain("url.pathname !== '/'");
    expect(worker).toContain("request.mode !== 'navigate'");
    expect(worker).toContain("cache.put('/'");
    expect(worker).not.toContain('/v1/');
    expect(worker).not.toContain('/api/');
    // Only the page is kept, marked as the shell by the header it is served with.
    expect(worker).toContain("response.headers.get('x-mailsift-shell') === '1'");
    // The installed app opens the page it kept rather than the answer of a server too busy to give it one.
    expect(worker).toContain('response.status === 429 || response.status >= 500');
    expect((await site('/sw.js')).answer.cacheControl).toBe('no-cache');
  });

  it('shows a notification for every push, and opens the message it is about', async () => {
    const worker = String((await site('/sw.js')).answer.body);
    expect(worker).toContain("addEventListener('push'");
    expect(worker).toContain('showNotification');
    expect(worker).toContain("addEventListener('notificationclick'");
    expect(worker).toContain('setAppBadge');
  });

  it('serves the frame a message is shown in under a policy in which nothing runs', async () => {
    const plain = await site('/mail-frame');
    const policy = plain.answer.headers?.['content-security-policy'] ?? '';
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain('sandbox allow-same-origin allow-popups allow-popups-to-escape-sandbox');
    expect(policy).not.toContain('allow-scripts');
    expect(policy).not.toContain('allow-forms');
    expect(policy).toContain('img-src data:;');
    expect(plain.answer.headers?.['x-frame-options']).toBe('SAMEORIGIN');
    expect(String(plain.answer.body)).not.toContain('<script');
    // Remote images load only in the frame the reader asked them for.
    const withImages = await site('/mail-frame?images=1');
    expect(withImages.answer.headers?.['content-security-policy']).toContain('img-src data: https: http:;');
    // It is an empty document, the same for every message: there is nothing in it to keep from anyone.
    expect((await site('/mail-frame', { host: 'evil.example' })).answer.status).toBe(200);
  });

  it('is not an image, a stylesheet or a frame for any document, a message included', async () => {
    // A message shown with its remote images can name this server as one.
    for (const dest of ['image', 'style', 'script', 'iframe', 'audio', 'font']) {
      for (const path of ['/v1/events', '/v1/read_message?messageId=k1', '/v1/overview', '/v1/session', '/auth']) {
        const { answer, json } = await site(path, { headers: { 'sec-fetch-dest': dest } });
        expect(answer.status, `${dest} ${path}`).toBe(403);
        expect(errorOf(json), `${dest} ${path}`).toMatchObject({ code: 'ACTION_REFUSED', message: 'not an embeddable resource' });
      }
    }
    expect(liveHub.size).toBe(0);
    // What the page itself does: a fetch, or a link followed.
    expect((await site('/v1/overview', { headers: { 'sec-fetch-dest': 'empty' } })).answer.status).toBe(200);
    expect((await site('/v1/overview', { headers: { 'sec-fetch-dest': 'document' } })).answer.status).toBe(200);
    // The frame a message is drawn in is a frame, and is not under /v1.
    expect((await site('/mail-frame', { headers: { 'sec-fetch-dest': 'iframe' } })).answer.status).toBe(200);
  });

  it('never lets a browser guess a content type or send a referrer, on any response', async () => {
    const answers = [
      await site('/'), await site('/v1/list_mail'), await site('/v1/nothing'), await site('/sw.js'), await site('/mail-frame'),
      await site('/nonexistent'), await site('/v1/list_mail', { host: 'evil.example' }), await site('/auth', { body: {} }),
      await site('/assets/app-nope.js'), await site('/manifest.webmanifest'),
    ];
    for (const { answer } of answers) {
      expect(answer.headers?.['x-content-type-options'], `${answer.status} ${answer.contentType}`).toBe('nosniff');
      expect(answer.headers?.['referrer-policy'], `${answer.status} ${answer.contentType}`).toBe('no-referrer');
    }
  });
});

describe('the language a request is answered in', () => {
  const asking = (headers: Record<string, string>) => languageOf(makeRequest({ headers }));

  it('ranks the header by weight and serves the first language it has', () => {
    expect(asking({})).toBe('en');
    expect(asking({ 'accept-language': 'fr-FR,fr;q=0.9' })).toBe('en');
    expect(asking({ 'accept-language': 'en;q=0.5, zh;q=0.9' })).toBe('zh-CN');
    // Japanese comes first but is not offered; Chinese is the first one that is.
    expect(asking({ 'accept-language': 'ja, zh;q=0.8, en;q=0.7' })).toBe('zh-CN');
    expect(asking({ 'accept-language': 'zh-TW' })).toBe('zh-CN');
    expect(asking({ 'accept-language': 'en-GB,en;q=0.9,zh;q=0.8' })).toBe('en');
    // A language asked for with no weight at all is not asked for.
    expect(asking({ 'accept-language': 'zh;q=0, en' })).toBe('en');
  });

  it('lets a choice made in the page beat the browser, and ignores one it does not know', () => {
    expect(asking({ 'accept-language': 'en', cookie: `${LANGUAGE_COOKIE}=zh-CN` })).toBe('zh-CN');
    expect(asking({ 'accept-language': 'zh', cookie: `a=1; ${LANGUAGE_COOKIE}=en; b=2` })).toBe('en');
    // An unknown value is ignored rather than trusted.
    expect(asking({ 'accept-language': 'zh', cookie: `${LANGUAGE_COOKIE}=xx` })).toBe('zh-CN');
  });

  it('reads one cookie out of several, and a broken one as none', () => {
    expect(readCookie(`a=1; ${ADMIN_COOKIE}=tok%20en; b=2`, ADMIN_COOKIE)).toBe('tok en');
    expect(readCookie(undefined, ADMIN_COOKIE)).toBe('');
    // A cookie cut off mid-escape is no credential; it must not be a failure either.
    expect(readCookie(`${ADMIN_COOKIE}=%E0%A4%A`, ADMIN_COOKIE)).toBe('');
  });
});

// Each password check is a deliberately slow scrypt; give these room under a busy test run.
describe('the owner, signed in with the administrator password', { timeout: 30_000 }, () => {
  const PASSWORD = 'a long password';
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mailsift-site-'));
    process.env.STATE_DB_PATH = join(dir, 'mailsift.db');
    process.env.MAILSIFT_KEY_FILE = join(dir, 'mailsift.key');
    closeSettingsStore();
  });

  afterEach(() => {
    closeSettingsStore();
    rmSync(dir, { recursive: true, force: true });
  });

  const claimed = (): void => { expect(claimAdmin(issueSetupCode()!, PASSWORD)).toBeTruthy(); };
  const server = (path: string, asked: Asked = {}) => site(path, { owner: 'password', ...asked });
  const posting = { 'sec-fetch-site': 'same-origin' };
  const cookieOf = (answer: WebResponse): string => String(answer.cookie).split(';')[0]!;

  it('makes the owner of a browser that signs in at /auth, by a cookie a script cannot read', async () => {
    claimed();
    // Nobody yet, at this machine's own name too: the owner is known by the password and by nothing else.
    expect((await server('/v1/whoami')).answer.status).toBe(401);
    expect(resultOf((await server('/v1/session')).json)).toMatchObject({ claimed: true, signedIn: false, password: true });

    const signedIn = await server('/auth', { body: { password: PASSWORD }, headers: posting });
    expect(signedIn.answer.status).toBe(200);
    expect(signedIn.json).toEqual({ ok: true, result: { signedIn: true } });
    expect(signedIn.answer.cacheControl).toBe('no-store');
    expect(String(signedIn.answer.cookie)).toMatch(new RegExp(`^${ADMIN_COOKIE}=[^;]+; Path=/; HttpOnly; SameSite=Lax; Max-Age=\\d+$`));
    // The cookie is a session, not the password.
    expect(String(signedIn.answer.cookie)).not.toContain(encodeURIComponent(PASSWORD));

    const cookie = cookieOf(signedIn.answer);
    const mine = await server('/v1/whoami', { headers: { cookie } });
    expect(mine.answer.status).toBe(200);
    expect(resultOf(mine.json)).toMatchObject({ you: 'owner', kind: 'owner', grants: { settings: 'on', codes: 'on' } });
    expect(resultOf((await server('/v1/session', { headers: { cookie } })).json)).toMatchObject({ signedIn: true });
    // Under any name: the session, not where the page was reached, is who it is.
    expect((await server('/v1/whoami', { host: 'mail.example.org', headers: { cookie } })).answer.status).toBe(200);
    // What the owner does is in the ledger as the owner's, through the page.
    expect((await server('/v1/mark_handled', { headers: { cookie, ...posting }, body: { messageId: 'k1' } })).answer.status).toBe(200);
    expect(activity(store, { key: 'k1' })[0]).toMatchObject({ actor: 'owner', op: 'mark_handled', outcome: 'done', via: 'page' });
  });

  it('marks the cookie Secure only when the request really arrived over TLS, or always when the deployment says so', async () => {
    claimed();
    const signIn = async (headers: Record<string, string> = {}, origin = 'tls') =>
      String((await server('/auth', { body: { password: PASSWORD }, headers: { ...posting, ...headers }, origin })).answer.cookie);
    expect(await signIn()).not.toContain('Secure');
    // A forwarding header is believed only from a declared trusted proxy.
    expect(await signIn({ 'x-forwarded-proto': 'https' })).not.toContain('Secure');
    process.env.TRUSTED_PROXY = 'true';
    expect(await signIn({ 'x-forwarded-proto': 'https' })).toContain('; Secure');
    delete process.env.TRUSTED_PROXY;
    process.env.WEB_COOKIE_SECURE = 'true';
    expect(await signIn()).toContain('; Secure');
    // Cleared on signing out under the same rule.
    expect(String((await server('/auth/signout', { body: {}, headers: posting })).answer.cookie)).toContain('; Secure');
    process.env.WEB_COOKIE_SECURE = 'auto';
    expect(await signIn()).not.toContain('Secure');
  });

  it('refuses a wrong password without establishing anything', async () => {
    claimed();
    const { token } = makeAgent(store, { name: 'hermes' });
    for (const password of ['not the password', '', token, undefined, 42]) {
      const { answer, json } = await server('/auth', { body: { password }, headers: posting, origin: `wrong-${String(password).slice(0, 8)}` });
      expect(answer.status, String(password).slice(0, 8)).toBe(401);
      expect(errorOf(json)).toMatchObject({ code: 'NOT_GRANTED', message: 'that is not the password' });
      expect(answer.cookie).toBeUndefined();
    }
    // A cookie that is no session is nobody.
    expect((await server('/v1/whoami', { headers: { cookie: `${ADMIN_COOKIE}=not-a-session` } })).answer.status).toBe(401);
    // An agent's token is not the owner's way in at the page, and the owner's password is not a token.
    expect((await server('/v1/whoami', { headers: bearer(PASSWORD) })).answer.status).toBe(401);
    expect(resultOf((await server('/v1/whoami', { headers: bearer(token) })).json)).toMatchObject({ you: 'agent:hermes' });
  });

  it('gives the sign-in a small budget of its own, spent without the password being checked', async () => {
    claimed();
    const attempt = (password: string) => server('/auth', { body: { password }, headers: posting, origin: 'a-guesser' });
    for (let n = 0; n < 10; n += 1) expect((await attempt('wrong')).answer.status).toBe(401);
    // The budget is spent: the right password is not looked at either.
    const refused = await attempt(PASSWORD);
    expect(refused.answer.status).toBe(429);
    expect(refused.answer.headers?.['retry-after']).toBe('60');
    expect(refused.answer.cookie).toBeUndefined();
    // Another client is unaffected.
    expect((await server('/auth', { body: { password: PASSWORD }, headers: posting, origin: 'someone-else' })).answer.status).toBe(200);
  });

  it('counts the sign-in budget by the minute, per client', () => {
    const at = Date.parse('2026-09-29T00:00:00Z');
    expect(Array.from({ length: 10 }, (_, n) => allowAuthAttempt('guesser', at + n)).every(Boolean)).toBe(true);
    expect(allowAuthAttempt('guesser', at + 11)).toBe(false);
    // Another client is unaffected, and the window reopens.
    expect(allowAuthAttempt('someone-else', at + 11)).toBe(true);
    expect(allowAuthAttempt('guesser', at + 60_000)).toBe(true);
  });

  it('does not sign a browser in or out from another site’s page, and takes the password by POST alone', async () => {
    claimed();
    for (const headers of [{ 'sec-fetch-site': 'cross-site' }, { origin: 'https://evil.example', host: '127.0.0.1:8410' }]) {
      const { answer, json } = await server('/auth', { body: { password: PASSWORD }, headers });
      expect(answer.status).toBe(403);
      expect(errorOf(json)).toMatchObject({ code: 'ACTION_REFUSED' });
      expect(answer.cookie).toBeUndefined();
    }
    const session = startAdminSession();
    const out = await server('/auth/signout', { body: {}, headers: { 'sec-fetch-site': 'cross-site', cookie: `${ADMIN_COOKIE}=${session}` } });
    expect(out.answer.status).toBe(403);
    expect(out.answer.cookie).toBeUndefined();
    expect(adminSessionValid(session)).toBe(true);
    for (const path of ['/auth', '/auth/signout', '/auth/claim']) {
      const asked = await server(path);
      expect(asked.answer.status, path).toBe(405);
      expect(asked.answer.headers?.['allow'], path).toBe('POST');
    }
    expect((await server('/auth/nothing', { body: {}, headers: posting })).answer.status).toBe(404);
  });

  it('signs out by ending the session and the cookie, for a device whose session has already ended too', async () => {
    claimed();
    const cookie = cookieOf((await server('/auth', { body: { password: PASSWORD }, headers: posting })).answer);
    const session = decodeURIComponent(cookie.split('=')[1]!);
    expect(adminSessionValid(session)).toBe(true);
    const out = await server('/auth/signout', { body: {}, headers: { ...posting, cookie } });
    expect(out.answer.status).toBe(200);
    expect(out.json).toEqual({ ok: true, result: { signedOut: true } });
    expect(String(out.answer.cookie)).toContain(`${ADMIN_COOKIE}=;`);
    expect(String(out.answer.cookie)).toContain('Max-Age=0');
    expect(adminSessionValid(session)).toBe(false);
    expect((await server('/v1/whoami', { headers: { cookie } })).answer.status).toBe(401);
    // Needs no session: one that has ended still leaves this device holding its cookie, which is cleared here.
    const again = await server('/auth/signout', { body: {}, headers: { ...posting, cookie: `${ADMIN_COOKIE}=expired` } });
    expect(again.answer.status).toBe(200);
    expect(String(again.answer.cookie)).toContain('Max-Age=0');
    expect((await server('/auth/signout', { body: {}, headers: posting })).answer.status).toBe(200);
  });

  it('is claimed once, with the one-time setup code, at /auth/claim', async () => {
    expect(resultOf((await server('/v1/session')).json)).toMatchObject({ claimed: false, signedIn: false, setupFinished: false });
    const code = issueSetupCode()!;
    const wrong = await server('/auth/claim', { body: { code: 'AAAA-BBBB-CCCC-DDDD', password: PASSWORD }, headers: posting });
    expect(wrong.answer.status).toBe(401);
    expect(wrong.json).toMatchObject({ ok: false, error: { code: 'invalid_code' } });
    const weak = await server('/auth/claim', { body: { code, password: 'short' }, headers: posting });
    expect(weak.answer.status).toBe(400);
    expect(errorOf(weak.json)).toMatchObject({ code: 'too_short' });
    expect(adminPasswordSet()).toBe(false);

    const done = await server('/auth/claim', { body: { code, password: PASSWORD }, headers: posting });
    expect(done.answer.status).toBe(200);
    expect(done.json).toEqual({ ok: true, result: { claimed: true } });
    expect(done.answer.cacheControl).toBe('no-store');
    // Whoever claimed it is signed in by the claim.
    const cookie = cookieOf(done.answer);
    expect(cookie).toMatch(new RegExp(`^${ADMIN_COOKIE}=`));
    expect(resultOf((await server('/v1/whoami', { headers: { cookie } })).json)).toMatchObject({ you: 'owner' });
    expect(resultOf((await server('/v1/session', { headers: { cookie } })).json)).toMatchObject({ claimed: true, signedIn: true });

    // Once: the code is spent, and a server that has an owner is not claimed again.
    const again = await server('/auth/claim', { body: { code, password: 'another password' }, headers: posting });
    expect(again.answer.status).toBe(409);
    expect(again.json).toMatchObject({ ok: false, error: { code: 'claimed' } });
    expect(again.answer.cookie).toBeUndefined();
    expect(signInAdmin(PASSWORD)).toBeTruthy();
    expect(signInAdmin('another password')).toBeUndefined();
  });

  it('changes the password only with the current one, and ends the other sessions on request', async () => {
    claimed();
    const cookie = cookieOf((await server('/auth', { body: { password: PASSWORD }, headers: posting })).answer);
    // Two others: the one the claim opened, and one on another device.
    const elsewhere = startAdminSession();
    // Both need the owner's session: nobody else is answered.
    for (const path of ['/auth/password', '/auth/sessions/end-others']) {
      const refused = await server(path, { body: { current: PASSWORD, next: 'another password' }, headers: posting });
      expect(refused.answer.status, path).toBe(401);
      expect(errorOf(refused.json), path).toMatchObject({ code: 'admin_required' });
    }
    const ended = await server('/auth/sessions/end-others', { body: {}, headers: { ...posting, cookie } });
    expect(ended.json).toEqual({ ok: true, result: { ended: 2 } });
    expect(adminSessionValid(elsewhere)).toBe(false);
    expect((await server('/v1/whoami', { headers: { cookie } })).answer.status).toBe(200);

    const wrong = await server('/auth/password', { body: { current: 'not the password', next: 'another password' }, headers: { ...posting, cookie } });
    expect(wrong.answer.status).toBe(401);
    expect(errorOf(wrong.json)).toMatchObject({ code: 'not_accepted' });
    const changed = await server('/auth/password', { body: { current: PASSWORD, next: 'another password' }, headers: { ...posting, cookie } });
    expect(changed.json).toEqual({ ok: true, result: { changed: true } });
    // Every session ended with the change, this one included; this browser is handed a fresh one.
    expect((await server('/v1/whoami', { headers: { cookie } })).answer.status).toBe(401);
    expect((await server('/v1/whoami', { headers: { cookie: cookieOf(changed.answer) } })).answer.status).toBe(200);
    expect(signInAdmin(PASSWORD)).toBeUndefined();
    expect(signInAdmin('another password')).toBeTruthy();
  });

  it('says setup is not finished until the owner finishes it', async () => {
    claimed();
    expect(resultOf((await server('/v1/session')).json)).toMatchObject({ setupFinished: false });
    updateSettings((doc) => { doc.setupCompletedAt = new Date().toISOString(); });
    expect(resultOf((await server('/v1/session')).json)).toMatchObject({ setupFinished: true });
  });
});
