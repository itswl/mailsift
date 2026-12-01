/**
 * Mailboxes added, changed or removed while the service runs, put into effect
 * without a restart.
 *
 * The poller takes the new list for its next poll at once, and what the
 * reader keeps open for a mailbox that is gone or changed is let go of. The
 * IDLE listeners follow straight away: a mailbox that is gone or changed has
 * its listeners logged out and a new or changed one gets its own, while every
 * other mailbox keeps the connections it has. And the mailboxes that are new
 * or changed are checked at once, on their own, instead of at the next
 * scheduled poll, which may be fifteen minutes off; a mailbox's first check
 * is what gives it its cursors, so its IDLE wake-ups have something to start
 * from. Mailboxes are checked side by side, so one that is slow to answer (or
 * whose first check has a lot to read) holds up no other; a mailbox changed
 * while its check is under way is checked again, as it is now, once that ends.
 */
import type { Account } from '../config.js';
import { getLogger } from '../logger.js';

const log = getLogger('mailboxes');

/** What the change reaches in the running service; main wires these to the watcher, the listeners and the reader. */
export interface MailboxTargets {
  /** The poller's list, for its next poll. */
  setAccounts(accounts: readonly Account[]): void;
  /** The IDLE listeners, when IDLE is on. */
  listen?(accounts: readonly Account[]): Promise<void>;
  /** What the reader keeps open for a mailbox that is gone or changed. */
  forget(username: string): void;
  /** A check of these mailboxes alone. */
  poll(accounts: readonly Account[]): Promise<unknown>;
  /**
   * After their check: their IDLE listeners fetch what came in since, now or
   * as soon as they listen, since mail that lands before a new listener is
   * ready is announced to nobody.
   */
  checked?(accounts: readonly Account[]): void;
}

const keyOf = (account: Account): string => account.username.trim().toLowerCase();
/** Whether two versions of a mailbox connect the same way. */
const same = (a: Account | undefined, b: Account): boolean => a !== undefined && JSON.stringify(a) === JSON.stringify(b);

export class MailboxRefresher {
  private current: Account[];
  /** Mailboxes new or changed since they were last checked here, by address. */
  private readonly due = new Set<string>();
  /** The checks under way, under the address of each mailbox they check. */
  private readonly checking = new Map<string, Promise<void>>();
  private listening: Promise<void> | undefined;
  private listenAgain = false;
  private stopped = false;

  constructor(initial: readonly Account[], private readonly targets: MailboxTargets) {
    this.current = [...initial];
  }

  /** Check these mailboxes from now on: the poller has them before this returns, and the rest follows. */
  update(accounts: readonly Account[]): void {
    if (this.stopped) return;
    const before = new Map(this.current.map((account) => [keyOf(account), account]));
    const after = new Map(accounts.map((account) => [keyOf(account), account]));
    for (const [key, account] of after) if (!same(before.get(key), account)) this.due.add(key);
    for (const [key, account] of before) {
      if (same(after.get(key), account)) continue;
      this.targets.forget(account.username);
      if (!after.has(key)) this.due.delete(key);
    }
    this.current = [...accounts];
    this.targets.setAccounts(this.current);
    this.listen();
    this.check();
  }

  /** Settles once the listeners and the checks under way now are done; for a stop, and for tests. */
  async settled(): Promise<void> {
    while (this.listening || this.checking.size) {
      await Promise.allSettled([this.listening, ...this.checking.values()]);
    }
  }

  /** Take no more changes, and wait for those under way. */
  stop(): Promise<void> {
    this.stopped = true;
    return this.settled();
  }

  /** Bring the listeners to the latest list; a change that comes meanwhile is brought in after, the latest list winning. */
  private listen(): void {
    const listen = this.targets.listen;
    if (!listen) return;
    if (this.listening) {
      this.listenAgain = true;
      return;
    }
    const run = (async () => {
      do {
        this.listenAgain = false;
        try {
          await listen(this.current);
        } catch (error) {
          log.warn(`The IDLE listeners could not all be changed for the mailboxes saved: ${error}`);
        }
      } while (this.listenAgain && !this.stopped);
    })().finally(() => {
      if (this.listening === run) this.listening = undefined;
    });
    this.listening = run;
  }

  /** Check the mailboxes that are due and not being checked already, together, as they are now. */
  private check(): void {
    if (this.stopped) return;
    const ready = this.current.filter((account) => this.due.has(keyOf(account)) && !this.checking.has(keyOf(account)));
    if (ready.length === 0) return;
    for (const account of ready) this.due.delete(keyOf(account));
    const run = (async () => {
      try {
        await this.targets.poll(ready);
        this.targets.checked?.(ready);
      } catch (error) {
        // Not lost: the scheduled poll checks every mailbox, these included.
        log.warn(`The mailboxes just saved could not be checked yet (the next poll will): ${error}`);
      }
    })().finally(() => {
      for (const account of ready) if (this.checking.get(keyOf(account)) === run) this.checking.delete(keyOf(account));
      // One of them changed again while it was being checked: now it is checked as it is.
      this.check();
    });
    for (const account of ready) this.checking.set(keyOf(account), run);
  }
}
