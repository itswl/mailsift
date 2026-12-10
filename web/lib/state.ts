/**
 * What the whole page shares: who is signed in, where things stand, which
 * place is open, how the page looks, and what it is saying in a toast.
 */
import { signal } from '@preact/signals';
import { ApiError, call, readSession, whenSignedOut, type Session } from './api.ts';
import { t, type Lang } from './i18n.ts';
import type { Key } from './strings.ts';
import { isApple, isStandalone, readStore, writeStore } from './util.ts';

// ---- Who, and whether the server answers ----

export type Boot = 'loading' | 'offline' | 'claim' | 'signin' | 'ready';
export const boot = signal<Boot>('loading');
export const session = signal<Session | null>(null);
/** Set when the server serves a newer build of this page than the one running. */
export const newerBuild = signal(false);

export const BUILD = document.getElementById('app')?.dataset['build'] ?? '';

export async function start(): Promise<void> {
  try {
    const now = await readSession();
    session.value = now;
    if (BUILD && now.build && now.build !== BUILD) newerBuild.value = true;
    const next: Boot = !now.claimed ? 'claim' : !now.signedIn ? 'signin' : 'ready';
    // What a previous session kept on this device is not this session's to show: it goes before the
    // sign-in (or claim) screen, so a cold start on an ended session never paints the old queue.
    if (next !== 'ready') clearPrivateCache();
    boot.value = next;
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      // The server says this browser is nobody: the kept queue and drafts go, whatever the boot state.
      clearPrivateCache();
      session.value = null;
      boot.value = 'signin';
      return;
    }
    if (error instanceof ApiError && error.code === 'OFFLINE') {
      // A page kept by the worker opens with no network: say so over what was last seen.
      boot.value = readStore<Overview | null>('ms-overview', null) ? 'ready' : 'offline';
    } else {
      // Any other failure is not licence to show the kept copy as if it were current.
      boot.value = 'offline';
    }
    offline.value = true;
  }
}

whenSignedOut(() => {
  // A 401 at any moment — cold start included, not only once ready — ends what this device may show.
  clearPrivateCache();
  session.value = null;
  if (boot.value !== 'claim') boot.value = 'signin';
});

// ---- Where things stand ----

export interface MailRow {
  dedupKey: string; messageId: string | null; threadKey: string | null; account: string; accountLabel: string | null;
  subject: string | null; sender: string | null; senderName: string | null; folder: string | null; inSpam: boolean;
  importance: string | null; category: string | null; summary: string | null; reason: string | null; deadline: string | null;
  decidedBy: string | null; pushed: boolean; withheld: boolean; mailDate: string | null; createdAt: string;
  handledAt: string | null; snoozedUntil: string | null; notifyAt: string | null; takenBy: string | null; takenUntil: string | null;
  handedAt: string | null; handedBy: string | null; handedReason: string | null; handledBy: string | null; handledNote: string | null;
  verificationCode?: string; codeExpiresAt?: string; senderMismatch?: string;
  attachmentManifest?: { items: Array<{ partId: string; filename?: string; contentType: string; inline: boolean; sizeBytes?: number }> } | null;
  provider?: string; link?: { url: string; label: string; exact: boolean };
  queued?: boolean;
}

export interface Proposal {
  id: number; agent: string; op: string; title: string; reason: string; createdAt: string; expiresAt: string;
  status?: string; messageId?: string; account?: string; args?: Record<string, unknown>;
  mail?: { subject: string | null; sender: string | null; senderName: string | null; importance: string | null; summary?: string | null };
  /** What an id in the arguments names: the device to stop telling, the mailbox to change. */
  device?: string; mailbox?: string;
  /** For an action on several messages: how many, and the first ten as stored. */
  targets?: { count: number; mail: Array<{ messageId: string; subject?: string | null; sender?: string | null; senderName?: string | null }> };
  note?: string; error?: { code?: string; message?: string }; decidedAt?: string; decidedBy?: string;
}

export type MailboxFix = 'google' | 'outlook' | 'authorize' | 'password' | 'folders' | 'setup' | 'connection';

export interface Overview {
  now: string; version: string; mode: string; setupFinished: boolean;
  needsYou: number; handed: number; held: number; taken: number; proposals: number; snoozed: number; doneRecently: number;
  queue: MailRow[]; waiting: Proposal[]; codes: MailRow[];
  summary: { total?: number; pushed?: number; critical?: number; warning?: number; spam?: number; spamRescued?: number; byCategory?: Record<string, number> };
  accounts: Array<{ address: string; name: string; provider: string; canSend: boolean; sendReason?: string; signature?: string }>;
  /** Each mailbox as the poller last found it (src/services/health.ts mailboxStatuses): `fix` names what to do, only while failing. */
  mailboxes: Array<{
    name: string; address: string; consecutiveFailures: number; failing: boolean;
    lastSuccessAt: string | null; lastFailureAt: string | null; fix?: MailboxFix;
  }>;
  lastPollAt: string | null; pollIntervalSeconds: number; outboxPending: number;
  digest: { enabled: boolean; nextAt: string | null; pending: number };
  firstLook: { holdSeconds: number; held: boolean };
  agents?: Array<{ name: string; active: boolean; role: string; lastSeenAt: string | null; listening: boolean }>;
  anyAgent?: boolean;
  limits: { attachmentBytes: number; attachmentFiles: number; signatureChars: number };
  can: { assistant: boolean; push: boolean; refresh: boolean; send: boolean };
  restart: { pending: boolean; manual: boolean };
}

export const overview = signal<Overview | null>(readStore<Overview | null>('ms-overview', null));
/** When what `overview` holds was read from the server; 0 for a copy kept from an earlier visit. */
export const overviewAt = signal(0);
export const offline = signal(false);
/** Why the last overview refresh failed (other than being offline or signed out), or null: shown so stale counts never pass as fresh. */
export const overviewError = signal<string | null>(null);

/**
 * What this device kept of the mail goes with the session: the last overview (the queue's subjects and
 * summaries), every kept draft, and whose pictures load. How the page looks and its language stay.
 */
export function clearPrivateCache(): void {
  try {
    for (const key of Object.keys(localStorage)) {
      if (key === 'ms-overview' || key === 'ms-images-from' || key === 'imagesFrom' || key.startsWith('ms-draft:')) localStorage.removeItem(key);
    }
  } catch { /* nothing kept */ }
  overview.value = null;
  overviewAt.value = 0;
  setBadge(0);
}

/** Counts up whenever the server says something changed: a page that lists things reads again. */
export const pulse = signal(0);

let loading: Promise<void> | undefined;

/** Read where things stand. Calls made while one is under way share it. */
export function refreshOverview(): Promise<void> {
  loading ??= (async () => {
    try {
      const next = await call<Overview>('overview', {});
      overview.value = next;
      overviewAt.value = Date.now();
      offline.value = false;
      overviewError.value = null;
      // Kept for the next opening, which paints it before the network answers. Counts and the queue's
      // one-line summaries; never a code, and never the text of a message.
      writeStore('ms-overview', { ...next, codes: [], waiting: [] });
      setBadge(next.needsYou + next.proposals);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'OFFLINE') offline.value = true;
      else if (error instanceof ApiError && error.status === 401) clearPrivateCache();
      else {
        overviewError.value = error instanceof Error ? error.message : String(error);
        throw error;
      }
    } finally {
      loading = undefined;
    }
  })();
  return loading;
}

function setBadge(n: number): void {
  const nav = navigator as Navigator & { setAppBadge?: (n: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
  try {
    if (n > 0) void nav.setAppBadge?.(n).catch(() => undefined);
    else void nav.clearAppBadge?.().catch(() => undefined);
  } catch { /* no badge on this device */ }
}

// ---- The live line ----

let stream: EventSource | undefined;
let fallback: number | undefined;
let lastPulse = 0;

function beat(): void {
  // A burst of changes (a poll filing twenty messages) is one reading, a moment later.
  const now = Date.now();
  if (now - lastPulse < 400) return;
  lastPulse = now;
  window.setTimeout(() => {
    pulse.value += 1;
    void refreshOverview().catch(() => undefined);
  }, 250);
}

export function openLive(): void {
  closeLive();
  if (document.hidden) return;
  try {
    stream = new EventSource('/v1/events');
  } catch {
    stream = undefined;
  }
  if (stream) {
    stream.addEventListener('mail', beat);
    stream.addEventListener('poll', beat);
    stream.addEventListener('full', () => { closeLive(); poll(); });
    stream.onerror = () => {
      // The browser reconnects by itself; meanwhile ask on a timer, so the page is never more than a minute behind.
      poll();
    };
    stream.onopen = () => { if (fallback) { clearInterval(fallback); fallback = undefined; } };
  } else poll();
}

function poll(): void {
  if (fallback) return;
  fallback = window.setInterval(() => { if (!document.hidden) beat(); }, 60_000);
}

export function closeLive(): void {
  stream?.close();
  stream = undefined;
  if (fallback) { clearInterval(fallback); fallback = undefined; }
}

// ---- Places ----

export type Place = 'inbox' | 'mail' | 'activity' | 'agents' | 'settings';
/** The places an address can name: `mail` only for the folders under it (`#/mail/folders`), the list itself being the inbox's. */
export const PLACES: Place[] = ['inbox', 'mail', 'activity', 'agents', 'settings'];

export interface Route {
  place: Place;
  /** What is open inside the place: an agent's name, a settings section, `folders`. */
  rest: string[];
  /** The message open over the place, by its key or live handle. */
  message?: string;
  query: URLSearchParams;
}

export function parseRoute(hash: string): Route {
  // A notification sent by an earlier version links to #m=<key>.
  const legacy = /^#m=(.+)$/.exec(hash);
  if (legacy) return { place: 'inbox', rest: [], message: safeDecode(legacy[1]!), query: new URLSearchParams() };
  const [path = '', search = ''] = hash.replace(/^#\/?/, '').split('?');
  const parts = path.split('/').filter(Boolean).map(safeDecode);
  let place: Place = 'inbox';
  if (parts[0] && (PLACES as string[]).includes(parts[0])) place = parts.shift() as Place;
  // Everything judged is the inbox's own stretch of page: an address that led to its list (#/mail, #/mail?hours=72,
  // #/mail/m/<key>) opens the inbox with what it asked for; the folders keep their address under the mail.
  if (place === 'mail' && parts[0] !== 'folders') place = 'inbox';
  const at = parts.indexOf('m');
  let message: string | undefined;
  if (at >= 0 && parts[at + 1]) {
    message = parts.slice(at + 1).join('/');
    parts.length = at;
  }
  return { place, rest: parts, ...(message ? { message } : {}), query: new URLSearchParams(search) };
}

function safeDecode(value: string): string {
  try { return decodeURIComponent(value); } catch { return value; }
}

export function hashOf(target: { place: Place; rest?: string[]; message?: string | undefined; query?: URLSearchParams | Record<string, string> }): string {
  const parts = [target.place === 'inbox' ? '' : target.place, ...(target.rest ?? []).map(encodeURIComponent)].filter(Boolean);
  if (target.message) parts.push('m', encodeURIComponent(target.message));
  const query = target.query instanceof URLSearchParams ? target.query : new URLSearchParams(target.query ?? {});
  const text = query.toString();
  return `#/${parts.join('/')}${text ? `?${text}` : ''}`;
}

export const route = signal<Route>(parseRoute(location.hash));
/** How the page came to the route it shows: by a link (it may move) or by the browser walking back (it is shown as it was left). */
export const arrival = signal<'link' | 'walk'>('link');

let ownMove = false;
window.addEventListener('hashchange', () => {
  arrival.value = ownMove ? 'link' : 'walk';
  ownMove = false;
  route.value = parseRoute(location.hash);
});

export function go(hash: string, replace = false): void {
  if (hash === location.hash || (hash === '#/' && location.hash === '')) return;
  ownMove = true;
  if (replace) {
    history.replaceState(history.state, '', hash);
    arrival.value = 'link';
    ownMove = false;
    route.value = parseRoute(hash);
  } else location.hash = hash;
}

/** Open a message over the place that is showing, or with undefined close the one that is open. */
export function openMessage(key: string | undefined, replace = false): void {
  const now = route.value;
  go(hashOf({ place: now.place, rest: now.rest, message: key, query: now.query }), replace);
}

/** Close the open message: back to the list it was opened from, where the browser has one to go back to. */
export function closeMessage(): void {
  if (!route.value.message) return;
  if (cameFromInside) history.back();
  else openMessage(undefined, true);
}

/** Whether there is a step inside the page to walk back to: false when the page was opened straight on a message. */
let cameFromInside = false;
window.addEventListener('hashchange', () => { cameFromInside = true; });

// ---- How it looks ----

export type Look = 'system' | 'light' | 'dark';
export const look = signal<Look>(((): Look => {
  try {
    const kept = localStorage.getItem('ms-look');
    return kept === 'light' || kept === 'dark' ? kept : 'system';
  } catch { return 'system'; }
})());

const LIGHT_BAR = '#f7f7f8';
const DARK_BAR = '#111214';

export function isDark(): boolean {
  return look.value === 'dark' || (look.value === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
}

function paintBar(): void {
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', isDark() ? DARK_BAR : LIGHT_BAR);
}

export function setLook(next: Look): void {
  const wasDark = isDark();
  look.value = next;
  try {
    if (next === 'system') localStorage.removeItem('ms-look');
    else localStorage.setItem('ms-look', next);
  } catch { /* not remembered */ }
  const root = document.documentElement;
  root.classList.remove('light', 'dark');
  if (next !== 'system') root.classList.add(next);
  paintBar();
  // An app on an iPhone's or an iPad's home screen colours its status bar from the page when the page
  // loads, and not again: a choice that changes the look starts the page again there, where it was.
  if (isApple() && isStandalone() && wasDark !== isDark()) location.reload();
}

matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', paintBar);

// ---- What it says in passing ----

export interface Toast { id: number; text: string; bad?: boolean; action?: { label: string; run: () => void } }
export const toasts = signal<Toast[]>([]);
let toastId = 0;

export function toast(text: string, options: { bad?: boolean; action?: { label: string; run: () => void }; ms?: number } = {}): number {
  const id = ++toastId;
  toasts.value = [...toasts.value.slice(-2), { id, text, ...(options.bad ? { bad: true } : {}), ...(options.action ? { action: options.action } : {}) }];
  window.setTimeout(() => dismissToast(id), options.ms ?? (options.action ? 7000 : 3200));
  return id;
}

export function dismissToast(id: number): void {
  toasts.value = toasts.value.filter((entry) => entry.id !== id);
}

/** Say that something did not work, in the page's words for the server's code. */
export function sayFailed(error: unknown): void {
  if ((error as Error)?.name === 'AbortError') return;
  if (error instanceof ApiError) {
    const known = (`error.${error.code}`) as Key;
    const words = t(known);
    // The server's own sentence says more than the code where the page has no better words.
    const specific = error.code === 'ACTION_REFUSED' || error.code === 'INVALID_ARGUMENT' || error.code === 'PROVIDER_ERROR' || words === known;
    toast(specific ? t('error.generic', { message: error.message }) : words, { bad: true, ms: 5000 });
    return;
  }
  toast(t('error.PROVIDER_ERROR'), { bad: true });
}

export type { Lang };
