/**
 * IMAP IDLE listeners: wake the poll pipeline as soon as a watched folder changes.
 *
 * Polling remains the source of truth. A listener keeps one read-only
 * connection per account and folder; imapflow holds it in IDLE, restarts IDLE
 * before servers time it out, and emits `exists` when mail arrives. The
 * listener then asks the watcher to fetch that folder on the same connection,
 * so a wake-up costs no new TLS handshake or LOGIN. The scheduled poll keeps
 * running and reconciles anything a notification missed.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { envIsTrue, envRaw, envTextOpt } from '../env.js';
import type { ImapFlow } from 'imapflow';
import { sameConnection, type Account } from '../config.js';
import { connect, imapErrorText, isTransientConnectError, listFolders } from './client.js';
import { ALL_TOKEN, resolveFolders, type Folder } from './folders.js';
import { getLogger } from '../logger.js';
import { metrics } from '../metrics.js';

const log = getLogger('idle');

/** A burst of EXISTS notifications within this window becomes one fetch. */
export const WAKE_DEBOUNCE_MS = 1_000;
/** A session that lived this long counts as healthy and resets the reconnect backoff. */
const HEALTHY_SESSION_MS = 60_000;

export function idleEnabled(): boolean {
  return envIsTrue('IMAP_IDLE_ENABLED');
}

/** Providers whose IDLE is known to miss notifications: asked every minute rather than every five. */
const MISSES_NOTIFICATIONS = new Set(['qq', 'qq_biz']);

/**
 * How often a listening connection asks the server itself whether its folder
 * has new mail, in milliseconds. A server that misses a notification (QQ's
 * does, for some deliveries) would otherwise leave that message to the next
 * poll, up to POLL_INTERVAL_SECONDS later. IMAP_IDLE_CHECK_SECONDS sets it for
 * every mailbox (0 turns it off, otherwise 15 to 3600); unset, it is a minute
 * for a provider known to miss notifications and five minutes for the rest,
 * whose notifications only need a safety net.
 */
export function idleCheckMs(provider = ''): number {
  const raw = envTextOpt('IMAP_IDLE_CHECK_SECONDS');
  const fallback = MISSES_NOTIFICATIONS.has(provider) ? 60 : 300;
  const value = raw ? Number(raw) : fallback;
  if (!Number.isFinite(value)) return fallback * 1000;
  if (value <= 0) return 0;
  return Math.min(3600, Math.max(15, Math.floor(value))) * 1000;
}

export function idleFolderTokens(): string[] {
  return envRaw('IMAP_IDLE_FOLDERS', 'INBOX')
    .split(',')
    .map((token) => token.trim())
    .filter(Boolean);
}

/**
 * Reconnect delay. Transient errors retry from 2s, doubling to 60s. Anything
 * else is probably an authentication problem, which the poll already alerts
 * on, so start at 5 minutes and cap at 15 instead of hammering the provider
 * with failed logins.
 */
export function reconnectDelayMs(failures: number, transient: boolean): number {
  const [base, cap] = transient ? [2_000, 60_000] : [5 * 60_000, 15 * 60_000];
  return Math.min(cap, base * 2 ** Math.max(0, failures - 1));
}

export type WakeHandler = (account: Account, folder: Folder, client: ImapFlow) => Promise<void>;

export interface ListenerDeps {
  connect: (account: Account, purpose?: string) => Promise<ImapFlow>;
  sleep: (ms: number) => Promise<void>;
  debounceMs: number;
  /** How often to ask the server for new mail while listening (see idleCheckMs); read from the environment when absent. */
  checkMs?: number;
}

const DEFAULT_DEPS: ListenerDeps = {
  connect: (account, purpose) => connect(account, { idle: true, ...(purpose ? { purpose } : {}) }),
  // ref:false — a backoff timer must not keep the process alive after stop().
  sleep: (ms) => sleep(ms, undefined, { ref: false }),
  debounceMs: WAKE_DEBOUNCE_MS,
};

/** Resolve when `work` settles or after `ms`, whichever comes first, without leaving a timer behind. */
function withTimeout(work: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    work.then(
      () => { clearTimeout(timer); resolve(); },
      () => { clearTimeout(timer); resolve(); },
    );
  });
}

/** One IDLE connection for one folder of one account, reconnecting until stopped. */
export class FolderListener {
  private stopping = false;
  private client: ImapFlow | undefined;
  private folder: Folder | undefined;
  private timer: NodeJS.Timeout | undefined;
  private waking = false;
  private wakeAgain = false;
  /** The wake-up currently running the pipeline on this connection, if any. */
  private inFlight: Promise<void> | undefined;
  /** When this session actually began listening, not when the connect started. */
  private listeningSince: number | undefined;
  /** Fetch once as soon as it listens: asked for when its mailbox was just checked (see catchUp). */
  private catchUpDue = false;
  private done: Promise<void> = Promise.resolve();
  private releaseStop: () => void = () => undefined;
  /** Settles when stop() is called, so a reconnect backoff does not delay shutdown. */
  private readonly stopped = new Promise<void>((resolve) => {
    this.releaseStop = resolve;
  });

  private current: Account;

  constructor(
    account: Account,
    readonly token: string,
    private readonly onWake: WakeHandler,
    private readonly deps: ListenerDeps = DEFAULT_DEPS,
  ) {
    this.current = account;
  }

  /** The mailbox it listens to, as last saved. */
  get account(): Account {
    return this.current;
  }

  /** The same mailbox, saved with another name (or anything else that needs no new connection): the connection stays. */
  useAccount(account: Account): void {
    this.current = account;
  }

  private get label(): string {
    return `${this.account.name}/${this.folder?.path ?? this.token}`;
  }

  start(): void {
    this.done = this.run();
  }

  /**
   * Fetch what came in after its mailbox's last check, now if it listens, or
   * as soon as it does. A mailbox just saved is checked beside its listener's
   * first connection: mail that lands between that check and the listener's
   * first moment of listening is announced to nobody, and would otherwise
   * wait for the next look at the folder.
   */
  catchUp(): void {
    if (this.stopping) return;
    if (this.listeningSince !== undefined && this.client?.usable) this.scheduleWake();
    else this.catchUpDue = true;
  }

  /** Log out and wait for the supervise loop to end; safe to call more than once. */
  async stop(): Promise<void> {
    this.stopping = true;
    this.releaseStop();
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    // A wake-up runs the deduplicate, triage and deliver pipeline on this very
    // connection. Logging out underneath it abandons messages that are already
    // marked seen, so let it finish; bounded, because shutdown cannot hang.
    if (this.inFlight) await withTimeout(this.inFlight, 30_000);
    const client = this.client;
    this.client = undefined;
    if (client) await this.release(client);
    await this.done;
  }

  /** LOGOUT so the server keeps no zombie session; a dead socket is just closed. */
  private async release(client: ImapFlow): Promise<void> {
    if (client.usable) await withTimeout(client.logout(), 5_000);
    client.close();
  }

  /** Sleep that ends early when stop() is called. */
  private pause(ms: number): Promise<void> {
    return Promise.race([this.deps.sleep(ms), this.stopped]);
  }

  private async run(): Promise<void> {
    let failures = 0;
    while (!this.stopping) {
      let transient = true;
      try {
        if ((await this.session()) === 'unsupported') return;
      } catch (error) {
        transient = isTransientConnectError(error);
        log.warn(`[${this.label}] IDLE session failed: ${imapErrorText(error)}`);
      }
      if (this.stopping) return;
      // Measured from when IDLE actually began listening, not from when the
      // connect started. Connecting to an unreachable host can itself take
      // longer than the healthy threshold, which pinned failures at 1 and left
      // the backoff stuck at its 2s floor for every slow failure mode.
      const listened = this.listeningSince;
      const healthy = listened !== undefined && Date.now() - listened >= HEALTHY_SESSION_MS;
      failures = healthy ? 1 : failures + 1;
      const delay = reconnectDelayMs(failures, transient);
      metrics.addCounter('mailsift.idle.reconnects', 1, { provider: this.account.provider });
      log.info(`[${this.label}] reconnecting IDLE in ${Math.round(delay / 1000)}s`);
      await this.pause(delay);
    }
  }

  /** Resolves when the connection closes; 'unsupported' means polling must cover this folder. */
  private async session(): Promise<'closed' | 'unsupported'> {
    this.listeningSince = undefined;
    const client = await this.deps.connect(this.account, `listening on ${this.folder?.path ?? this.token}`);
    this.client = client;
    try {
      if (this.stopping) return 'closed';
      if (!client.capabilities.has('IDLE')) {
        log.warn(`[${this.label}] server does not advertise IDLE; this folder stays on scheduled polling`);
        return 'unsupported';
      }
      const folder = await this.resolveFolder(client);
      if (!folder) return 'unsupported';
      this.folder = folder;

      const closed = new Promise<void>((resolve) => client.once('close', resolve));
      const opened = await client.mailboxOpen(folder.path, { readOnly: true });
      // Attach after the open so the SELECT response itself does not count as new mail.
      let announced = false;
      client.on('exists', () => { announced = true; this.scheduleWake(); });
      log.info(`[${this.label}] IDLE listening`);
      this.listeningSince = Date.now();
      if (this.catchUpDue) {
        this.catchUpDue = false;
        this.scheduleWake();
      }
      metrics.addCounter('mailsift.idle.sessions', 1, { provider: this.account.provider });
      // A notification the server never sends is a message left to the next poll. So the folder is asked, now and
      // then, where its next UID stands: grown, it is fetched as a notification would have it fetched. Fetching
      // twice costs one search that finds nothing; missing one costs up to a poll interval.
      let known = Number((opened as { uidNext?: unknown } | undefined)?.uidNext ?? 0);
      let checking = false;
      const check = async (): Promise<void> => {
        if (checking || this.stopping || !client.usable) return;
        checking = true;
        try {
          // NOOP first: a server that holds its notifications back sends them now.
          await client.noop();
          const status = await client.status(folder.path, { uidNext: true });
          const next = Number((status && status.uidNext) ?? 0);
          if (next > known) {
            if (known > 0) {
              if (!announced) log.info(`[${this.label}] new mail the server did not announce; fetching it`);
              this.scheduleWake();
            }
            known = next;
          }
          announced = false;
        } catch (error) {
          log.debug(`[${this.label}] asking the folder for new mail failed: ${imapErrorText(error)}`);
        } finally {
          checking = false;
        }
      };
      const every = this.deps.checkMs ?? idleCheckMs(this.account.provider);
      const ticker = every > 0 ? setInterval(() => { void check(); }, every) : undefined;
      ticker?.unref?.();
      try {
        await closed;
      } finally {
        if (ticker) clearInterval(ticker);
      }
      return 'closed';
    } finally {
      if (this.client === client) {
        this.client = undefined;
        await this.release(client);
      }
    }
  }

  /**
   * The IDLE folder must also be a monitored folder: otherwise nothing would
   * reconcile it, and its cursor would exist for the wake path alone.
   */
  private async resolveFolder(client: ImapFlow): Promise<Folder | undefined> {
    const entries = await listFolders(client);
    const monitored = new Set(resolveFolders(entries, this.account.folders).map((f) => f.path));
    // One token resolves to at most one folder: `all` is refused by the
    // supervisor, `spam` picks a single folder, and anything else is a name
    // lookup. The code used to warn about a second match that cannot occur.
    const [folder] = resolveFolders(entries, [this.token]);
    if (!folder) {
      log.warn(`[${this.label}] no folder matches IMAP_IDLE_FOLDERS entry "${this.token}"`);
      return undefined;
    }
    if (!monitored.has(folder.path)) {
      log.warn(`[${this.label}] ${folder.path} is not in MAIL_ACCOUNT_N_FOLDERS; add it there before enabling IDLE for it`);
      return undefined;
    }
    return folder;
  }

  /** Coalesce a burst of notifications: one fetch per debounce window, then one more if events kept coming. */
  private scheduleWake(): void {
    if (this.stopping || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const run = this.wake().finally(() => {
        if (this.inFlight === run) this.inFlight = undefined;
      });
      this.inFlight = run;
      void run;
    }, this.deps.debounceMs);
  }

  private async wake(): Promise<void> {
    if (this.waking) {
      this.wakeAgain = true;
      return;
    }
    const client = this.client;
    const folder = this.folder;
    if (!client || !folder || !client.usable || this.stopping) return;
    this.waking = true;
    try {
      metrics.addCounter('mailsift.idle.wakes', 1, { provider: this.account.provider });
      await this.onWake(this.account, folder, client);
    } catch (error) {
      log.error(`[${this.label}] wake-up fetch failed: ${error}`);
    } finally {
      this.waking = false;
    }
    if (this.wakeAgain) {
      this.wakeAgain = false;
      this.scheduleWake();
    }
  }
}

const addressOf = (account: Account): string => account.username.trim().toLowerCase();

/** All IDLE listeners of a process: one per configured account and IDLE folder. */
export class IdleSupervisor {
  readonly listeners: FolderListener[] = [];
  private readonly tokens: string[];
  private readonly deps: ListenerDeps;
  /** Per mailbox, its old listeners signing out: its new ones sign in after. */
  private readonly leaving = new Map<string, Promise<void>>();
  private stopped = false;

  constructor(accounts: readonly Account[], private readonly onWake: WakeHandler, deps: Partial<ListenerDeps> = {}) {
    this.deps = { ...DEFAULT_DEPS, ...deps };
    this.tokens = idleFolderTokens().filter((token) => {
      if (token.toLowerCase() !== ALL_TOKEN) return true;
      // One connection per folder; "all" would open one per mailbox folder.
      log.warn('IMAP_IDLE_FOLDERS does not accept "all"; list the folders explicitly');
      return false;
    });
    this.listeners.push(...this.listenersFor(accounts));
  }

  private listenersFor(accounts: readonly Account[]): FolderListener[] {
    return this.tokens.flatMap((token) => accounts.map((account) => new FolderListener(account, token, this.onWake, this.deps)));
  }

  start(): void {
    for (const listener of this.listeners) listener.start();
    log.info(`IMAP IDLE enabled: ${this.listeners.length} listener(s); the poll interval is now the reconciliation pass`);
  }

  /**
   * Listen to these mailboxes from now on, as they were saved while the
   * service runs. A mailbox that is gone, whose connection changed, or that
   * was signed in to again (`renew`, by address) has its listeners logged out,
   * and a new or changed one gets listeners of its own, which sign in once the
   * old ones of that mailbox have signed out (providers count an account's
   * sessions). Every other mailbox keeps its connections, and one saved with
   * only another name keeps them too. A mailbox waits for nothing of another's:
   * this returns once the new listeners have started.
   */
  reconcile(accounts: readonly Account[], renew: ReadonlySet<string> = new Set()): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const wanted = new Map(accounts.map((account) => [addressOf(account), account]));
    const keep: FolderListener[] = [];
    const drop: FolderListener[] = [];
    for (const listener of this.listeners) {
      const address = addressOf(listener.account);
      const next = wanted.get(address);
      if (next && sameConnection(listener.account, next) && !renew.has(address)) {
        listener.useAccount(next);
        keep.push(listener);
      } else {
        drop.push(listener);
      }
    }
    const kept = new Set(keep.map((listener) => addressOf(listener.account)));
    const fresh = this.listenersFor(accounts.filter((account) => !kept.has(addressOf(account))));
    // In the list before anything is awaited, so a stop that comes meanwhile stops them too.
    this.listeners.splice(0, this.listeners.length, ...keep, ...fresh);
    for (const address of new Set(drop.map((listener) => addressOf(listener.account)))) {
      const before = this.leaving.get(address);
      const gone = Promise.allSettled([before, ...drop.filter((listener) => addressOf(listener.account) === address).map((listener) => listener.stop())])
        .then(() => undefined);
      this.leaving.set(address, gone);
      void gone.then(() => { if (this.leaving.get(address) === gone) this.leaving.delete(address); });
    }
    const started = fresh.map((listener) => {
      const leaving = this.leaving.get(addressOf(listener.account));
      if (!leaving) {
        listener.start();
        return Promise.resolve();
      }
      return leaving.then(() => { if (!this.stopped && this.listeners.includes(listener)) listener.start(); });
    });
    if (drop.length || fresh.length) {
      log.info(`IMAP IDLE: ${fresh.length} listener(s) starting and ${drop.length} stopping for the mailboxes saved; ${keep.length} kept`);
    }
    return Promise.all(started).then(() => undefined);
  }

  /** Have the listeners of these mailboxes fetch what came in since their check (see FolderListener.catchUp). */
  catchUp(accounts: readonly Account[]): void {
    const checked = new Set(accounts.map(addressOf));
    for (const listener of this.listeners) if (checked.has(addressOf(listener.account))) listener.catchUp();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.allSettled([...this.listeners.map((listener) => listener.stop()), ...this.leaving.values()]);
  }
}
