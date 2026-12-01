/**
 * Mailboxes added, changed or removed while the service runs, put into effect
 * without a restart.
 *
 * The poller takes the new list for its next poll at once, and what the
 * reader keeps open for a mailbox whose connection changed, or that is gone,
 * is let go of. The IDLE listeners follow straight away: a mailbox that is
 * gone or whose connection changed has its listeners logged out and a new or
 * changed one gets its own, while every other mailbox keeps the connections
 * it has; one saved with only another name keeps them too. And a mailbox that
 * is new, or whose connection changed, is checked at once, on its own,
 * instead of at the next scheduled poll, which may be fifteen minutes off. A
 * mailbox's first check is what gives it its cursors, so its IDLE wake-ups
 * have something to start from. Mailboxes are checked side by side, so one
 * that is slow to answer, or whose first check has a lot to read, holds up no
 * other; a mailbox changed while its check is under way is checked again, as
 * it is now, once that check ends.
 *
 * A mailbox signed in to again (`renewed`) is treated as changed, though
 * nothing in it was: its connections start over with the new sign-in and it
 * is checked, rather than left to listeners backing off a refused sign-in.
 */
import { sameConnection, type Account } from '../config.js';
import { getLogger } from '../logger.js';

const log = getLogger('mailboxes');

/** What the change reaches in the running service; main wires these to the watcher, the listeners and the reader. */
export interface MailboxTargets {
  /** The poller's list, for its next poll. */
  setAccounts(accounts: readonly Account[]): void;
  /** The IDLE listeners, when IDLE is on; `renew` names, by address, the mailboxes to connect again whatever else. */
  listen?(accounts: readonly Account[], renew: ReadonlySet<string>): Promise<void>;
  /** What the reader keeps open for a mailbox whose connection changed, or that is gone. */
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

const addressOf = (account: Account): string => account.username.trim().toLowerCase();

export class MailboxRefresher {
  private current: Account[];
  /** Mailboxes new or changed since they were last checked here, by address. */
  private readonly due = new Set<string>();
  /** The checks under way, under the address of each mailbox they check. */
  private readonly checking = new Map<string, Promise<void>>();
  /** The changes of the listeners under way. */
  private readonly listening = new Set<Promise<void>>();
  private stopped = false;

  constructor(initial: readonly Account[], private readonly targets: MailboxTargets) {
    this.current = [...initial];
  }

  /** Check these mailboxes from now on: the poller has them before this returns, and the rest follows. */
  update(accounts: readonly Account[], renewed: readonly string[] = []): void {
    if (this.stopped) return;
    const renew = new Set(renewed.map((username) => username.trim().toLowerCase()));
    const before = new Map(this.current.map((account) => [addressOf(account), account]));
    const after = new Map(accounts.map((account) => [addressOf(account), account]));
    for (const [address, account] of after) {
      if (renew.has(address) || !sameConnection(before.get(address), account)) this.due.add(address);
    }
    for (const [address, account] of before) {
      const next = after.get(address);
      if (next && sameConnection(account, next) && !renew.has(address)) continue;
      this.targets.forget(account.username);
      if (!next) this.due.delete(address);
    }
    this.current = [...accounts];
    this.targets.setAccounts(this.current);
    this.listen(renew);
    this.check();
  }

  /** Settles once the listeners and the checks under way are done; for a stop, and for tests. */
  async settled(): Promise<void> {
    while (this.listening.size || this.checking.size) {
      await Promise.allSettled([...this.listening, ...this.checking.values()]);
    }
  }

  /** Take no more changes, and wait for those under way. */
  stop(): Promise<void> {
    this.stopped = true;
    return this.settled();
  }

  /** Bring the listeners to the list; each change is the listeners' to order, mailbox by mailbox. */
  private listen(renew: ReadonlySet<string>): void {
    if (!this.targets.listen) return;
    // Called now, so the new listeners are there before any check of their mailboxes ends.
    let started: Promise<void>;
    try {
      started = this.targets.listen(this.current, renew);
    } catch (error) {
      started = Promise.reject(error);
    }
    const run: Promise<void> = started
      .catch((error: unknown) => { log.warn(`The IDLE listeners could not all be changed for the mailboxes saved: ${error}`); })
      .finally(() => { this.listening.delete(run); });
    this.listening.add(run);
  }

  /** Check the mailboxes that are due and not being checked already, together, as they are now. */
  private check(): void {
    if (this.stopped) return;
    const ready = this.current.filter((account) => this.due.has(addressOf(account)) && !this.checking.has(addressOf(account)));
    if (ready.length === 0) return;
    for (const account of ready) this.due.delete(addressOf(account));
    const run = (async () => {
      try {
        await this.targets.poll(ready);
        this.targets.checked?.(ready);
      } catch (error) {
        // Not lost: the scheduled poll checks every mailbox, these included.
        log.warn(`The mailboxes just saved could not be checked yet (the next poll will): ${error}`);
      }
    })().finally(() => {
      for (const account of ready) if (this.checking.get(addressOf(account)) === run) this.checking.delete(addressOf(account));
      // One of them changed again while it was being checked: now it is checked as it is.
      this.check();
    });
    for (const account of ready) this.checking.set(addressOf(account), run);
  }
}
