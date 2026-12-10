/**
 * Getting a connection to a mailbox, for two kinds of caller.
 *
 * The poller can wait. It makes one attempt at a time, gives the server a
 * minute and a half, and tries four times with a pause in between, because a
 * poll that connects a little later has lost nothing.
 *
 * A person reading mail cannot. Opening a message used to make its own
 * connection for the text, another for the attachment list and another for a
 * download, each prepared to wait that same minute and a half. On a day when
 * a provider drops half of its handshakes, that is a reader watching a
 * spinner. So the reading view gets two things here:
 *
 * - `connectInteractive`: short attempts on a clock kept here, and another
 *   started beside the first if the first has not signed in within two
 *   seconds. Whichever arrives is used and the others are hung up on.
 * - `withSession`: one connection per mailbox that stays open for ten
 *   minutes after its last use. Everything the reader asks of that mailbox
 *   goes down it in turn, so the handshake is paid once, not per click.
 * - `warmSession`: that connection made when the page is opened, before
 *   anything is asked of it.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { ImapFlow } from 'imapflow';
import { getAccessToken } from './auth.js';
import { needsOAuth, sameConnection, type Account } from '../config.js';
import { getLogger } from '../logger.js';
import { pinHost } from '../host-pin.js';

const log = getLogger('imap');

const TRANSIENT_CONNECT_MARKERS = [
  'user is authenticated but not connected',
  'connection reset', 'connection refused', 'socket hang up',
  'timed out', 'timeout', 'econnreset', 'econnrefused', 'etimedout',
  'temporarily unavailable', 'try again',
  // A server that takes the connection and then drops it before saying anything.
  'unexpected close',
];

export function imapErrorText(error: unknown): string {
  if (!error || typeof error !== 'object') return String(error);
  const value = error as {
    message?: unknown;
    response?: unknown;
    responseText?: unknown;
    responseStatus?: unknown;
    code?: unknown;
  };
  return [value.message, value.responseText, value.response, value.responseStatus, value.code]
    .filter((part) => part !== undefined && part !== null && String(part))
    .map(String)
    .filter((part, index, all) => all.indexOf(part) === index)
    .join(' | ');
}

export function isTransientConnectError(error: unknown): boolean {
  const text = imapErrorText(error).toLowerCase();
  return TRANSIENT_CONNECT_MARKERS.some((marker) => text.includes(marker));
}

export function connectAttempts(account: Account): number {
  void account;
  return 4;
}

export function retryDelayMs(account: Account, attempt: number): number {
  void account;
  return 2_000 * 2 ** Math.max(0, attempt - 1);
}

type ImapAuth = { user: string; accessToken: string } | { user: string; pass: string };

async function authFor(account: Account): Promise<ImapAuth> {
  return needsOAuth(account)
    ? { user: account.username, accessToken: await getAccessToken(account.username, account.auth) }
    : { user: account.username, pass: account.password ?? '' };
}

async function newClient(account: Account, auth: ImapAuth, extra: Record<string, unknown> = {}): Promise<ImapFlow> {
  // The name is resolved once, here, and the connection is pinned to that
  // address (TLS still names the host): a second, different answer from DNS
  // between a caller's check and this connect cannot redirect the sign-in.
  const pinned = await pinHost(account.host);
  const client = new ImapFlow({
    host: pinned.host,
    ...(pinned.servername ? { servername: pinned.servername } : {}),
    port: account.port,
    secure: account.useSsl,
    auth,
    logger: false,
    // Observe only; do not modify mailbox state.
    emitLogs: false,
    ...extra,
  });
  // ImapFlow can emit a later socket error after connect() has rejected. Node
  // treats an EventEmitter "error" without a listener as process-fatal, which
  // used to turn one provider reset into a container restart loop.
  client.on('error', (error: unknown) => {
    log.warn(`[${account.name}] asynchronous IMAP error: ${imapErrorText(error)}`);
  });
  return client;
}

/**
 * The mailbox could not be reached: its provider did not answer, or did not
 * get as far as signing anyone in. It says nothing about the message asked
 * for or about the account, and the page words it that way rather than
 * showing the reader a socket error.
 */
export class MailboxUnreachableError extends Error {
  override name = 'MailboxUnreachableError';
}

/** No connection was made because the service is stopping: it says nothing about the mailbox. */
export class ShuttingDownError extends Error {
  override name = 'ShuttingDownError';
}

function hangUp(client: ImapFlow): void {
  try {
    client.close();
  } catch {
    // Already gone.
  }
}

// ---- Shutting down ----

/**
 * Connections that are still being made, and whether new ones may begin.
 *
 * A poll that is stuck making connections to a provider that is not
 * answering can run for six minutes: four attempts of ninety seconds. A
 * service told to stop in the middle of that used to be killed when its grace
 * ran out. Told to stop, it now hangs up on the attempts in flight and makes
 * no more, so the poll ends and the process leaves by itself.
 */
let stopped = false;
const connecting = new Set<ImapFlow>();

export function stopConnecting(): void {
  stopped = true;
  for (const client of connecting) hangUp(client);
  connecting.clear();
  closeSessions();
}

/** For a process that goes on after all, which in practice means a test. */
export function resumeConnecting(): void {
  stopped = false;
}

async function attempt(client: ImapFlow): Promise<void> {
  connecting.add(client);
  try {
    await client.connect();
  } finally {
    connecting.delete(client);
  }
}

// ---- The poller's connection ----

/**
 * Sign-ins to one mailbox are spaced out, for the callers that can wait.
 *
 * The service keeps a listener on each watched folder and polls beside them.
 * Started together, they used to sign in to the same mailbox at the same
 * instant: three at once after every restart, and again whenever a provider
 * dropped them all. Providers limit bursts of sign-ins, and answer one with
 * "Login failed" for a token that is perfectly good. Here no two attempts on
 * a mailbox begin within a moment of each other.
 *
 * Only the start is spaced. An attempt does not wait for the one before it
 * to finish: with a provider that leaves sign-ins hanging, that would put
 * every caller behind the slowest.
 */
let signInGapMs = 1_500;
const nextStart = new Map<string, number>();

/** For tests, which have no provider to be polite to. */
export function setSignInGap(ms: number): void {
  signInGapMs = ms;
  nextStart.clear();
}

async function inTurn<T>(key: string, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const now = Date.now();
  const at = Math.max(now, nextStart.get(key) ?? 0);
  nextStart.set(key, at + signInGapMs);
  if (at > now) await waitUnless(at - now, signal);
  if (signal?.aborted) throw new Error('given up on before it signed in');
  return work();
}

/** Wait, unless the signal says the wait is no longer wanted: then at once. */
function waitUnless(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return sleep(ms);
  return new Promise((resolve) => {
    const done = (): void => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * How long one of the poller's attempts may take, from the first packet to
 * being signed in. A healthy provider takes one to three seconds. The library
 * stops waiting for the connection and the greeting by itself, after a minute
 * and a half; a server that greets and then never answers the sign-in it
 * would wait on for minutes, with the whole poll behind it. Measured against
 * a provider in trouble, an attempt that had not signed in after half a
 * minute never did.
 */
const PATIENT_ATTEMPT_MS = 30_000;

export interface ConnectOptions {
  /** Tune the connection for a long-lived IDLE listener instead of a short poll. */
  idle?: boolean;
  /** Who is connecting, for the log: several callers share a mailbox, and their lines used to look alike. */
  purpose?: string;
  /** How long one attempt may take; for tests. */
  attemptMs?: number;
}

export async function connect(account: Account, options: ConnectOptions = {}): Promise<ImapFlow> {
  // Before a token is refreshed for it: a refresh that fails as the service stops would count against the mailbox.
  if (stopped) throw new ShuttingDownError('shutting down; no new mailbox connections');
  const auth = await authFor(account);
  const maxAttempts = connectAttempts(account);
  const who = options.purpose ? ` for ${options.purpose}` : '';
  const attemptMs = options.attemptMs ?? PATIENT_ATTEMPT_MS;
  // A refused sign-in is final for a password: asking again is how accounts
  // get locked. A token is another matter. A provider in trouble refuses
  // tokens it accepts a moment later, and one more try costs nothing.
  let refusedOnce = false;
  for (let tried = 1; tried <= maxAttempts; tried += 1) {
    if (stopped) throw new ShuttingDownError('shutting down; no new mailbox connections');
    let outOfTime = false;
    let client: ImapFlow | undefined;
    try {
      client = await inTurn(account.username, async () => {
        if (stopped) throw new ShuttingDownError('shutting down; no new mailbox connections');
        log.info(
          `Connecting ${account.name}${who} (${account.host}:${account.port}, auth=${account.auth}, attempt ${tried}/${maxAttempts})`,
        );
        const opened = await newClient(account, auth, options.idle
          ? {
              // Re-enter IDLE soon after a wake-up fetch so the listening gap stays
              // short; this connection issues few commands, so the extra round
              // trips do not matter. RFC 2177 lets servers drop an IDLE after 29
              // minutes, so restart it well before that.
              autoIdleDelay: 1_000,
              maxIdleTime: 20 * 60_000,
              missingIdleCommand: 'NOOP' as const,
            }
          : {});
        if (stopped) {
          hangUp(opened);
          throw new ShuttingDownError('shutting down; no new mailbox connections');
        }
        const deadline = setTimeout(() => { outOfTime = true; hangUp(opened); }, attemptMs);
        try {
          await attempt(opened);
          return opened;
        } catch (error) {
          // A failed handshake can leave a half-open TLS socket behind. Close it
          // before retrying or handing the connection failure back to the watcher.
          hangUp(opened);
          throw error;
        } finally {
          clearTimeout(deadline);
        }
      });
      return client;
    } catch (error) {
      const detail = outOfTime ? 'the mail server did not complete the sign-in in time | ETIMEDOUT' : imapErrorText(error);
      const transient = outOfTime || isTransientConnectError(error);
      const tokenRefused = !transient && needsOAuth(account) && !refusedOnce;
      // Hung up on by a stop: the mailbox did nothing wrong.
      if (stopped) throw new ShuttingDownError(detail, { cause: error });
      if (tried === maxAttempts || (!transient && !tokenRefused)) {
        throw new Error(detail, { cause: error });
      }
      if (tokenRefused) refusedOnce = true;

      const delayMs = retryDelayMs(account, tried);
      log.warn(
        `[${account.name}] ${tokenRefused ? 'sign-in refused' : 'transient IMAP connection failure'}${who} `
          + `(${tried}/${maxAttempts}); retrying in ${delayMs}ms: ${detail}`,
      );
      await sleep(delayMs);
    }
  }

  throw new Error(`Unable to connect to ${account.name}`);
}

// ---- The reader's connection ----

/**
 * One attempt is given this long, from the first packet to being signed in.
 * A healthy server takes well under a second. The clock is kept here, not
 * left to the library's own timeouts: those cover reaching the server and its
 * greeting, and a server that greets and then never answers the sign-in
 * (which is what a provider in trouble does) would be waited on for minutes.
 */
const INTERACTIVE_ATTEMPT_MS = 9_000;
/** With no answer after this long, another attempt is started beside the ones running. */
const HEDGE_AFTER_MS = 2_000;
/** Four: with a provider stalling every other sign-in, that is a one-in-sixteen chance of none getting through. */
const INTERACTIVE_ATTEMPTS = 4;

export interface InteractiveTiming {
  attemptMs?: number;
  hedgeAfterMs?: number;
  attempts?: number;
}

export interface InteractiveOptions {
  /** Given up on: no attempt is started after this, and the ones under way are hung up on at once. */
  signal?: AbortSignal | undefined;
  /** Each attempt begins in turn with the mailbox's other sign-ins (see inTurn), as the poller's do. */
  spaced?: boolean;
}

/**
 * Connect for someone who is waiting.
 *
 * Up to four attempts, started two seconds apart and left running side by
 * side; the first to connect is the connection, and the rest are hung up on.
 * An attempt that fails outright is replaced at once. When a provider is
 * stalling one handshake in two, this turns a fair chance of a long wait into
 * a small chance of a short one, at the cost of a second handshake now and
 * then.
 *
 * A refused sign-in is tried once more and no further. The same provider in
 * trouble answers "Login failed" to a token it accepted a second ago, so one
 * refusal proves nothing; but a password that really is wrong must not be
 * presented three times for every message someone tries to open.
 */
export async function connectInteractive(
  account: Account, timing: InteractiveTiming = {}, options: InteractiveOptions = {},
): Promise<ImapFlow> {
  if (stopped) throw new Error('shutting down; no new mailbox connections');
  const { signal, spaced = false } = options;
  if (signal?.aborted) throw new Error('given up on before it signed in');
  const auth = await authFor(account);
  const attemptMs = timing.attemptMs ?? INTERACTIVE_ATTEMPT_MS;
  const hedgeAfterMs = timing.hedgeAfterMs ?? HEDGE_AFTER_MS;
  const maxAttempts = timing.attempts ?? INTERACTIVE_ATTEMPTS;

  return new Promise<ImapFlow>((resolve, reject) => {
    let settled = false;
    let started = 0;
    let running = 0;
    let lastError: unknown;
    const timers: NodeJS.Timeout[] = [];
    const racing = new Set<ImapFlow>();
    const settle = (): void => {
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      // The attempts still waiting are not needed any more. Hanging up on
      // them now is kinder to a server that is already struggling than
      // leaving each to run out its own time.
      for (const other of racing) hangUp(other);
      racing.clear();
    };
    let refusals = 0;
    // Given up on: the attempts under way are hung up on, and none is started after.
    const giveUp = (): void => {
      if (settled) return;
      settle();
      reject(new Error('given up on before it signed in'));
    };
    if (signal) {
      if (signal.aborted) { giveUp(); return; }
      signal.addEventListener('abort', giveUp, { once: true });
    }
    const start = (): void => {
      if (settled || stopped || started >= maxAttempts) return;
      started += 1;
      running += 1;
      if (!spaced) { launch(); return; }
      // Begun in turn with the mailbox's other sign-ins; given up on meanwhile, not begun at all.
      inTurn(account.username, async () => { if (settled) running -= 1; else launch(); }, signal).catch(() => { running -= 1; });
    };
    const launch = (): void => {
      void launchAttempt();
    };
    const launchAttempt = async (): Promise<void> => {
      let client: ImapFlow;
      try {
        client = await newClient(account, auth, { connectionTimeout: attemptMs, greetingTimeout: attemptMs });
        // Stopped while the name was being pinned: this attempt does not
        // sign in after all, and is not left running behind the stop.
        if (stopped) {
          running -= 1;
          hangUp(client);
          return;
        }
      } catch (error) {
        // Making the client failed before any attempt ran (its options, most
        // likely): count it as this attempt's failure and move on.
        running -= 1;
        lastError = error;
        if (settled) return;
        if (started < maxAttempts) start();
        else if (running === 0) {
          settle();
          signal?.removeEventListener('abort', giveUp);
          reject(new Error(imapErrorText(lastError), { cause: lastError }));
        }
        return;
      }
      racing.add(client);
      // Out of time: hang up, which fails the attempt, and it is counted as a
      // stall whatever words the library finds for a connection closed on it.
      let outOfTime = false;
      const deadline = setTimeout(() => { outOfTime = true; hangUp(client); }, attemptMs);
      attempt(client).then(() => {
        clearTimeout(deadline);
        running -= 1;
        racing.delete(client);
        if (settled) {
          // A slower twin of the one already in use, or one given up on.
          void client.logout().catch(() => hangUp(client));
          return;
        }
        settle();
        signal?.removeEventListener('abort', giveUp);
        resolve(client);
      }, (error: unknown) => {
        clearTimeout(deadline);
        running -= 1;
        racing.delete(client);
        lastError = outOfTime ? new Error('the mail server did not complete the sign-in in time | ETIMEDOUT') : error;
        hangUp(client);
        if (settled) return;
        const stalled = outOfTime || isTransientConnectError(error);
        if (!stalled) refusals += 1;
        if (stopped || refusals >= 2) {
          // Refused, not unreachable: the server answered, and said no.
          settle();
          signal?.removeEventListener('abort', giveUp);
          reject(new Error(imapErrorText(lastError), { cause: lastError }));
          return;
        }
        if (started < maxAttempts) start();
        else if (running === 0) {
          settle();
          signal?.removeEventListener('abort', giveUp);
          reject(stalled
            ? new MailboxUnreachableError(imapErrorText(lastError), { cause: lastError })
            : new Error(imapErrorText(lastError), { cause: lastError }));
        }
      });
    };
    start();
    for (let n = 1; n < maxAttempts; n += 1) timers.push(setTimeout(start, hedgeAfterMs * n));
  });
}

// ---- One connection per mailbox, kept for the reader ----

/**
 * How long a connection is kept after its last use. Making one is the slow
 * and uncertain part, so it is kept for as long as someone is plausibly still
 * reading; the library keeps it alive in the meantime.
 */
const SESSION_IDLE_MS = 10 * 60_000;
/** After a connection could not be made, requests in the next few seconds are told so at once. */
const FAILURE_MEMORY_MS = 4_000;
/** A mailbox is not warmed more often than this, whether or not the last warming worked. */
const WARM_EVERY_MS = 60_000;
/** A single request of the mailbox. Past this the connection is treated as dead and closed. */
const SESSION_WORK_MS = 30_000;

interface Session {
  client: ImapFlow;
  /** The mailbox as it was when this connection was made: one saved since with another server or sign-in gets its own. */
  made: Account;
  timer?: NodeJS.Timeout;
  /** Its mailbox was removed or changed: closed once the work on it is done, never kept for more. */
  retired?: boolean;
}

const sessions = new Map<string, Session>();
const queues = new Map<string, Promise<unknown>>();
/** The last failure to connect, per mailbox: the page asks for several things at once, and each would try again. */
const failures = new Map<string, { at: number; error: Error; made: Account }>();
const warmed = new Map<string, number>();

function endSession(key: string, session: Session, polite: boolean): void {
  if (session.timer) clearTimeout(session.timer);
  if (sessions.get(key) === session) sessions.delete(key);
  if (polite && session.client.usable) void session.client.logout().catch(() => hangUp(session.client));
  else hangUp(session.client);
}

/**
 * Let go of what is kept for one mailbox: its reader's connection (once the
 * work on it is done), its kept search connections, and the memory of its last
 * failure to connect. For a mailbox removed, or whose settings changed, while
 * the service runs: the next request connects afresh, as the mailbox is now.
 */
export function forgetSessions(username: string): void {
  const session = sessions.get(username);
  if (session) {
    if (queues.has(username)) session.retired = true;
    else endSession(username, session, true);
  }
  failures.delete(username);
  warmed.delete(username);
  const pool = ownPools.get(username);
  if (pool) {
    for (const kept of pool.kept) { clearTimeout(kept.timer); void kept.client.logout().catch(() => hangUp(kept.client)); }
    pool.open = Math.max(0, pool.open - pool.kept.length);
    pool.kept = [];
    if (pool.open <= 0 && !pool.waiting.length) ownPools.delete(username);
  }
}

/** Close every kept connection. Called on shutdown; a later request simply connects again. */
export function closeSessions(): void {
  for (const [key, session] of [...sessions]) endSession(key, session, true);
  failures.clear();
  warmed.clear();
  closeOwnConnections();
}

/**
 * Have a connection ready before it is asked for.
 *
 * Called when someone opens the page: by the time they tap a message, the
 * handshake is likely done. It makes nothing when a connection is already
 * kept or being made, and tries a mailbox at most once a minute, so a page
 * left open, or a provider that is down, does not turn into a stream of
 * sign-ins.
 */
export function warmSession(account: Account, now = Date.now()): void {
  const key = account.username;
  if (stopped || sessions.get(key)?.client.usable || queues.has(key)) return;
  if (now - (warmed.get(key) ?? 0) < WARM_EVERY_MS) return;
  warmed.set(key, now);
  void withSession(account, async () => undefined).catch(() => undefined);
}

/** How many mailboxes have a connection kept open; for tests and for curiosity. */
export function openSessions(): number {
  return sessions.size;
}

export interface SessionOptions {
  /**
   * Whether the work may be done again on a new connection when the kept one
   * turns out to have died. True for reading. False for anything that changes
   * the mailbox: a move that went through just before the line dropped must
   * not be attempted twice. A function is asked at the moment of failure, so
   * that a change which had not yet been sent when the line dropped can be
   * done on a new connection after all.
   */
  repeatable?: boolean | (() => boolean);
  /** How long the work may take before the connection is given up on. */
  timeoutMs?: number;
  timing?: InteractiveTiming;
}

/** Run the work, and if it outlasts its time, close the connection under it so it ends. */
async function bounded<T>(
  client: ImapFlow, work: (client: ImapFlow) => Promise<T>, ms: number,
  late: () => Error = () => new MailboxUnreachableError('the mailbox did not answer in time | ETIMEDOUT'),
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const running = work(client);
  // Its late rejection, after the connection was closed under it, is expected.
  running.catch(() => undefined);
  try {
    return await Promise.race([
      running,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          hangUp(client);
          reject(late());
        }, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function onSession<T>(account: Account, work: (client: ImapFlow) => Promise<T>, options: SessionOptions): Promise<T> {
  const key = account.username;
  const ms = options.timeoutMs ?? SESSION_WORK_MS;
  const open = async (): Promise<Session> => {
    // The page asks for a message's text and its attachments together. When
    // the mailbox could not be reached a moment ago, the second is told so
    // rather than made to wait through the same attempts again.
    const recent = failures.get(key);
    // Only for the mailbox as it was tried: one saved since with another password, say, is tried afresh.
    if (recent && Date.now() - recent.at < FAILURE_MEMORY_MS && sameConnection(recent.made, account)) throw recent.error;
    try {
      const session: Session = { client: await connectInteractive(account, options.timing), made: account };
      failures.delete(key);
      sessions.set(key, session);
      return session;
    } catch (error) {
      failures.set(key, { at: Date.now(), error: error instanceof Error ? error : new Error(String(error)), made: account });
      throw error;
    }
  };

  let session = sessions.get(key);
  // Made before the mailbox was saved with another server or sign-in: not the connection this request is for.
  if (session && !sameConnection(session.made, account)) {
    endSession(key, session, true);
    session = undefined;
  }
  const kept = Boolean(session?.client.usable);
  if (session && !kept) endSession(key, session, false);
  if (!session || !kept) session = await open();
  if (session.timer) clearTimeout(session.timer);

  try {
    try {
      return await bounded(session.client, work, ms);
    } catch (error) {
      // A connection that sat idle may have been dropped by the server
      // without a word. That shows on first use, and says nothing about the
      // mailbox: reading is simply done again on a new connection.
      const mayRepeat = typeof options.repeatable === 'function' ? options.repeatable() : options.repeatable !== false;
      if (session.client.usable || !kept || !mayRepeat) throw error;
      endSession(key, session, false);
      session = await open();
      return await bounded(session.client, work, ms);
    }
  } finally {
    const current = session;
    if (!current.client.usable) endSession(key, current, false);
    else if (current.retired) endSession(key, current, true);
    else {
      current.timer = setTimeout(() => endSession(key, current, true), SESSION_IDLE_MS);
      current.timer.unref();
    }
  }
}

// ---- Connections of their own, for searches ----

/**
 * At most this many connections per mailbox for searches, in use or kept.
 * Providers limit the sessions one account may have (QQ and Outlook among
 * them), and the listeners, the poll and the reader's session already use
 * some: a burst of searches must not take the rest.
 */
const OWN_CONNECTIONS = 2;
/** A search's connection is kept this long after it, so the next page of results, or the next search, does not sign in again. */
const OWN_KEEP_MS = 15_000;

interface OwnPool {
  /** Connections in use, being made or kept. */
  open: number;
  /** Each with the mailbox as it was when the connection was made. */
  kept: Array<{ client: ImapFlow; timer: NodeJS.Timeout; made: Account }>;
  waiting: Array<() => void>;
}
const ownPools = new Map<string, OwnPool>();

/** For tests and curiosity: a mailbox's search connections in use, being made or kept. */
export function ownConnections(account: string): number {
  return ownPools.get(account)?.open ?? 0;
}

function ownPool(key: string): OwnPool {
  let pool = ownPools.get(key);
  if (!pool) { pool = { open: 0, kept: [], waiting: [] }; ownPools.set(key, pool); }
  return pool;
}

/** Someone waiting for a place is told one may be free. */
function wakeOne(pool: OwnPool): void {
  pool.waiting.shift()?.();
}

/** A place among the mailbox's search connections: a kept one, or room to make one; waited for, unless given up on. */
async function ownPlace(key: string, account: Account, signal?: AbortSignal): Promise<ImapFlow | undefined> {
  const pool = ownPool(key);
  for (;;) {
    if (signal?.aborted) throw new Error('given up on before it began');
    while (pool.kept.length) {
      const kept = pool.kept.pop()!;
      clearTimeout(kept.timer);
      if (kept.client.usable && sameConnection(kept.made, account)) return kept.client;
      // Dead, or made for the mailbox before it was saved with another server or sign-in.
      if (kept.client.usable) void kept.client.logout().catch(() => hangUp(kept.client));
      else hangUp(kept.client);
      pool.open = Math.max(0, pool.open - 1);
    }
    if (pool.open < OWN_CONNECTIONS) { pool.open += 1; return undefined; }
    await new Promise<void>((resolve) => {
      const go = (): void => { signal?.removeEventListener('abort', go); pool.waiting = pool.waiting.filter((one) => one !== go); resolve(); };
      pool.waiting.push(go);
      signal?.addEventListener('abort', go, { once: true });
    });
  }
}

/** A search connection given back: kept a few seconds for the next search when it is still good, closed otherwise. */
function giveBack(key: string, client: ImapFlow, keep: boolean, made: Account): void {
  const pool = ownPool(key);
  if (keep && client.usable && !stopped) {
    const timer = setTimeout(() => {
      pool.kept = pool.kept.filter((entry) => entry.client !== client);
      pool.open = Math.max(0, pool.open - 1);
      void client.logout().catch(() => hangUp(client));
      wakeOne(pool);
    }, OWN_KEEP_MS);
    timer.unref();
    pool.kept.push({ client, timer, made });
  } else {
    if (client.usable) void client.logout().catch(() => hangUp(client));
    else hangUp(client);
    pool.open = Math.max(0, pool.open - 1);
  }
  wakeOne(pool);
}

/** A place given up before a connection was made in it. */
function giveUpPlace(key: string): void {
  const pool = ownPool(key);
  pool.open = Math.max(0, pool.open - 1);
  wakeOne(pool);
}

function closeOwnConnections(): void {
  for (const [key, pool] of ownPools) {
    for (const kept of pool.kept) { clearTimeout(kept.timer); void kept.client.logout().catch(() => hangUp(kept.client)); }
    pool.open -= pool.kept.length;
    pool.kept = [];
    if (pool.open <= 0 && !pool.waiting.length) ownPools.delete(key);
  }
}

/**
 * Do something on a connection of its own, outside the mailbox's queue: for
 * a search, which can be slow and can be given up on, and must never hold up
 * reading a message or acting on one.
 *
 * A mailbox has at most OWN_CONNECTIONS of these; a search beyond them waits
 * for one. A new one signs in in turn with the mailbox's other sign-ins. The
 * last one used is kept a few seconds for the next search. The connection
 * is closed when the work outlasts its time (`late` says how that is told),
 * and at once when `signal` aborts, which ends a command the server is still
 * working on, or a sign-in still under way.
 */
export async function withOwnConnection<T>(
  account: Account,
  work: (client: ImapFlow) => Promise<T>,
  options: { timeoutMs: number; signal?: AbortSignal | undefined; late?: () => Error },
): Promise<T> {
  const key = account.username;
  const { signal } = options;
  if (signal?.aborted) throw new Error('given up on before it began');
  const keptOne = await ownPlace(key, account, signal);
  let client: ImapFlow;
  try {
    client = keptOne ?? await connectInteractive(account, {}, { signal, spaced: true });
  } catch (error) {
    giveUpPlace(key);
    throw error;
  }
  let reused = Boolean(keptOne);
  const stop = (): void => hangUp(client);
  if (signal?.aborted) stop();
  signal?.addEventListener('abort', stop, { once: true });
  let good = false;
  // Out of time is the work's own doing, not a connection that died while it was kept: not done again.
  let outOfTime = false;
  const late = (): Error => {
    outOfTime = true;
    return options.late ? options.late() : new MailboxUnreachableError('the mailbox did not answer in time | ETIMEDOUT');
  };
  try {
    try {
      const result = await bounded(client, work, options.timeoutMs, late);
      good = true;
      return result;
    } catch (error) {
      // A kept connection the server dropped while it waited shows on first use: the search is
      // only reading, and is done again on a new connection, in the same place.
      if (!reused || client.usable || signal?.aborted || outOfTime) throw error;
      hangUp(client);
      client = await connectInteractive(account, {}, { signal, spaced: true });
      reused = false;
      const result = await bounded(client, work, options.timeoutMs, late);
      good = true;
      return result;
    }
  } finally {
    signal?.removeEventListener('abort', stop);
    giveBack(key, client, good && !signal?.aborted, account);
  }
}

/**
 * Do something with a mailbox on its kept connection.
 *
 * Requests for one mailbox run one at a time, in the order they were made:
 * IMAP is one conversation, and the text of a message, its attachment list
 * and a download asked for together are three questions on one line rather
 * than three lines. Different mailboxes do not wait for each other.
 */
export function withSession<T>(
  account: Account,
  work: (client: ImapFlow) => Promise<T>,
  options: SessionOptions = {},
): Promise<T> {
  const key = account.username;
  const before = queues.get(key) ?? Promise.resolve();
  const mine = before.catch(() => undefined).then(() => onSession(account, work, options));
  queues.set(key, mine);
  const release = (): void => {
    if (queues.get(key) === mine) queues.delete(key);
  };
  mine.then(release, release);
  return mine;
}
