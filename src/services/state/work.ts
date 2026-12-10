/** Agents at work on a message: taking, giving back, handing over, first looks.
 *
 * One group's slice of the old StateStore (services/state.ts); the facade
 * there delegates to this class, and sibling groups are reached through
 * `this.store.<group>`.
 */
import { now, toRow, tellSoon, ROW_COLUMNS } from './shared.js';
import type { DatabaseSync } from './shared.js';
import type { MailRow } from './types.js';
import type { MailMessage } from '../../imap/message.js';
import type { TriageResult } from '../triage.js';
import type { StateStore } from '../state.js';

export class WorkStore {
  constructor(private readonly db: DatabaseSync, private readonly store: StateStore) {}

  /**
   * The owner is owed a notification for this message, and is to be told at
   * `until`: the end of the hold in which an agent has the first look. The
   * notification waiting in the outbox waits until then too. With null nobody
   * is waiting any more (it was delivered, or no output takes it).
   */
  holdNotification(dedupKey: string, until: string | null): void {
    const result = this.db.prepare('UPDATE seen SET notify_at = ? WHERE dedup_key = ? AND notify_at IS NOT ?')
      .run(until, dedupKey, until);
    if (until) this.store.outbox.deferNotification(dedupKey, until);
    if (Number(result.changes) > 0) this.store.meta.bumpMailRevision();
  }

  /** Whether a notification for this message still waits to go out. */
  notificationOwed(dedupKey: string): boolean {
    return this.db.prepare('SELECT 1 FROM notification_outbox WHERE notification_key = ? AND delivered_at IS NULL')
      .get(dedupKey) !== undefined;
  }

  /**
   * An agent takes a message: it is the agent's until `until`, and whoever was
   * waiting to be told of it waits that long too. Returns the row as it now
   * is, or why not: `gone` (no such record), `settled`, `handed` (it waits for
   * the owner, and no agent takes it back) or `taken` (another agent has it).
   *
   * Taking again by the agent that has it moves the time. A taking whose time
   * has passed counts for nothing, whoever it was.
   */
  takeMail(idOrKey: string, actor: string, until: string): { row: MailRow } | { refused: 'gone' | 'settled' | 'handed' | 'taken'; row?: MailRow } {
    const key = this.store.mail.keyOf(idOrKey);
    const before = key === undefined ? undefined : this.store.mail.getMail(key);
    if (!key || !before) return { refused: 'gone' };
    if (before.handledAt) return { refused: 'settled', row: before };
    if (before.handedAt) return { refused: 'handed', row: before };
    const at = now();
    if (before.takenBy && before.takenBy !== actor && before.takenUntil && before.takenUntil > at) return { refused: 'taken', row: before };
    // The taking itself is one guarded statement inside one transaction: the
    // UPDATE only lands while the row is still unsettled, unhanded and either
    // untaken, taken by this actor, or past its time. Two processes taking the
    // same message at once cannot both win — the loser changes no row and is
    // told, from a fresh read, whose it now is.
    const taken = this.store.transaction(() => {
      // Whoever was to be told is told when the agent's time is up, unless it settles the message or hands it over first.
      const owed = (before.notifyAt !== null && before.notifyAt > at) || this.notificationOwed(key);
      const result = this.db.prepare(
        `UPDATE seen SET taken_by = ?, taken_until = ?, notify_at = CASE WHEN ? THEN ? ELSE notify_at END
         WHERE dedup_key = ? AND handled_at IS NULL AND handed_at IS NULL
           AND (taken_by IS NULL OR taken_by = ? OR taken_until IS NULL OR taken_until <= ?)`,
      ).run(actor, until, owed ? 1 : 0, until, key, actor, at);
      if (Number(result.changes) === 0) return false;
      if (owed) this.store.outbox.deferNotification(key, until);
      this.store.meta.bumpMailRevision();
      return true;
    });
    if (!taken) {
      const current = this.store.mail.getMail(key);
      if (!current) return { refused: 'gone' };
      if (current.handledAt) return { refused: 'settled', row: current };
      if (current.handedAt) return { refused: 'handed', row: current };
      return { refused: 'taken', row: current };
    }
    return { row: this.store.mail.getMail(key)! };
  }

  /**
   * The agent that had a message has it no longer: it let go, its time ran
   * out, or the owner took its token or its grant away. Whoever was waiting
   * to be told of the message is told now. Returns the row, or undefined when
   * nobody had it.
   */
  releaseMail(idOrKey: string, onlyFrom?: string, byOwner = false): MailRow | undefined {
    const key = this.store.mail.keyOf(idOrKey);
    const before = key === undefined ? undefined : this.store.mail.getMail(key);
    if (!key || !before?.takenBy) return undefined;
    if (onlyFrom !== undefined && before.takenBy !== onlyFrom) return undefined;
    const waiting = before.notifyAt !== null && before.notifyAt > now();
    // Guarded on the holder we read: if the message changed hands between the
    // read and the write, this release must not free the new holder's taking.
    const released = this.store.transaction(() => {
      if (byOwner) {
        // The owner took it over, at the page: they have it in front of them, and are told of it nowhere.
        const owned = this.db.prepare('UPDATE seen SET taken_by = NULL, taken_until = NULL, notify_at = CASE WHEN ? THEN NULL ELSE notify_at END WHERE dedup_key = ? AND taken_by = ?')
          .run(waiting ? 1 : 0, key, before.takenBy);
        if (Number(owned.changes) === 0) return false;
        if (waiting) this.db.prepare('DELETE FROM notification_outbox WHERE notification_key = ? AND delivered_at IS NULL').run(key);
        this.store.meta.bumpMailRevision();
        return true;
      }
      const soon = tellSoon();
      const freed = this.db.prepare(
        'UPDATE seen SET taken_by = NULL, taken_until = NULL, notify_at = CASE WHEN ? THEN ? ELSE notify_at END WHERE dedup_key = ? AND taken_by = ?',
      ).run(waiting ? 1 : 0, soon, key, before.takenBy);
      if (Number(freed.changes) === 0) return false;
      if (waiting) this.store.outbox.deferNotification(key, soon);
      this.store.meta.bumpMailRevision();
      return true;
    });
    return released ? this.store.mail.getMail(key) : undefined;
  }

  /** What agents have and should have given back by `at`: the takings whose time has passed. */
  overdueTakes(at: string = now()): MailRow[] {
    return (
      this.db.prepare(
        `SELECT ${ROW_COLUMNS.join(', ')} FROM seen WHERE taken_by IS NOT NULL AND taken_until <= ? ORDER BY taken_until LIMIT 200`,
      ).all(at) as Array<Record<string, unknown>>
    ).map(toRow);
  }

  /** What one agent has now, soonest to give back first; without an actor, what any agent has. */
  takenMail(actor?: string): MailRow[] {
    const at = now();
    return (
      (actor
        ? this.db.prepare(
          `SELECT ${ROW_COLUMNS.join(', ')} FROM seen
           WHERE taken_by = ? AND taken_until > ? AND handled_at IS NULL ORDER BY taken_until, dedup_key LIMIT 200`,
        ).all(actor, at)
        : this.db.prepare(
          `SELECT ${ROW_COLUMNS.join(', ')} FROM seen
           WHERE taken_by IS NOT NULL AND taken_until > ? AND handled_at IS NULL ORDER BY taken_until, dedup_key LIMIT 200`,
        ).all(at)) as Array<Record<string, unknown>>
    ).map(toRow);
  }

  /**
   * An agent hands a message to the owner: it needs a person. It is in the
   * queue from now on whatever it was judged, no agent has it, a reminder it
   * was put off until is dropped (the agent says it needs the owner now), and
   * one marked done is open again. With `tell` the owner is told at once;
   * without, it waits in the queue for the owner's next look.
   *
   * It is a decision about the message made now (kept_at), like the owner's
   * own putting back: a reply found in Sent that was written before it does
   * not take the message out of the queue again.
   */
  handOver(idOrKey: string, actor: string, reason: string, tell: boolean): MailRow | undefined {
    const key = this.store.mail.keyOf(idOrKey);
    if (key === undefined) return undefined;
    const at = now();
    // A notification held for an agent's look (or for the agent that had the
    // message) is owed: handing over without telling never silences it, and
    // since the look is over it goes now.
    const before = this.store.mail.getMail(key);
    const held = Boolean(before?.notifyAt && before.notifyAt > at);
    const soon = tellSoon();
    this.store.transaction(() => {
      this.db.prepare(
        `UPDATE seen SET handed_at = ?, handed_by = ?, handed_reason = ?, taken_by = NULL, taken_until = NULL,
           snoozed_until = NULL, handled_at = NULL, handled_by = NULL, handled_note = NULL, done_by_spam = 0,
           kept_at = ?, notify_at = CASE WHEN ? THEN ? ELSE NULL END
         WHERE dedup_key = ?`,
      ).run(at, actor, reason.slice(0, 500), at, tell || held ? 1 : 0, soon, key);
      if (!tell && held) this.store.outbox.deferNotification(key, soon);
      this.store.meta.bumpMailRevision();
    });
    return this.store.mail.getMail(key);
  }

  /** The owner took back what an agent handed over or has: theirs to deal with, and marked as nobody's. */
  ownerTouched(idOrKey: string): void {
    const key = this.store.mail.keyOf(idOrKey);
    if (key === undefined) return;
    const result = this.db.prepare('UPDATE seen SET taken_by = NULL, taken_until = NULL WHERE dedup_key = ? AND taken_by IS NOT NULL').run(key);
    if (Number(result.changes) > 0) this.store.meta.bumpMailRevision();
  }

  /**
   * Put a notification in the outbox to go out now, replacing whatever was
   * there for the message: what an agent's handing over tells the owner, on
   * the outputs that are told of mail. A message already announced is
   * announced again, on purpose: the agent says it needs the owner.
   */
  rearmNotification(notificationKey: string, message: MailMessage, result: TriageResult): void {
    const at = now();
    this.db.prepare(
      `INSERT INTO notification_outbox (notification_key, payload, next_attempt_at, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(notification_key) DO UPDATE SET payload = excluded.payload, attempts = 0, last_error = NULL,
         next_attempt_at = excluded.next_attempt_at, delivered_at = NULL`,
    ).run(notificationKey, JSON.stringify({ message, result }), at, at);
  }

  /**
   * The mail inside its hold: the owner is about to be told of it, nobody has
   * it and nobody has settled it. This is the first look an agent is given,
   * soonest to be told first.
   */
  firstLooks(limit = 50): MailRow[] {
    return (
      this.db.prepare(
        `SELECT ${ROW_COLUMNS.join(', ')} FROM seen
         WHERE notify_at > ? AND handled_at IS NULL AND taken_by IS NULL AND handed_at IS NULL
           AND (snoozed_until IS NULL OR snoozed_until <= ?)
         ORDER BY notify_at, dedup_key LIMIT ?`,
      ).all(now(), now(), Math.max(1, Math.min(Math.floor(limit), 200))) as Array<Record<string, unknown>>
    ).map(toRow);
  }

  /**
   * The rows whose time to tell the owner came after `after` and no later
   * than `upTo`: the hold ended with nobody having taken the message, an agent
   * gave it back, or one handed it over. Like wakeSnoozed, nothing is written
   * to a row; open pages are told that the queue changed.
   */
  notifyDue(after: string, upTo: string): MailRow[] {
    const rows = (
      this.db.prepare(
        `SELECT ${ROW_COLUMNS.join(', ')} FROM seen
         WHERE notify_at > ? AND notify_at <= ? AND handled_at IS NULL ORDER BY notify_at, dedup_key LIMIT 200`,
      ).all(after, upTo) as Array<Record<string, unknown>>
    ).map(toRow);
    if (rows.length) this.store.meta.bumpMailRevision();
    return rows;
  }

  /** How many messages the owner is about to be told of, and how many agents have: the page's quiet line. */
  agentCounts(): { held: number; taken: number; handed: number } {
    const at = now();
    const one = (sql: string, ...params: string[]): number =>
      Number((this.db.prepare(sql).get(...params) as Record<string, unknown> | undefined)?.['n'] ?? 0);
    const queue = this.store.mail.attentionWhere();
    return {
      held: one('SELECT COUNT(*) AS n FROM seen WHERE notify_at > ? AND handled_at IS NULL AND taken_by IS NULL AND handed_at IS NULL', at),
      taken: one('SELECT COUNT(*) AS n FROM seen WHERE taken_by IS NOT NULL AND taken_until > ? AND handled_at IS NULL', at),
      handed: one(`SELECT COUNT(*) AS n FROM seen WHERE handed_at IS NOT NULL AND ${queue.clause}`, ...queue.params),
    };
  }

  /** Where a message lives now, after an action moved it at the provider. */
  updateMailLocation(
    dedupKey: string, folder: string, inSpam: boolean, at: { uid?: number; uidValidity?: string } = {},
  ): void {
    // A moved message has a new UID. When the server said which, it is kept;
    // when it did not, the old one is forgotten rather than left to mislead.
    const known = at.uid !== undefined && at.uid > 0 && Boolean(at.uidValidity);
    const result = this.db.prepare('UPDATE seen SET folder = ?, in_spam = ?, uid = ?, uid_validity = ? WHERE dedup_key = ?')
      .run(folder.slice(0, 500), inSpam ? 1 : 0, known ? at.uid! : null, known ? at.uidValidity! : null, dedupKey);
    if (Number(result.changes) > 0) this.store.meta.bumpMailRevision();
  }

  /**
   * Where a message is in its folder, when that is known (see MailRecord.uid).
   *
   * Asked for on its own rather than carried on MailRow: a row is what the
   * page and MCP clients are sent, and this is of use to neither.
   */
  placeOf(dedupKey: string): { uid: number; uidValidity: string } | undefined {
    const raw = this.db.prepare('SELECT uid, uid_validity FROM seen WHERE dedup_key = ?')
      .get(dedupKey) as Record<string, unknown> | undefined;
    const uid = raw?.['uid'];
    const uidValidity = raw?.['uid_validity'];
    return typeof uid === 'number' && uid > 0 && typeof uidValidity === 'string' && uidValidity
      ? { uid, uidValidity } : undefined;
  }

  /**
   * Note where a message was found, so the next time it is opened it is
   * fetched and not searched for. Nothing the page shows changes, so nothing
   * is announced; returns whether anything was written.
   */
  rememberUid(dedupKey: string, folder: string, uid: number, uidValidity: string): boolean {
    if (!(uid > 0) || !uidValidity) return false;
    return Number(this.db.prepare(
      `UPDATE seen SET uid = ?, uid_validity = ?
       WHERE dedup_key = ? AND folder IS ? AND (uid IS NOT ? OR uid_validity IS NOT ?)`,
    ).run(uid, uidValidity, dedupKey, folder, uid, uidValidity).changes) > 0;
  }
}
