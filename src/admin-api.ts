/**
 * The settings: what is stored, how it is checked and saved, and how a
 * mailbox signs in. This is the action layer behind the settings operations
 * (get_settings, update_settings, manage_mailbox and the two tests), which
 * call it through callAdmin: each check and each save has the one
 * implementation, whoever asks.
 *
 * Who may ask is the gate's to decide before anything here runs: the owner,
 * or an agent granted `settings`; an agent granted only `rules` is let
 * through to the triage rules (TRIAGE_RULE_KEYS) and nothing else. Three
 * things are reached directly, by a request and never by an operation, since
 * they make or change the owner's own session: claiming the server with the
 * one-time setup code, changing the password, and ending other sessions. So
 * is the OAuth provider's redirect, which carries its own single-use state.
 *
 * Secrets go one way. A caller can set or clear one, and is told whether one
 * is set, never what it is.
 */
import { createHash, randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { ConfigError, mailboxAccount, PROVIDER_PRESETS, type AuthKind } from './config.js';
import {
  authorizedScope, authorizedUsernames, buildTokenRecord, exchangeCode, getOAuthProvider, TokenStore,
} from './imap/auth.js';
import { discoverMailboxFolders } from './imap/client.js';
import { imapErrorText } from './imap/connection.js';
import { getLogger } from './logger.js';
import { scopeAllowsSending } from './smtp.js';
import {
  ACCESS_TOKEN_KEYS, checkField, crossFieldProblems, FIELD_BY_KEY, ownerOnlySetting, SECRET_KEYS, SECTION_TITLES, SETTING_FIELDS, TRIAGE_RULE_KEYS, words,
  type FieldProblem,
} from './settings-catalog.js';
import { sendTestNotification } from './services/sink.js';
import { resolveLlmBaseUrl } from './services/triage.js';
import { aiGatewayHeaders, askDecision, DECIDER_QUESTIONS } from './services/decider.js';
import type { StateStore } from './services/state.js';
import {
  changeMailboxes, mailboxesChangeInPlace, restartState, requestRestart, serverMode, supervised, type RestartOutcome,
} from './services/runtime-control.js';
import {
  applyLiveSettings, applySettings, effectiveValue, isOAuthProvider, mailboxReadiness, pendingChange, putMailboxesInPlace, readyAccounts,
} from './services/settings-runtime.js';
import {
  ADMIN_PASSWORD_MIN, adminPasswordSet, adminSessionValid, changeAdminPassword, claimAdmin, endOtherAdminSessions,
  newMailboxId, passwordProblem, readSettings, savePendingSignIn, startAdminSession, takePendingSignIn, updateSettings,
  type MailboxSettings, type PendingSignIn, type SettingsDocument,
} from './services/settings-store.js';
import { hostPort, requestChannel } from './web-access.js';
import { json, rateWindow, readCookie, readJson, syntheticRequest, type WebResponse } from './web-http.js';
import type { Language } from './lang.js';

const log = getLogger('settings');

export const ADMIN_COOKIE = 'mailsift_admin';
const ADMIN_MAX_AGE = 30 * 24 * 60 * 60;
/** Where the provider sends the browser when the page is not opened at a loopback address. */
const PASTE_REDIRECT = 'http://localhost:8765/';
const OAUTH_TTL_MS = 15 * 60_000;

const allowClaimPerClient = rateWindow(10);
const allowClaimOverall = rateWindow(60);
const allowTest = rateWindow(20);

export interface AdminContext {
  lang: Language;
  nonce: string;
  client: string;
  version: string;
  /** The signed-in administrator's session token, or '' for none. */
  admin: string;
  /** The stored mail, for the pages that read it (the delivery log, the devices told); absent where there is none. */
  store?: StateStore;
  /**
   * The call is an agent's, granted the settings: the settings that are the
   * owner's alone (ownerOnlySetting) are refused it, and so is sending a
   * stored mailbox password to a server it was not given for.
   */
  byAgent?: boolean;
  /**
   * The caller presented the admin token (MCP_ADMIN_TOKEN): it may do what a
   * session may, with two differences that follow from having no session.
   * It is never handed a session cookie, so changing the password ends every
   * browser's, and ending other sessions ends all of them.
   */
  adminByToken?: boolean;
  /**
   * The only settings this caller may save, when it holds the write token
   * rather than the administrator's: it reaches /api/admin/settings for
   * those keys alone. Undefined for everyone else.
   */
  scope?: readonly string[];
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

/** The request's administrator session, when it carries a valid one. */
export function adminSessionOf(req: IncomingMessage): string {
  const token = readCookie(req.headers.cookie, ADMIN_COOKIE);
  if (!token) return '';
  try {
    return adminSessionValid(token) ? token : '';
  } catch {
    return '';
  }
}

export function adminCookie(req: IncomingMessage, token: string, maxAge = ADMIN_MAX_AGE): string {
  const setting = (process.env.WEB_COOKIE_SECURE ?? 'auto').trim().toLowerCase();
  const secure = setting === 'true' || (setting !== 'false' && requestChannel(req) === 'https');
  return `${ADMIN_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

const noStore = (answer: WebResponse): WebResponse => ({ ...answer, cacheControl: 'no-store' });
const ok = (value: unknown): WebResponse => noStore(json(200, value));
const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}): WebResponse =>
  noStore(json(status, { error: message, code, ...extra }));

const redirect = (location: string, cookie?: string): WebResponse => ({
  status: 303, body: '', contentType: 'text/html; charset=utf-8', cacheControl: 'no-store',
  headers: { location }, ...(cookie ? { cookie } : {}),
});

// ---------------------------------------------------------------------------
// What the page is shown
// ---------------------------------------------------------------------------

function safeMailbox(mailbox: MailboxSettings, authorized: ReadonlySet<string>): Record<string, unknown> {
  const oauth = isOAuthProvider(mailbox.provider);
  const scope = oauth ? authorizedScope(mailbox.username) : undefined;
  const auth = (PROVIDER_PRESETS as Record<string, { auth: AuthKind }>)[mailbox.provider]?.auth ?? 'password';
  return {
    id: mailbox.id,
    provider: mailbox.provider,
    username: mailbox.username,
    name: mailbox.name ?? '',
    host: mailbox.host ?? '',
    port: mailbox.port ?? null,
    ssl: mailbox.ssl ?? true,
    folders: mailbox.folders ?? [],
    smtpHost: mailbox.smtpHost ?? '',
    smtpPort: mailbox.smtpPort ?? null,
    fromName: mailbox.fromName ?? '',
    authservId: mailbox.authservId ?? '',
    enabled: mailbox.enabled,
    oauth,
    hasPassword: Boolean(mailbox.password),
    readiness: mailboxReadiness(mailbox, authorized),
    // An Outlook authorization from before sending was asked for reads only.
    ...(oauth && scope !== undefined ? { canSend: scopeAllowsSending(auth, scope) } : {}),
  };
}

function statePayload(req: IncomingMessage, doc: SettingsDocument, store?: StateStore): Record<string, unknown> {
  const authorized = authorizedUsernames();
  const values: Record<string, string> = {};
  const secrets: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(doc.values)) {
    if (!FIELD_BY_KEY.has(key)) continue;
    if (SECRET_KEYS.has(key)) secrets[key] = Boolean(value);
    else values[key] = value;
  }
  return {
    mode: serverMode(),
    setupComplete: Boolean(doc.setupCompletedAt),
    restart: restartState(),
    supervised: supervised(),
    values,
    secrets,
    mailboxes: doc.mailboxes.map((mailbox) => safeMailbox(mailbox, authorized)),
    oauthApps: {
      gmail: Boolean(doc.values['GMAIL_CLIENT_ID']),
      outlook: Boolean(doc.values['OUTLOOK_CLIENT_ID']),
    },
    channel: requestChannel(req),
    timeZone: process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone,
    // The devices with browser notifications on, for the channels list.
    devices: store ? store.listPushSubscriptions().length : 0,
  };
}

/**
 * The latest notifications and how their delivery stands, for the settings
 * page's log. A verification code is never carried: a delivered one was struck
 * from its row, and one still waiting is left out here.
 */
export function deliveriesOf(store: StateStore | undefined, limit = 100): Record<string, unknown>[] {
  if (!store) return [];
  return store.recentNotifications(limit).map((row) => ({
    key: row.notificationKey,
    createdAt: row.createdAt,
    deliveredAt: row.deliveredAt,
    attempts: row.attempts,
    lastError: row.lastError,
    nextAttemptAt: row.nextAttemptAt,
    subject: row.message.subject ?? '',
    from: row.message.fromName || row.message.fromAddr || '',
    account: row.message.accountLabel ?? row.message.account,
    importance: row.result.importance,
    category: row.result.category,
  }));
}

// ---------------------------------------------------------------------------
// Applying a change
// ---------------------------------------------------------------------------

type Applied = 'none' | RestartOutcome;

/**
 * After a save: during setup nothing is running that read the old values,
 * so they are applied in place; afterwards a restart applies them, and only
 * when what the service runs on actually changed. The mailboxes are the
 * exception: while mail is being checked, a mailbox added, changed, removed
 * or signed in is taken in place, and only its own connections change.
 */
function apply(doc: SettingsDocument, reason: string, signedIn?: string): Applied {
  const authorized = authorizedUsernames();
  // What is read where it is used holds from now on, whatever else the save needs.
  applyLiveSettings(doc);
  if (serverMode() === 'setup') {
    applySettings(doc, authorized);
    return 'none';
  }
  const change = pendingChange(doc, authorized);
  if (change === 'none') {
    // Signed in again to a mailbox already being checked: nothing in the list changed, but its connections start over.
    if (signedIn) takeMailboxes(doc, authorized, signedIn);
    return restartState().pending ? 'scheduled' : 'none';
  }
  if (change === 'mailboxes' && takeMailboxes(doc, authorized, signedIn)) return 'none';
  return requestRestart(reason);
}

/**
 * Hand the running service its new mailboxes, when it can take them: it is
 * checking mail, no restart is coming, and a mailbox is left to check. The
 * last one going away is a restart, into serving the page alone. A mailbox
 * just signed in to (`signedIn`) connects again and is checked at once, even
 * when it was in the list already: listeners that a refused sign-in sent into
 * a long wait would otherwise sit it out.
 */
function takeMailboxes(doc: SettingsDocument, authorized: ReadonlySet<string>, signedIn?: string): boolean {
  if (!mailboxesChangeInPlace() || readyAccounts(doc, authorized).length === 0) return false;
  changeMailboxes(putMailboxesInPlace(doc, authorized), signedIn ? [signedIn] : []);
  return true;
}

function fieldErrors(problems: FieldProblem[], lang: Language): Record<string, string> {
  return Object.fromEntries(problems.map((problem) => [problem.key, words(problem.message, lang)]));
}

/**
 * The values a save or a test would leave, from the page's changes: a string
 * sets a value ('' resets it to the default), null clears it. A secret left
 * out keeps what is stored. `scope` narrows what may be saved to those keys:
 * anything else is refused as a key that is no setting is.
 */
function mergeValues(
  current: Record<string, string>, changes: unknown, lang: Language, scope?: readonly string[], byAgent = false,
): { values: Record<string, string>; errors: Record<string, string> } {
  const values = { ...current };
  const problems: FieldProblem[] = [];
  if (changes && typeof changes === 'object' && !Array.isArray(changes)) {
    for (const [key, raw] of Object.entries(changes as Record<string, unknown>).slice(0, 200)) {
      const field = FIELD_BY_KEY.get(key);
      if (!field) {
        problems.push({ key, message: { en: 'Not a setting.', zh: '不是可设置的项。' } });
        continue;
      }
      if (scope && !scope.includes(key)) {
        problems.push({ key, message: { en: 'This credential cannot change this setting.', zh: '这个凭证不能修改这一项。' } });
        continue;
      }
      if (byAgent && ownerOnlySetting(key)) {
        problems.push({ key, message: { en: 'Only the owner changes this, at the settings page.', zh: '这一项只能由主人在设置页修改。' } });
        continue;
      }
      // The rules that decide mail are the rules grant's, whichever operation an agent reaches them by.
      if (byAgent && (TRIAGE_RULE_KEYS as readonly string[]).includes(key)) {
        problems.push({ key, message: { en: 'An agent changes this with set_triage_rules, under the rules grant.', zh: '智能体需用 set_triage_rules 修改这一项（需要“修改规则”授权）。' } });
        continue;
      }
      if (raw === null) {
        // Clearing a secret leaves a tombstone, not a deletion: deletion
        // would fall back to whatever the environment held at startup, and a
        // key the owner cleared here (believing it rotated away) would quietly
        // come back into use. An empty stored value projects as empty and
        // reads everywhere as "not set".
        if (SECRET_KEYS.has(key) || (ACCESS_TOKEN_KEYS as readonly string[]).includes(key)) values[key] = '';
        else delete values[key];
        continue;
      }
      if (typeof raw !== 'string') {
        problems.push({ key, message: { en: 'Not a valid value.', zh: '值无效。' } });
        continue;
      }
      if (field.type === 'secret' && raw.trim() === '') continue;
      const checked = checkField(field, raw);
      if ('problem' in checked) problems.push({ key, message: checked.problem });
      else if (checked.value === '') delete values[key];
      else values[key] = checked.value;
    }
  }
  if (!problems.length) problems.push(...crossFieldProblems(values));
  return { values, errors: fieldErrors(problems, lang) };
}

// ---------------------------------------------------------------------------
// Mailboxes
// ---------------------------------------------------------------------------

const text = (value: unknown, max: number): string => (typeof value === 'string' ? value.trim().slice(0, max) : '');

function portOf(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : Number.NaN;
}

/**
 * A mailbox from the page's form, on top of the stored one it edits. The
 * password is kept when the field was left empty, and dropped when the
 * mailbox moves to a provider that signs in with OAuth.
 */
function mailboxFrom(raw: unknown, existing: MailboxSettings | undefined): MailboxSettings {
  const m = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const provider = text(m['provider'], 40).toLowerCase();
  const typed = typeof m['password'] === 'string' ? (m['password'] as string).slice(0, 1000) : '';
  const password = isOAuthProvider(provider) ? '' : typed || existing?.password || '';
  const folders = Array.isArray(m['folders'])
    ? (m['folders'] as unknown[]).filter((f): f is string => typeof f === 'string').map((f) => f.trim().slice(0, 300)).filter(Boolean).slice(0, 100)
    : [];
  const mailbox: MailboxSettings = {
    id: existing?.id ?? newMailboxId(),
    provider,
    // Lower case throughout, so the address and its OAuth record always match.
    username: text(m['username'], 320).toLowerCase(),
    enabled: m['enabled'] !== false,
  };
  const set = <K extends keyof MailboxSettings>(key: K, value: MailboxSettings[K] | '' | undefined): void => {
    if (value !== '' && value !== undefined) mailbox[key] = value as MailboxSettings[K];
  };
  set('password', password);
  set('name', text(m['name'], 160));
  set('host', text(m['host'], 255));
  set('port', portOf(m['port']));
  if (m['ssl'] === false) mailbox.ssl = false;
  if (folders.length) mailbox.folders = folders;
  set('smtpHost', text(m['smtpHost'], 255));
  set('smtpPort', portOf(m['smtpPort']));
  set('fromName', text(m['fromName'], 160));
  set('authservId', text(m['authservId'], 255));
  return mailbox;
}

/** What decides which server a mailbox's password is sent to. */
const CONNECTION_FIELDS = ['provider', 'username', 'host', 'port', 'ssl', 'smtpHost', 'smtpPort'] as const;

/** Where a mailbox is read and sent from, apart from who it is: what an OAuth token is sent to. */
const SERVER_FIELDS = ['host', 'port', 'ssl', 'smtpHost', 'smtpPort'] as const;

/**
 * For an agent's save or test of a mailbox: a credential mailsift keeps goes
 * only to the server it was given for. A stored password: a change of where it
 * would be sent is refused unless the password is given again with it, which
 * the agent can only do if it knows it already. A Google or Microsoft sign-in:
 * its token goes to the provider's own servers and nowhere else, so an agent
 * sets no server for such a mailbox, and changes none the owner set.
 */
function passwordMoved(existing: MailboxSettings | undefined, raw: unknown, mailbox: MailboxSettings, lang: Language): string | undefined {
  const zh = lang === 'zh-CN';
  const oauthNow = isOAuthProvider(mailbox.provider);
  const oauthBefore = Boolean(existing && isOAuthProvider(existing.provider));
  // How a stored mailbox signs in, with Google, with Microsoft or with a password, is the owner's to change: a
  // round trip through a password provider would otherwise carry a server of the agent's back into an OAuth one,
  // and a switch between the two providers sends one provider's token to the other.
  if (existing && (oauthNow || oauthBefore) && existing.provider !== mailbox.provider) {
    return zh ? '邮箱的登录方式只能由主人在设置页修改。' : 'How a mailbox signs in is the owner\'s to change, at the settings page.';
  }
  if (oauthNow) {
    // A sign-in's token is kept by address: the address of a mailbox that signs in with a provider is the
    // owner's to change, and a new one is not made for an address whose token is kept already, which would
    // send that token, perhaps the other provider's, wherever this mailbox signs in.
    if (existing ? existing.username.toLowerCase() !== mailbox.username.toLowerCase() : authorizedUsernames().has(mailbox.username.toLowerCase())) {
      return zh
        ? '用 Google 或 Microsoft 登录的邮箱地址只能由主人在设置页修改或重新添加。'
        : 'The address of a mailbox that signs in with Google or Microsoft is the owner\'s to change or add again, at the settings page.';
    }
    // Compared only with this very sign-in as it is stored, never with servers an agent set on the way.
    const same = existing && existing.provider === mailbox.provider ? existing : undefined;
    const moved = same
      ? SERVER_FIELDS.some((key) => String(same[key] ?? '') !== String(mailbox[key] ?? ''))
      : SERVER_FIELDS.some((key) => mailbox[key] !== undefined);
    if (!moved) return undefined;
    return zh
      ? '用 Google 或 Microsoft 登录的邮箱只连接服务商自己的服务器；服务器设置只能由主人在设置页修改。'
      : 'A mailbox that signs in with Google or Microsoft is reached only at the provider\'s own servers; its server settings are the owner\'s to change, at the settings page.';
  }
  if (!existing?.password) return undefined;
  const typed = raw && typeof raw === 'object' && typeof (raw as Record<string, unknown>)['password'] === 'string'
    && ((raw as Record<string, unknown>)['password'] as string).length > 0;
  if (typed) return undefined;
  const moved = CONNECTION_FIELDS.some((key) => String(existing[key] ?? '') !== String(mailbox[key] ?? ''));
  if (!moved) return undefined;
  return lang === 'zh-CN'
    ? '已保存的密码只发往原来的服务器。要改服务器，请同时给出密码，或请主人在设置页修改。'
    : 'The stored password is sent only to the server it was given for. Give the password with this change, or let the owner make it at the settings page.';
}

function mailboxProblem(mailbox: MailboxSettings, doc: SettingsDocument, lang: Language): string | undefined {
  const zh = lang === 'zh-CN';
  if (!(PROVIDER_PRESETS as Record<string, unknown>)[mailbox.provider]) return zh ? '请选择邮件服务商。' : 'Choose a provider.';
  const clash = doc.mailboxes.find((other) => other.id !== mailbox.id && other.username.toLowerCase() === mailbox.username.toLowerCase());
  if (clash) return zh ? '这个邮箱已经添加过了。' : 'This mailbox is already added.';
  try {
    mailboxAccount(mailbox);
    return undefined;
  } catch (error) {
    const message = error instanceof ConfigError ? error.message : String(error);
    if (!zh) return message;
    if (/not an email address/.test(message)) return '请输入有效的邮箱地址。';
    if (/needs the IMAP server address/.test(message)) return '这个服务商需要填写 IMAP 服务器地址（在“服务器与发信”中）。';
    if (/enter the app password/.test(message)) return '请填写这个邮箱的应用专用密码（授权码）。';
    if (/port must be between/.test(message)) return '端口应为 1–65535 之间的整数。';
    if (/is not a server address/.test(message)) return '服务器地址格式不对。';
    return message;
  }
}

/** A connection failure in words the person at the page can act on. */
/** A loopback, private, link-local or unspecified address: not a public mail server. */
function isNonPublicAddress(address: string): boolean {
  const bare = address.trim().toLowerCase().replace(/^::ffff:/, '');
  if (bare === '::1' || bare === '::' || /^[fd][0-9a-f]*:/i.test(bare)) return true;
  const parts = bare.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b] = parts as [number, number, number, number];
  return a === 0 || a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

/**
 * What an agent may not point a mailbox at: anything that is not a public
 * address. A settings-granted agent could otherwise use the connection test
 * (and later the poller) to probe the owner's own network, one IMAP login at
 * a time, and read the port map out of the failure categories. The owner may
 * still run a mail server on the LAN; this binds agents only. One residual
 * stays: the name is resolved here and again by the client, so a hostile DNS
 * could answer public here and private there — the check raises the cost from
 * a form field to owning DNS, which is the honest limit of a pre-flight check.
 */
async function agentMailboxTargetProblem(host: string | undefined, lang: Language): Promise<string | undefined> {
  const zh = lang === 'zh-CN';
  const denied = (): string => zh
    ? '代理只能测试公网上的邮箱服务器地址。'
    : 'An agent may only test mailboxes on public mail servers.';
  const target = (host ?? '').trim();
  // No host of its own: the provider preset's server, a vendor's public one.
  if (!target) return undefined;
  let addresses: string[];
  try {
    addresses = isIP(target) ? [target] : (await lookup(target, { all: true })).map((entry) => entry.address);
  } catch {
    // Unresolvable reaches nothing: the connection path will say so itself.
    // (A name that resolves public here and private at connect time is the
    // documented residual — it needs hostile DNS, not just a form field.)
    return undefined;
  }
  return addresses.length === 0 || addresses.some(isNonPublicAddress) ? denied() : undefined;
}

/** The password travelled in plain text, when IMAP is used without SSL to a non-loopback host. */
function plaintextImapWarning(mailbox: MailboxSettings, lang: Language): string | undefined {
  if (mailbox.ssl !== false) return undefined;
  const host = (mailbox.host ?? '').trim().toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host.startsWith('127.')) return undefined;
  return lang === 'zh-CN'
    ? '注意：这个邮箱没有开启 SSL，登录密码会以明文发送。建议开启 SSL。'
    : 'Note: this mailbox does not use SSL, so the sign-in password travels in plain text. Consider turning SSL on.';
}

function connectionProblem(error: unknown, lang: Language, forAgent = false): string {
  const zh = lang === 'zh-CN';
  const detail = imapErrorText(error);
  const lower = detail.toLowerCase();
  const failed = error && typeof error === 'object' && (error as { authenticationFailed?: boolean }).authenticationFailed;
  if (failed || /authenticat|login failed|invalid credentials|logon failure|\bno \[auth/.test(lower)) {
    return zh
      ? '服务器拒绝了登录。请检查邮箱地址和应用专用密码（授权码），并确认邮箱设置里已开启 IMAP。'
      : 'The server refused the sign-in. Check the address and the app password, and that IMAP is turned on in the mailbox\'s settings.';
  }
  if (/enotfound|eai_again|getaddrinfo/.test(lower)) {
    return zh ? '找不到这个服务器地址。' : 'That server address could not be found.';
  }
  if (/econnrefused|etimedout|timed out|timeout|ehostunreach|enetunreach|given up/.test(lower)) {
    return zh ? '无法连接到服务器。请检查服务器地址、端口和 SSL 设置。' : 'Could not reach the server. Check its address, port and SSL setting.';
  }
  if (/certificate|ssl|tls|self.signed/.test(lower)) {
    return zh ? '加密连接失败（证书或 SSL 设置不对）。' : 'The encrypted connection failed (certificate or SSL setting).';
  }
  if (/no authorization record|authorize this mailbox|has no authorization/.test(lower)) {
    return zh ? '请先登录授权这个邮箱。' : 'Sign in to this mailbox first.';
  }
  // An agent is given the category, never the provider's raw words: an error
  // string can carry the address it dialled and where the failure really was.
  if (forAgent) return zh ? '连接失败。' : 'The connection failed.';
  return detail.slice(0, 300) || (zh ? '连接失败。' : 'The connection failed.');
}

// ---------------------------------------------------------------------------
// OAuth
// ---------------------------------------------------------------------------

function oauthKind(provider: string): AuthKind | undefined {
  const auth = (PROVIDER_PRESETS as Record<string, { auth: AuthKind }>)[provider]?.auth;
  return auth === 'gmail_oauth' || auth === 'outlook_oauth' ? auth : undefined;
}

/** The provider settings as stored, so a client ID saved a moment ago is used before any restart. */
function oauthSource(doc: SettingsDocument): Record<string, string | undefined> {
  return { ...process.env, ...doc.values };
}

function sendingAsked(doc: SettingsDocument): boolean {
  return (doc.values['SMTP_ENABLED'] ?? process.env.SMTP_ENABLED ?? 'true').toLowerCase() !== 'false';
}

/** Back to the page's own origin, and only to an address of that shape. */
function returnOrigin(req: IncomingMessage): string {
  const host = String(req.headers.host ?? '').toLowerCase();
  if (!/^[a-z0-9.\-[\]:]+$/.test(host)) return '';
  return `${requestChannel(req) === 'https' ? 'https' : 'http'}://${host}`;
}

async function finishSignIn(
  pending: PendingSignIn, code: string, lang: Language, via: 'page' | 'token' = 'page',
): Promise<{ ok: true; applied: Applied } | { ok: false; message: string }> {
  const zh = lang === 'zh-CN';
  const doc = readSettings();
  const mailbox = doc.mailboxes.find((m) => m.id === pending.mailboxId);
  const auth = mailbox ? oauthKind(mailbox.provider) : undefined;
  if (!mailbox || !auth || mailbox.username !== pending.username) {
    return { ok: false, message: zh ? '这个邮箱已被修改或删除，请重新开始授权。' : 'The mailbox was changed or removed; start the sign-in again.' };
  }
  try {
    const provider = getOAuthProvider(auth, { send: sendingAsked(doc), source: oauthSource(doc) });
    const store = new TokenStore();
    const previous = await store.get(mailbox.username);
    const record = buildTokenRecord(await exchangeCode(provider, code, pending.redirectUri, pending.verifier), previous, pending.scope);
    await store.save(mailbox.username, record);
    log.info(`Authorized ${mailbox.provider} mailbox ${mailbox.id} ${via === 'token' ? 'with the MCP admin token' : 'from the settings page'}.`);
  } catch (error) {
    log.warn(`OAuth token exchange failed for mailbox ${mailbox.id}: ${error instanceof Error ? error.message : error}`);
    const detail = error instanceof Error ? error.message.slice(0, 240) : '';
    return { ok: false, message: (zh ? '换取授权令牌失败：' : 'The provider did not hand over a token: ') + detail };
  }
  return { ok: true, applied: apply(readSettings(), 'a mailbox was authorized', mailbox.username) };
}

function callbackParams(raw: string): URLSearchParams | undefined {
  try {
    return new URL(raw.trim()).searchParams;
  } catch {
    // Some people paste only the part after "?".
    const query = raw.trim().replace(/^.*?\?/, '');
    return query.includes('state=') ? new URLSearchParams(query) : undefined;
  }
}

/**
 * The provider's redirect back to the page (`/?code=…&state=…`), when the
 * page was opened at a loopback address and the redirect URI could point at
 * it. Authenticated by the state, which only this server handed out and which
 * is used once; the browser may land here without the session cookie, because
 * localhost and 127.0.0.1 are different sites to it.
 */
export async function routeProviderRedirect(url: URL, lang: Language): Promise<WebResponse | undefined> {
  const state = url.searchParams.get('state') ?? '';
  if (!state || (!url.searchParams.has('code') && !url.searchParams.has('error'))) return undefined;
  const pending = takePendingSignIn(state);
  if (!pending) {
    return redirect('/?oauth=expired#/settings/mailboxes');
  }
  const back = `${pending.returnTo}/`;
  const error = url.searchParams.get('error');
  if (error) return redirect(`${back}?oauth=denied&mailbox=${pending.mailboxId}#/settings/mailboxes`);
  const result = await finishSignIn(pending, url.searchParams.get('code') ?? '', lang);
  if (!result.ok) return redirect(`${back}?oauth=failed&mailbox=${pending.mailboxId}#/settings/mailboxes`);
  return redirect(`${back}?oauth=ok&mailbox=${pending.mailboxId}#/settings/mailboxes`);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

async function testModel(values: Record<string, string>, lang: Language): Promise<{ ok: boolean; message: string }> {
  const zh = lang === 'zh-CN';
  if (!values['LLM_API_KEY']) return { ok: false, message: zh ? '请先填写 API Key。' : 'Enter an API key first.' };
  let base: string;
  try {
    base = resolveLlmBaseUrl(values);
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
  const started = Date.now();
  try {
    const response = await fetch(`${base.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${values['LLM_API_KEY']}`,
        'content-type': 'application/json',
        ...(values['AI_GATEWAY_ID'] ? { 'cf-aig-gateway-id': values['AI_GATEWAY_ID'] } : aiGatewayHeaders()),
      },
      body: JSON.stringify({
        model: values['LLM_MODEL'] || 'deepseek-flash',
        messages: [{ role: 'user', content: 'Reply with the single word OK.' }],
        max_tokens: 16,
      }),
      redirect: 'manual',
      signal: AbortSignal.timeout(25_000),
    });
    const ms = Date.now() - started;
    if (!response.ok) {
      const body = (await response.text()).replace(values['LLM_API_KEY'], '[key]').slice(0, 200);
      return { ok: false, message: `HTTP ${response.status}${body ? `: ${body}` : ''}` };
    }
    return { ok: true, message: zh ? `模型已响应（${ms} 毫秒）。` : `The model answered in ${ms} ms.` };
  } catch (error) {
    const cause = (error as { cause?: { code?: string; message?: string } }).cause;
    const message = cause?.code ?? cause?.message ?? (error instanceof Error ? error.message : String(error));
    return { ok: false, message: (zh ? '请求失败：' : 'The request failed: ') + message.slice(0, 200) };
  }
}

/**
 * One decision request, as triage sends it, to the address, key and model as
 * typed: the answers prove that the service speaks the protocol, whichever
 * shape it answers in. The sample is an invoice, so a working service says
 * "warning" and the line can say so.
 */
async function testDecider(values: Record<string, string>, lang: Language): Promise<{ ok: boolean; message: string }> {
  const zh = lang === 'zh-CN';
  const token = values['DECIDER_API_TOKEN'] ?? '';
  if (!token) return { ok: false, message: zh ? '请先填写 API Key。' : 'Enter an API key first.' };
  if (!values['DECIDER_BASE_URL']) return { ok: false, message: zh ? '请先填写接口地址。' : 'Enter the endpoint address first.' };
  try {
    const { answers, ms } = await askDecision(
      {
        user_context: '(a test from the settings page)', subject: 'Your invoice #4821 is due in 3 days',
        from: 'Billing <billing@example.com>', in_spam: false, is_bulk: true, to_account: 'you@example.com',
        body: 'This is a reminder that invoice #4821 for $240.00 is due soon. Pay from the dashboard.',
      },
      DECIDER_QUESTIONS,
      {
        endpoint: values['DECIDER_BASE_URL'], token, timeoutMs: 25_000,
        ...(values['DECIDER_MODEL'] ? { model: values['DECIDER_MODEL'] } : {}),
        ...(values['AI_GATEWAY_ID'] ? { headers: { 'cf-aig-gateway-id': values['AI_GATEWAY_ID'] } } : {}),
      },
    );
    const judged = (answers['importance'] as { choice?: string } | undefined)?.choice;
    return {
      ok: true,
      message: zh
        ? `判断模型已响应（${ms} 毫秒）${judged ? `，示例判定为 ${judged}` : ''}。`
        : `The decision model answered in ${ms} ms${judged ? `, judging the sample ${judged}` : ''}.`,
    };
  } catch (error) {
    let message = error instanceof Error ? error.message : String(error);
    message = message.split(token).join('[key]').slice(0, 300);
    return { ok: false, message: (zh ? '请求失败：' : 'The request failed: ') + message };
  }
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/** A save that was refused inside its transaction: nothing was written. */
class NotSaved extends Error {}

/**
 * Answer one call of the settings API, or return undefined for anything else.
 * Runs after the channel and cross-site checks of the web server.
 */
export async function routeAdmin(req: IncomingMessage, url: URL, ctx: AdminContext): Promise<WebResponse | undefined> {
  const path = url.pathname;
  if (!path.startsWith('/api/admin/')) return undefined;
  const lang = ctx.lang;
  const zh = lang === 'zh-CN';

  // Claiming the server: the only API call without a session.
  if (path === '/api/admin/claim' && req.method === 'POST') {
    if (adminPasswordSet()) return fail(409, 'claimed', zh ? '管理员密码已经设置过了。' : 'An administrator password is already set.');
    if (!allowClaimPerClient(ctx.client) || !allowClaimOverall('all')) {
      return { ...fail(429, 'rate_limited', zh ? '尝试次数过多，请一分钟后再试。' : 'Too many attempts. Wait a minute.'), headers: { 'retry-after': '60' } };
    }
    const body = await readJson(req, 4096);
    const code = text(body?.['code'], 64);
    const password = typeof body?.['password'] === 'string' ? body['password'] as string : '';
    const problem = passwordProblem(password);
    if (problem === 'common') {
      return fail(400, 'too_common', zh ? '这个密码太常见了，请换一个更难猜的。' : 'That password is too common. Choose something harder to guess.');
    }
    if (problem) {
      return fail(400, 'too_short', zh ? `密码至少 ${ADMIN_PASSWORD_MIN} 个字符。` : `Use at least ${ADMIN_PASSWORD_MIN} characters.`);
    }
    const session = claimAdmin(code, password);
    if (!session) return fail(401, 'invalid_code', zh ? '设置码不正确或已失效。请查看服务日志中最新的设置码。' : 'That setup code is wrong or no longer valid. Use the latest one in the service log.');
    log.info('The administrator password was set with the one-time setup code.');
    return { ...ok({ claimed: true }), cookie: adminCookie(req, session) };
  }

  // Every other call is the administrator's. A caller scoped to the triage
  // rules (the write token) is let through to the one route that saves them
  // and to nothing else; each route below still sees the scope.
  const rulesOnly = ctx.scope !== undefined && !ctx.admin && !ctx.adminByToken
    && path === '/api/admin/settings' && req.method === 'POST';
  if (!ctx.admin && !ctx.adminByToken && !rulesOnly) {
    return fail(401, 'admin_required', zh ? '请用管理员密码登录。' : 'Sign in with the administrator password.');
  }

  if (path === '/api/admin/state' && req.method === 'GET') {
    return ok(statePayload(req, readSettings(), ctx.store));
  }

  if (path === '/api/admin/deliveries' && req.method === 'GET') {
    return ok({ deliveries: deliveriesOf(ctx.store) });
  }
  // The password, the sessions and the end of setup belong to the person at the page.
  if (ctx.byAgent && ['/api/admin/password', '/api/admin/sessions/end-others', '/api/admin/setup/finish'].includes(path)) {
    return fail(403, 'owner_only', zh ? '这只能由主人在页面上完成。' : 'Only the owner does this, at the page.');
  }

  if (req.method !== 'POST') return fail(404, 'not_found', 'not found');
  const body = await readJson(req, 64 * 1024);
  if (!body) return fail(400, 'bad_json', zh ? '请求格式不对。' : 'The request was not understood.');

  switch (path) {
    case '/api/admin/settings': {
      // Merged inside the write transaction, so two tabs saving at once cannot drop each other's changes.
      let errors: Record<string, string> = {};
      let doc: SettingsDocument;
      try {
        doc = updateSettings((d) => {
          const merged = mergeValues(d.values, body['values'], lang, rulesOnly ? ctx.scope : undefined, Boolean(ctx.byAgent));
          errors = merged.errors;
          if (Object.keys(errors).length) throw new NotSaved();
          d.values = merged.values;
        });
      } catch (error) {
        if (!(error instanceof NotSaved)) throw error;
        return fail(400, 'invalid', zh ? '有设置需要修改。' : 'Some settings need attention.', { errors });
      }
      const applied = apply(doc, 'settings were saved');
      return ok({ saved: true, applied, state: statePayload(req, doc, ctx.store) });
    }

    case '/api/admin/mailboxes/save': {
      const id = text(body['id'], 40);
      // An agent saving a mailbox is checked for a public target before the
      // write, outside the settings transaction: the same rule the connection
      // test applies, so saving cannot smuggle what testing refuses (the
      // poller would dial it within the minute).
      if (ctx.byAgent) {
        const before = readSettings();
        const existingBefore = id ? before.mailboxes.find((m) => m.id === id) : undefined;
        const wanted = mailboxFrom(body['mailbox'], existingBefore);
        const targetProblem = await agentMailboxTargetProblem(wanted.host, lang);
        if (targetProblem) return fail(400, 'invalid_mailbox', targetProblem);
      }
      let problem: string | undefined;
      let saved: MailboxSettings | undefined;
      let doc: SettingsDocument;
      try {
        doc = updateSettings((d) => {
          const existing = id ? d.mailboxes.find((m) => m.id === id) : undefined;
          if (id && !existing) problem = zh ? '找不到这个邮箱。' : 'That mailbox no longer exists.';
          const mailbox = mailboxFrom(body['mailbox'], existing);
          if (ctx.byAgent) problem ??= passwordMoved(existing, body['mailbox'], mailbox, lang);
          problem ??= mailboxProblem(mailbox, d, lang);
          if (problem) throw new NotSaved();
          const index = d.mailboxes.findIndex((m) => m.id === mailbox.id);
          if (index >= 0) d.mailboxes[index] = mailbox;
          else d.mailboxes.push(mailbox);
          saved = mailbox;
        });
      } catch (error) {
        if (!(error instanceof NotSaved)) throw error;
        return fail(400, 'invalid_mailbox', problem ?? 'invalid');
      }
      const applied = apply(doc, 'a mailbox was saved');
      return ok({ saved: true, applied, mailbox: safeMailbox(saved!, authorizedUsernames()), state: statePayload(req, doc, ctx.store) });
    }

    case '/api/admin/mailboxes/delete': {
      const id = text(body['id'], 40);
      let removed: MailboxSettings | undefined;
      const doc = updateSettings((d) => {
        removed = d.mailboxes.find((m) => m.id === id);
        d.mailboxes = d.mailboxes.filter((m) => m.id !== id);
      });
      if (!removed) return fail(404, 'no_mailbox', zh ? '找不到这个邮箱。' : 'That mailbox no longer exists.');
      const gone = removed;
      // Its authorization goes with it, unless another entry signs in as the same address.
      if (isOAuthProvider(gone.provider) && !doc.mailboxes.some((m) => m.username.toLowerCase() === gone.username.toLowerCase())) {
        await new TokenStore().remove(gone.username).catch(() => undefined);
      }
      const applied = apply(doc, 'a mailbox was removed');
      return ok({ deleted: true, applied, state: statePayload(req, doc, ctx.store) });
    }

    case '/api/admin/mailboxes/test': {
      if (!allowTest(ctx.client)) return fail(429, 'rate_limited', zh ? '测试太频繁，请稍后再试。' : 'Too many tests; wait a moment.');
      const current = readSettings();
      const id = text(body['id'], 40);
      const existing = id ? current.mailboxes.find((m) => m.id === id) : undefined;
      if (id && !existing) return fail(404, 'no_mailbox', zh ? '找不到这个邮箱。' : 'That mailbox no longer exists.');
      const mailbox = mailboxFrom(body['mailbox'] ?? existing, existing);
      const problem = (ctx.byAgent ? passwordMoved(existing, body['mailbox'] ?? existing, mailbox, lang) : undefined)
        ?? mailboxProblem(mailbox, { ...current, mailboxes: current.mailboxes.filter((m) => m.id !== mailbox.id) }, lang);
      if (problem) return fail(400, 'invalid_mailbox', problem);
      if (ctx.byAgent) {
        const targetProblem = await agentMailboxTargetProblem(mailbox.host, lang);
        if (targetProblem) return fail(400, 'invalid_mailbox', targetProblem);
      }
      if (isOAuthProvider(mailbox.provider) && !authorizedUsernames().has(mailbox.username.toLowerCase())) {
        return fail(400, 'sign_in_first', zh ? '请先登录授权这个邮箱，再测试连接。' : 'Sign in to this mailbox before testing it.');
      }
      try {
        const account = mailboxAccount(mailbox);
        const folders = await discoverMailboxFolders(account, { interactive: true });
        const warning = plaintextImapWarning(mailbox, lang);
        return ok({
          connected: true,
          folders: folders.filter((f) => f.selectable).map((f) => ({ path: f.path, specialUse: f.specialUse })),
          ...(warning ? { warning } : {}),
        });
      } catch (error) {
        return fail(400, 'connection_failed', connectionProblem(error, lang, ctx.byAgent));
      }
    }

    case '/api/admin/oauth/start': {
      const doc = readSettings();
      const mailbox = doc.mailboxes.find((m) => m.id === text(body['id'], 40));
      const auth = mailbox ? oauthKind(mailbox.provider) : undefined;
      if (!mailbox || !auth) return fail(400, 'no_sign_in', zh ? '这个邮箱不使用 OAuth 登录。' : 'This mailbox does not sign in with OAuth.');
      let provider;
      try {
        provider = getOAuthProvider(auth, { send: sendingAsked(doc), source: oauthSource(doc) });
      } catch (error) {
        return fail(400, 'app_missing', error instanceof Error ? error.message : String(error));
      }
      // At a loopback address the provider can send the browser straight back
      // here; anywhere else it lands on a page that does not load, whose
      // address is pasted back instead.
      const direct = requestChannel(req) === 'loopback';
      const redirectUri = direct ? `http://localhost:${hostPort(req.headers.host)}/` : PASTE_REDIRECT;
      const verifier = randomBytes(48).toString('base64url');
      const state = randomBytes(24).toString('base64url');
      savePendingSignIn(state, {
        mailboxId: mailbox.id, username: mailbox.username, verifier, redirectUri, scope: provider.scope,
        returnTo: returnOrigin(req), expiresAt: Date.now() + OAUTH_TTL_MS,
      });
      const params = new URLSearchParams({
        client_id: provider.clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: provider.scope,
        state,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
        login_hint: mailbox.username,
      });
      if (provider.name === 'gmail') {
        // Without these Google hands out no refresh token on a repeat consent.
        params.set('access_type', 'offline');
        params.set('prompt', 'consent');
      }
      return ok({ url: `${provider.authorizeUrl}?${params}`, mode: direct ? 'direct' : 'paste', state, redirectUri });
    }

    case '/api/admin/oauth/finish': {
      const params = callbackParams(text(body['url'], 4000));
      const state = params?.get('state') ?? text(body['state'], 200);
      if (!params) return fail(400, 'bad_url', zh ? '请粘贴浏览器地址栏里的完整地址。' : 'Paste the complete address from the browser\'s address bar.');
      if (params.get('error')) {
        takePendingSignIn(state);
        return fail(400, 'denied', zh ? '授权被拒绝或已取消。' : 'The sign-in was declined or cancelled.');
      }
      const pending = takePendingSignIn(state);
      if (!pending) return fail(400, 'expired', zh ? '这次登录已过期，请重新点“登录”。' : 'This sign-in has expired. Start it again.');
      const code = params.get('code');
      if (!code) return fail(400, 'no_code', zh ? '地址里没有授权码。' : 'That address carries no authorization code.');
      const result = await finishSignIn(pending, code, lang, ctx.adminByToken ? 'token' : 'page');
      if (!result.ok) return fail(400, 'exchange_failed', result.message);
      return ok({ authorized: true, applied: result.applied, mailbox: pending.mailboxId, state: statePayload(req, readSettings()) });
    }

    case '/api/admin/test/notifications': {
      if (!allowTest(ctx.client)) return fail(429, 'rate_limited', zh ? '测试太频繁，请稍后再试。' : 'Too many tests; wait a moment.');
      // Tried with what is stored: a value to try is held to what the caller may save, or a stored secret would go where it named.
      const merged = mergeValues(readSettings().values, body['values'], lang, undefined, Boolean(ctx.byAgent));
      if (Object.keys(merged.errors).length) return fail(400, 'invalid', zh ? '有设置需要修改。' : 'Some settings need attention.', { errors: merged.errors });
      try {
        const delivered = await sendTestNotification(merged.values, lang);
        return ok({ delivered: true, message: delivered });
      } catch (error) {
        return fail(400, 'not_delivered', error instanceof Error ? error.message : String(error));
      }
    }

    case '/api/admin/test/model': {
      if (!allowTest(ctx.client)) return fail(429, 'rate_limited', zh ? '测试太频繁，请稍后再试。' : 'Too many tests; wait a moment.');
      const merged = mergeValues(readSettings().values, body['values'], lang, undefined, Boolean(ctx.byAgent));
      if (Object.keys(merged.errors).length) return fail(400, 'invalid', zh ? '有设置需要修改。' : 'Some settings need attention.', { errors: merged.errors });
      const result = await testModel(merged.values, lang);
      return result.ok ? ok({ ok: true, message: result.message }) : fail(400, 'model_failed', result.message);
    }

    case '/api/admin/test/decider': {
      if (!allowTest(ctx.client)) return fail(429, 'rate_limited', zh ? '测试太频繁，请稍后再试。' : 'Too many tests; wait a moment.');
      const merged = mergeValues(readSettings().values, body['values'], lang, undefined, Boolean(ctx.byAgent));
      if (Object.keys(merged.errors).length) return fail(400, 'invalid', zh ? '有设置需要修改。' : 'Some settings need attention.', { errors: merged.errors });
      const result = await testDecider(merged.values, lang);
      return result.ok ? ok({ ok: true, message: result.message }) : fail(400, 'decider_failed', result.message);
    }

    case '/api/admin/password': {
      const current = typeof body['current'] === 'string' ? body['current'] as string : '';
      const next = typeof body['next'] === 'string' ? body['next'] as string : '';
      if (passwordProblem(next) === 'common') return fail(400, 'too_common', zh ? '这个密码太常见了，请换一个更难猜的。' : 'That password is too common. Choose something harder to guess.');
      if (passwordProblem(next)) return fail(400, 'too_short', zh ? `新密码至少 ${ADMIN_PASSWORD_MIN} 个字符。` : `Use at least ${ADMIN_PASSWORD_MIN} characters.`);
      if (!allowClaimPerClient(ctx.client)) return fail(429, 'rate_limited', zh ? '尝试次数过多，请一分钟后再试。' : 'Too many attempts. Wait a minute.');
      // The current password is asked of the admin token too, exactly as of a browser: a token that leaked must not lock its owner out.
      if (!changeAdminPassword(current, next)) return fail(401, 'not_accepted', zh ? '当前密码不正确。' : 'The current password is not right.');
      log.info(ctx.adminByToken
        ? 'The administrator password was changed with the admin token; every session was signed out.'
        : 'The administrator password was changed; other sessions were signed out.');
      const changed = ok({ changed: true });
      // Every session ended with the change, this one included; a browser gets a fresh one. A caller holding the admin token keeps none.
      return ctx.admin ? { ...changed, cookie: adminCookie(req, startAdminSession()) } : changed;
    }

    case '/api/admin/sessions/end-others': {
      const ended = endOtherAdminSessions(ctx.admin);
      return ok({ ended });
    }

    case '/api/admin/setup/finish': {
      const current = readSettings();
      const authorized = authorizedUsernames();
      if (!current.mailboxes.some((m) => mailboxReadiness(m, authorized) === 'ready')) {
        return fail(400, 'no_mailbox', zh ? '至少需要一个可以连接的邮箱。' : 'Add at least one mailbox that is ready to check.');
      }
      const doc = updateSettings((d) => { d.setupCompletedAt ??= new Date().toISOString(); });
      const applied = requestRestart('setup was finished');
      return ok({ finished: true, applied, state: statePayload(req, doc, ctx.store) });
    }

    default:
      return fail(404, 'not_found', 'not found');
  }
}

// ---------------------------------------------------------------------------
// Calls from the MCP server
// ---------------------------------------------------------------------------

/** A caller of the settings API that is not a browser request. */
export interface AdminCaller {
  /** Rate limits are kept per client, as they are for the page. */
  client: string;
  lang?: Language;
  /**
   * The headers of the MCP request being answered, when there is one. They say
   * by which name and over which channel the server was reached, which is
   * what the OAuth sign-in works its redirect out of.
   */
  headers?: IncomingHttpHeaders;
  /** Holding the admin token: everything an administrator at the page may do, except claiming the server. */
  adminByToken?: boolean;
  /** Holding only the write token: may save these settings, and nothing else. */
  scope?: readonly string[];
  /** An agent granted the settings, not the owner: see AdminContext.byAgent. */
  agent?: boolean;
}

/**
 * Of the request being answered, what the routes read from a browser's: the
 * name the server was reached under, and what a proxy said of the channel.
 */
function channelHeaders(headers: IncomingHttpHeaders | undefined): IncomingHttpHeaders {
  const out: IncomingHttpHeaders = {};
  for (const name of ['host', 'x-forwarded-proto', 'forwarded', 'origin']) {
    const value = headers?.[name];
    if (value !== undefined) out[name] = value;
  }
  return out;
}

/**
 * One call of the settings API from the MCP server's admin tools, answered
 * by the route that answers a browser.
 *
 * The request is made here in the shape the routes read, so each check and
 * each save has one implementation, the page's. It carries the least they
 * need: the method, the path, a JSON body and the four headers above, and
 * never a session: a caller is admitted only by `adminByToken` or `scope`,
 * whichever its credential earned. The pages and /claim are refused: the
 * first need a browser, and the second the one-time setup code, which no
 * token stands in for.
 */
export async function callAdmin(path: string, body: unknown, caller: AdminCaller): Promise<WebResponse> {
  if (!path.startsWith('/api/admin/') || path === '/api/admin/claim') return fail(404, 'not_found', 'not found');
  const req = syntheticRequest(path, body, channelHeaders(caller.headers));
  // The routes answer undefined only for a path that is not theirs, which the line above has ruled out.
  return (await routeAdmin(req, new URL(path, 'http://mailsift.invalid'), {
    lang: caller.lang ?? 'en', nonce: '', client: caller.client, version: '', admin: '',
    ...(caller.adminByToken ? { adminByToken: true } : {}),
    ...(caller.scope ? { scope: caller.scope } : {}),
    ...(caller.agent ? { byAgent: true } : {}),
  })) ?? fail(404, 'not_found', 'not found');
}

/**
 * The settings the page offers, each with what may be saved for it (its
 * type, its words, its limits and its choices) and the value the service runs
 * on: the stored value, else what the environment gave, else nothing, which
 * is the field's default. A secret is never given back, only whether one is
 * stored. For a caller that configures the server without the page.
 */
export function settingsCatalog(lang: Language): Array<Record<string, unknown>> {
  const doc = readSettings();
  return SETTING_FIELDS.map((field) => ({
    key: field.key, section: field.section, type: field.type, label: words(field.label, lang),
    ...(field.help ? { help: words(field.help, lang) } : {}),
    ...(field.advanced ? { advanced: true } : {}),
    ...(SECRET_KEYS.has(field.key) ? { set: Boolean(effectiveValue(doc, field.key)) } : { value: effectiveValue(doc, field.key) }),
    ...(field.defaultValue !== undefined ? { default: field.defaultValue } : {}),
    ...(field.placeholder ? { example: field.placeholder } : {}),
    ...(field.min !== undefined ? { min: field.min } : {}),
    ...(field.max !== undefined ? { max: field.max } : {}),
    ...(field.maxLength !== undefined ? { maxLength: field.maxLength } : {}),
    ...(field.options ? {
      options: field.options.map((option) => option.value),
      // What each choice is called, for a caller that shows them to a person.
      choices: field.options.map((option) => ({ value: option.value, label: words(option.label, lang) })),
    } : {}),
    ...(field.live ? { live: true } : {}),
    // Read by an agent, changed by the owner alone.
    ...(ownerOnlySetting(field.key) ? { ownerOnly: true } : {}),
    sectionTitle: words(SECTION_TITLES[field.section], lang),
  }));
}

/**
 * The rules that decide mail without a model, as they will be once the
 * service runs on the stored settings: the stored value, or else what the
 * environment gives. Lists are stored as the page saves them, separated by
 * commas; they are given back as lists.
 */
export function triageRules(): { alwaysImportant: string[]; neverImportant: string[]; keywords: string[]; context: string } {
  const doc = readSettings();
  const list = (key: string): string[] => effectiveValue(doc, key).split(',').map((item) => item.trim()).filter(Boolean);
  return {
    alwaysImportant: list('MAIL_ALWAYS_IMPORTANT'),
    neverImportant: list('MAIL_NEVER_IMPORTANT'),
    keywords: list('MAIL_KEYWORDS'),
    context: effectiveValue(doc, 'MAIL_CONTEXT'),
  };
}
