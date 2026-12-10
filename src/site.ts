/**
 * The page's own server: who the request is from, the application shell, and
 * the HTTP door behind it.
 *
 * The page is an application the browser runs (web/, built into dist/web).
 * What is served here is its shell, which is the same document for everyone
 * and holds no mail, so a browser may keep it and an installed app opens
 * without waiting for the network. Everything the shell then shows comes
 * through /v1, the same operations an agent calls (api.ts).
 *
 * Two kinds of caller are told apart here and nowhere else:
 *
 * - an **agent** presents its token as a bearer credential. The token names
 *   it; nothing else in the request can.
 * - the **owner** is a browser signed in with the administrator password,
 *   which holds a session cookie. The four addresses under /auth make and
 *   end that session, and are the only ones that take the password.
 *
 * Where there is no settings store (the preview, the tests), there is no
 * password either, and a request made at this machine's own name is the
 * owner's: see SiteOptions.owner.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { ADMIN_COOKIE, adminCookie, adminSessionOf, routeAdmin, routeProviderRedirect } from './admin-api.js';
import { agentPrincipal, owner, type Principal } from './agents/principal.js';
import { agentByToken, sawAgent } from './agents/registry.js';
import { failed, routeApi, type ApiOptions } from './api.js';
import { isLanguage, type Language } from './lang.js';
import { McpToolError } from './mcp-errors.js';
import { bootId, serverMode } from './services/runtime-control.js';
import {
  adminPasswordSet, endAdminSession, readSettings, signInAdmin,
} from './services/settings-store.js';
import type { StateStore } from './services/state.js';
import { APP_VERSION } from './version.js';
import {
  bearerToken, crossSite, embedded, json, localHost, rateWindow, readCookie, readJson, type WebResponse,
} from './web-http.js';
import { appleTouch180, favicon64, icon192, icon512, maskable512 } from './web-icons.js';
import { framePolicy, MAIL_FRAME, SERVICE_WORKER, SHELL_HEADER } from './web-worker.js';

export interface SiteOptions extends ApiOptions {
  /**
   * How the owner is known. `password`: by a session made with the
   * administrator password, which is the server. `open`: a request made at a
   * localhost name is the owner's, for the preview and the tests, where no
   * settings store stands behind the page.
   */
  owner: 'password' | 'open';
  /** First-run setup is not finished: agents are told to wait, and the page is the setup. */
  setupMode?: boolean | undefined;
}

export const LANGUAGE_COOKIE = 'mailsift_lang';

/**
 * The language a request is answered in, for the few things worded on the
 * server (the install manifest, a notification's device): what the page was
 * switched to, otherwise what the browser asks for.
 */
export function languageOf(req: IncomingMessage): Language {
  const stored = readCookie(req.headers.cookie, LANGUAGE_COOKIE);
  if (isLanguage(stored)) return stored;
  const ranked = String(req.headers['accept-language'] ?? '').split(',')
    .map((part, index) => {
      const [tag = '', ...params] = part.trim().toLowerCase().split(';');
      const q = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
      const weight = q ? Number(q.slice(2)) : 1;
      return { tag: tag.trim(), weight: Number.isFinite(weight) ? weight : 0, index };
    })
    .filter((entry) => entry.tag && entry.weight > 0)
    .sort((a, b) => b.weight - a.weight || a.index - b.index);
  for (const { tag } of ranked) {
    if (tag === 'zh' || tag.startsWith('zh-')) return 'zh-CN';
    if (tag === 'en' || tag.startsWith('en-')) return 'en';
  }
  return 'en';
}

/**
 * Sign-in attempts per client per minute. The addresses under /auth are the
 * only ones that answer without a credential, so they are the only ones an
 * unknown caller can spend guesses on.
 */
export const allowAuthAttempt = rateWindow(10);

/**
 * Sign-in attempts from everywhere together. A per-client budget alone leaves
 * a distributed guesser a fresh ten a minute per address, forever: this caps
 * the whole door, so guessing the password from many addresses at once is
 * still slow. Sixty a minute is far beyond a household signing in.
 */
export const allowAuthAttemptGlobal = rateWindow(60);

// ---- The built page ----

const here = dirname(fileURLToPath(import.meta.url));

interface Bundle {
  /** Path the shell asks for, with a digest of the content in it, so it can be kept for ever. */
  scriptPath: string;
  stylePath: string;
  script: Buffer;
  style: Buffer;
  /** The same, gzipped once at load: the page is read on phones. */
  scriptGz: Buffer;
  styleGz: Buffer;
  /** A short name for this build of the page: what an open page compares with to learn that a newer one is served. */
  build: string;
}

/**
 * The page as the build left it: dist/web beside the compiled server, or the
 * repository's dist/web under tsx. Read once. Without it (a checkout that was
 * never built) the shell says so instead of loading nothing.
 */
function loadBundle(): Bundle | undefined {
  for (const directory of [join(here, '..', 'web'), join(here, '..', 'dist', 'web')]) {
    const script = join(directory, 'app.js');
    const style = join(directory, 'app.css');
    if (!existsSync(script) || !existsSync(style)) continue;
    const js = readFileSync(script);
    const css = readFileSync(style);
    const digest = (content: Buffer): string => createHash('sha256').update(content).digest('base64url').slice(0, 12);
    return {
      script: js, style: css, scriptGz: gzipSync(js), styleGz: gzipSync(css),
      scriptPath: `/assets/app-${digest(js)}.js`, stylePath: `/assets/app-${digest(css)}.css`,
      build: digest(Buffer.concat([js, css])),
    };
  }
  return undefined;
}

let bundle: Bundle | undefined;
let bundleRead = false;
function theBundle(): Bundle | undefined {
  if (!bundleRead) {
    bundle = loadBundle();
    bundleRead = true;
  }
  return bundle;
}

/** For tests and the preview, which build the page after this module loaded. */
export function forgetBundle(): void {
  bundleRead = false;
  bundle = undefined;
}

/** What the installed app's bar is coloured before the page has drawn: the page's own ground, light and dark. */
const LIGHT_BAR = '#f7f7f8';
const DARK_BAR = '#111214';

/**
 * Run before the first paint, so a page opened in the dark is never drawn
 * light first: the look and the language the owner chose on this device,
 * read from where the page keeps them. Nothing else is inline in the shell,
 * and the policy names this script by its digest.
 */
const BOOT_SCRIPT = [
  '(function(){try{',
  "var d=document.documentElement,l=localStorage.getItem('ms-look'),g=localStorage.getItem('ms-lang');",
  "if(l==='dark'||l==='light')d.classList.add(l);",
  "if(!g){g=/^zh/i.test(navigator.language||'')?'zh-CN':'en'}d.lang=g;",
  "var dark=l==='dark'||(l!=='light'&&matchMedia('(prefers-color-scheme: dark)').matches);",
  `var m=document.querySelector('meta[name=theme-color]');if(m)m.content=dark?'${DARK_BAR}':'${LIGHT_BAR}';`,
  '}catch(e){}})();',
].join('');
const BOOT_DIGEST = createHash('sha256').update(BOOT_SCRIPT).digest('base64');

/**
 * The policy of the application page. Nothing loads from anywhere but this
 * server, and no script runs but the page's own file and the few lines
 * above. The page builds everything from text and never from markup, and a
 * message is shown in a document of its own (see framePolicy); this is the
 * lock behind that door.
 */
function appPolicy(): string {
  return [
    "default-src 'none'",
    `script-src 'self' 'sha256-${BOOT_DIGEST}'`,
    "style-src 'self' 'unsafe-inline'",
    // The sentence's serif is inlined into the stylesheet as data (web/fonts/README.md).
    "font-src 'self' data:",
    "img-src 'self' data: blob:",
    "connect-src 'self'",
    "frame-src 'self'",
    "manifest-src 'self'",
    "worker-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

function shell(): string {
  const built = theBundle();
  const head = [
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
    '<meta name="color-scheme" content="light dark">',
    `<meta name="theme-color" content="${LIGHT_BAR}">`,
    '<meta name="referrer" content="no-referrer">',
    '<meta name="mobile-web-app-capable" content="yes">',
    '<meta name="apple-mobile-web-app-capable" content="yes">',
    '<meta name="apple-mobile-web-app-status-bar-style" content="default">',
    '<meta name="apple-mobile-web-app-title" content="mailsift">',
    '<meta name="format-detection" content="telephone=no">',
    '<title>mailsift</title>',
    '<link rel="manifest" href="/manifest.webmanifest">',
    '<link rel="icon" href="/favicon.ico" type="image/png">',
    '<link rel="apple-touch-icon" href="/apple-touch-icon.png">',
    `<script>${BOOT_SCRIPT}</script>`,
    ...(built ? [`<link rel="stylesheet" href="${built.stylePath}">`] : []),
  ].join('\n');
  const body = built
    ? `<div id="app" data-build="${built.build}" data-version="${APP_VERSION}"></div>\n<script type="module" src="${built.scriptPath}"></script>`
    : '<p style="font:16px system-ui;margin:3rem">The page has not been built. Run <code>npm run build</code>, then start mailsift again.</p>';
  return `<!doctype html>\n<html lang="en">\n<head>\n${head}\n</head>\n<body>\n${body}\n</body>\n</html>\n`;
}

const MANIFEST_WORDS: Record<Language, { description: string; code: string; needs: string }> = {
  en: {
    description: 'Your mail, worked by agents and supervised by you: what needs you first.',
    code: 'Latest code',
    needs: 'What needs me',
  },
  'zh-CN': {
    description: '由智能体处理、由你监督的邮箱：先看需要你的。',
    code: '最新验证码',
    needs: '需要我的',
  },
};

function manifest(lang: Language): string {
  const words = MANIFEST_WORDS[lang];
  return JSON.stringify({
    id: '/',
    name: 'mailsift',
    short_name: 'mailsift',
    description: words.description,
    lang,
    start_url: '/',
    scope: '/',
    display: 'standalone',
    display_override: ['standalone'],
    categories: ['productivity', 'utilities'],
    background_color: LIGHT_BAR,
    theme_color: LIGHT_BAR,
    icons: [
      { src: '/icon-192.png?v=4', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icon-512.png?v=4', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icon-maskable.png?v=4', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
    // A long press on the home-screen icon: the two things worth a shortcut. The page reads these on boot.
    shortcuts: [
      { name: words.code, url: '/?focus=code', icons: [{ src: '/icon-192.png?v=4', sizes: '192x192', type: 'image/png' }] },
      { name: words.needs, url: '/', icons: [{ src: '/icon-192.png?v=4', sizes: '192x192', type: 'image/png' }] },
    ],
  });
}

/** Assets a browser fetches before it has a session, and which hold nothing private. */
const PUBLIC_ASSETS: Record<string, { body: string | Buffer; type: string; cache: string }> = {
  '/sw.js': { body: SERVICE_WORKER, type: 'text/javascript; charset=utf-8', cache: 'no-cache' },
  '/icon-192.png': { body: icon192, type: 'image/png', cache: 'public, max-age=604800, immutable' },
  '/icon-512.png': { body: icon512, type: 'image/png', cache: 'public, max-age=604800, immutable' },
  '/icon-maskable.png': { body: maskable512, type: 'image/png', cache: 'public, max-age=604800, immutable' },
  '/apple-touch-icon.png': { body: appleTouch180, type: 'image/png', cache: 'public, max-age=604800, immutable' },
  '/favicon.ico': { body: favicon64, type: 'image/png', cache: 'public, max-age=604800, immutable' },
};

/**
 * Whether a path is one of the things served to anyone, from memory: the
 * shell, its files, the icons, the worker and the manifest. They are outside
 * the page's request budget, so the page still opens when the budget is
 * spent and says so in its own words.
 */
export function publicAsset(path: string): boolean {
  return path === '/' || path === '/manifest.webmanifest' || path.startsWith('/assets/') || Object.hasOwn(PUBLIC_ASSETS, path);
}

/** Sent with every response: never guess a content type, never send a referrer. */
const COMMON_HEADERS = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };

const noStore = (answer: WebResponse): WebResponse => ({ ...answer, cacheControl: 'no-store' });

/** A failure of an address under /auth, in the shape every failure of this server has. */
const refused = (status: number, code: string, message: string, headers?: Record<string, string>): WebResponse =>
  noStore({ ...json(status, { ok: false, error: { code, message } }), ...(headers ? { headers } : {}) });

/**
 * Whether first-run setup is finished: the owner pressed Start (it is in the
 * stored settings), or the server already runs past it. Without a settings
 * store there is none to finish.
 */
function setupFinished(options: SiteOptions): boolean {
  if (options.owner === 'open' || serverMode() !== 'setup') return true;
  try {
    return Boolean(readSettings().setupCompletedAt);
  } catch {
    return false;
  }
}

/** Whether the request is the owner's. */
function ownerOf(req: IncomingMessage, options: SiteOptions): { is: boolean; session: string } {
  if (options.owner === 'open') return { is: localHost(req.headers.host), session: '' };
  const session = adminSessionOf(req);
  return { is: Boolean(session), session };
}

/**
 * Who a request under /v1 is from: the agent its bearer token names, or the
 * owner. A token that names nobody is refused outright, never taken for the
 * owner's browser: a caller that presents a credential means to be known by it.
 */
function principalOf(req: IncomingMessage, store: StateStore, options: SiteOptions): Principal | 'bad-token' | undefined {
  const token = bearerToken(req);
  if (token) {
    const agent = agentByToken(store, token);
    if (!agent) return 'bad-token';
    sawAgent(store, agent);
    return agentPrincipal(agent.name, agent.grants, 'http');
  }
  return ownerOf(req, options).is ? owner('page') : undefined;
}

/**
 * Serve one request that is not for /mcp. Returns the response rather than
 * writing it, so routing and who-is-asking can be tested without a socket.
 */
export async function routeSite(
  req: IncomingMessage, url: URL, store: StateStore, options: SiteOptions,
): Promise<WebResponse> {
  const answer = await route(req, url, store, options);
  answer.headers = { ...COMMON_HEADERS, ...(answer.headers ?? {}) };
  return answer;
}

async function route(req: IncomingMessage, url: URL, store: StateStore, options: SiteOptions): Promise<WebResponse> {
  const path = url.pathname;
  const method = req.method ?? 'GET';
  const reading = method === 'GET' || method === 'HEAD';
  const lang = options.lang ?? languageOf(req);

  // ---- What anyone may have: it holds nothing private ----
  if (reading) {
    if (path === '/manifest.webmanifest') {
      return {
        status: 200, body: manifest(lang), contentType: 'application/manifest+json',
        // It differs by language, so no shared cache may hand one reader's copy to another.
        cacheControl: 'private, max-age=3600', headers: { vary: 'Accept-Language, Cookie' },
      };
    }
    const asset = PUBLIC_ASSETS[path];
    if (asset) return { status: 200, body: asset.body, contentType: asset.type, cacheControl: asset.cache };
    if (path.startsWith('/assets/')) {
      const built = theBundle();
      // Named by a digest of what is in it: a browser may keep it for ever, and a new build is a new name.
      const cacheControl = 'public, max-age=31536000, immutable';
      const gzipped = /(?:^|[,\s])gzip(?:\s*;\s*q=(?!0(?:\.0+)?(?:[,\s]|$))[^,]*|,)/.test(req.headers['accept-encoding'] ?? '');
      if (built && path === built.scriptPath) return gzipped
        ? { status: 200, body: built.scriptGz, contentType: 'text/javascript; charset=utf-8', cacheControl, headers: { 'content-encoding': 'gzip', vary: 'Accept-Encoding' } }
        : { status: 200, body: built.script, contentType: 'text/javascript; charset=utf-8', cacheControl };
      if (built && path === built.stylePath) return gzipped
        ? { status: 200, body: built.styleGz, contentType: 'text/css; charset=utf-8', cacheControl, headers: { 'content-encoding': 'gzip', vary: 'Accept-Encoding' } }
        : { status: 200, body: built.style, contentType: 'text/css; charset=utf-8', cacheControl };
      return { status: 404, body: 'not found', contentType: 'text/plain; charset=utf-8', cacheControl: 'no-store' };
    }
    if (path === '/mail-frame') {
      // The empty document a message is shown in. It is the same for every message, so the browser may
      // keep it; what differs is its policy.
      return {
        status: 200, body: MAIL_FRAME, contentType: 'text/html; charset=utf-8', cacheControl: 'private, max-age=86400',
        headers: { 'content-security-policy': framePolicy(url.searchParams.get('images') === '1'), 'x-frame-options': 'SAMEORIGIN' },
      };
    }
    // The OAuth provider sending the browser back after a mailbox's sign-in was started in the page;
    // it carries its own single-use state, not a session.
    if (options.owner === 'password' && path === '/' && url.searchParams.has('state')) {
      const back = await routeProviderRedirect(url, lang);
      if (back) return back;
    }
  }

  // Nothing under these is an image, a stylesheet or a frame. A request that says it is one was put
  // there by a document, possibly a message.
  if ((path.startsWith('/v1/') || path.startsWith('/auth')) && embedded(req)) {
    return refused(403, 'ACTION_REFUSED', 'not an embeddable resource');
  }

  // ---- Who the page is talking to, before it is anyone ----
  if (path === '/v1/session' && reading) {
    const who = ownerOf(req, options);
    return noStore(json(200, {
      ok: true,
      result: {
        // Whether anyone has chosen the administrator password yet: until then the page is the claim form.
        claimed: options.owner === 'open' ? true : adminPasswordSet(),
        signedIn: who.is,
        password: options.owner === 'password',
        setupFinished: setupFinished(options),
        mode: serverMode(),
        version: APP_VERSION,
        build: theBundle()?.build ?? '',
        boot: bootId(),
      },
    }));
  }

  if (path.startsWith('/auth')) {
    if (method !== 'POST') return refused(405, 'INVALID_ARGUMENT', 'use POST', { allow: 'POST' });
    // Signing a browser in or out from another site's page would let that site decide what this browser holds.
    if (crossSite(req)) return refused(403, 'ACTION_REFUSED', 'a request from another site is refused');
    if (options.owner !== 'password') return refused(404, 'NOT_FOUND', 'this server has no password to sign in with');

    if (path === '/auth/signout') {
      // Needs no session: one that has ended still leaves this device holding its cookie, which is cleared here.
      const session = readCookie(req.headers.cookie, ADMIN_COOKIE);
      if (session) endAdminSession(session);
      return { ...noStore(json(200, { ok: true, result: { signedOut: true } })), cookie: adminCookie(req, '', 0) };
    }
    const client = options.origin ?? 'unknown';
    if (path === '/auth') {
      if (!allowAuthAttempt(client) || !allowAuthAttemptGlobal('all')) return refused(429, 'ACTION_REFUSED', 'too many attempts; wait a minute', { 'retry-after': '60' });
      const body = await readJson(req, 4096);
      const password = typeof body?.['password'] === 'string' ? body['password'] : '';
      const session = password ? signInAdmin(password) : undefined;
      if (!session) return refused(401, 'NOT_GRANTED', 'that is not the password');
      return { ...noStore(json(200, { ok: true, result: { signedIn: true } })), cookie: adminCookie(req, session) };
    }
    // Claiming the server, changing the password and ending other sessions keep their one implementation,
    // the settings API's, which holds their limits and their checks.
    const forwarded: Record<string, string> = {
      '/auth/claim': '/api/admin/claim', '/auth/password': '/api/admin/password', '/auth/sessions/end-others': '/api/admin/sessions/end-others',
    };
    const target = forwarded[path];
    if (!target) return refused(404, 'NOT_FOUND', 'there is no such address');
    const who = ownerOf(req, options);
    const answered = await routeAdmin(req, new URL(target, 'http://mailsift.invalid'), {
      lang, nonce: '', client, version: APP_VERSION, admin: who.session,
    });
    if (!answered) return refused(404, 'NOT_FOUND', 'there is no such address');
    // Said in the shape the rest of the page reads, from the structured body
    // the settings API answered with (its serialization as a fallback).
    let said: Record<string, unknown> = {};
    if (answered.value && typeof answered.value === 'object') said = answered.value as Record<string, unknown>;
    else { try { said = JSON.parse(String(answered.body)) as Record<string, unknown>; } catch { /* the status speaks */ } }
    const good = answered.status >= 200 && answered.status < 300;
    return {
      ...noStore(json(answered.status, good
        ? { ok: true, result: said }
        : { ok: false, error: (said['error'] && typeof said['error'] === 'object')
            ? said['error']
            : { code: String(said['code'] ?? 'ACTION_REFUSED'), message: String(said['error'] ?? 'refused') } })),
      ...(answered.cookie ? { cookie: answered.cookie } : {}),
      ...(answered.headers ? { headers: answered.headers } : {}),
    };
  }

  // ---- The operations ----
  if (path.startsWith('/v1/')) {
    const principal = principalOf(req, store, options);
    if (principal === 'bad-token') {
      // Recorded so a rejected attempt is visible; the value presented is never stored.
      store.recordMcpAudit('unauthorized', options.origin ?? 'unknown', false);
      return { ...noStore(json(401, { ok: false, error: { code: 'NOT_GRANTED', message: 'this token names no agent that is at work' } })), headers: { 'www-authenticate': 'Bearer' } };
    }
    if (!principal) {
      return noStore(json(401, { ok: false, error: { code: 'NOT_GRANTED', message: 'sign in, or present an agent\'s token as a bearer credential' } }));
    }
    // Until setup is finished there is nothing for an agent to work: the owner's page is the setup.
    if (options.setupMode && principal.kind === 'agent') {
      return failed(new McpToolError('SERVER_MISCONFIGURED', 'setup is not finished', 'The owner finishes it in the page; call again afterwards.'));
    }
    const answered = await routeApi(req, url, principal, store, { ...options, lang });
    return answered ?? refused(404, 'NOT_FOUND', 'there is no such address');
  }

  // ---- The page itself ----
  if (reading) {
    // An address that is not the page (an old bookmark, /settings, /signin) goes to the page, which
    // keeps its places after the #.
    if (path !== '/') {
      return { status: 303, body: '', contentType: 'text/html; charset=utf-8', cacheControl: 'no-store', headers: { location: '/' } };
    }
    return {
      status: 200, body: shell(), contentType: 'text/html; charset=utf-8',
      // Asked for afresh each time, and kept by the worker for when the network does not answer.
      cacheControl: 'no-cache',
      headers: {
        'content-security-policy': appPolicy(),
        'x-frame-options': 'DENY',
        'cross-origin-opener-policy': 'same-origin',
        'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()',
        [SHELL_HEADER]: '1',
      },
    };
  }
  return refused(404, 'NOT_FOUND', 'there is no such address');
}
