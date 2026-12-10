/** Notifications out, dead letters, feedback, and the digest queue.
 *
 * One group's slice of the old StateStore (services/state.ts); the facade
 * there delegates to this class, and sibling groups are reached through
 * `this.store.<group>`.
 */
import { getLogger } from '../../logger.js';
const log = getLogger('state');

import { now, notificationRetryDelayMs, HELD_FOR_SNOOZE, HELD_FOR_LATER } from './shared.js';
import type { DatabaseSync } from './shared.js';
import type { DeadLetterRow, NotificationOutboxRow } from './types.js';
import type { MailMessage } from '../../imap/message.js';
import type { TriageResult } from '../triage.js';
import type { StateStore } from '../state.js';

export class OutboxStore {
  constructor(private readonly db: DatabaseSync, private readonly store: StateStore) {}

  recordDeadLetter(input: {
    account: string; folder: string; uidValidity: string; uid: number;
    messageId: string; subject: string; reason: string;
  }): void {
    const deadKey = `${input.account}|${input.folder}|${input.uidValidity}|${input.uid}`;
    this.db.prepare(
      `INSERT OR IGNORE INTO dead_letter
       (dead_key, account, folder, uid_validity, uid, message_id, subject, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      deadKey, input.account, input.folder, input.uidValidity, input.uid,
      input.messageId || null, input.subject || null, input.reason, now(),
    );
  }

  listDeadLetters(limit = 50): DeadLetterRow[] {
    const rows = this.db.prepare(
      `SELECT dead_key, account, folder, uid_validity, uid, message_id, subject, reason, created_at
       FROM dead_letter ORDER BY created_at DESC LIMIT ?`,
    ).all(Math.max(1, Math.min(limit, 200))) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      deadKey: String(row['dead_key']),
      account: String(row['account']),
      folder: String(row['folder']),
      uidValidity: String(row['uid_validity']),
      uid: Number(row['uid']),
      messageId: (row['message_id'] as string) ?? null,
      subject: (row['subject'] as string) ?? null,
      reason: String(row['reason']),
      createdAt: String(row['created_at']),
    }));
  }

  retryDeadLetter(deadKey: string): boolean {
    const row = this.db.prepare(
      `SELECT account, folder, uid_validity, uid FROM dead_letter WHERE dead_key = ?`,
    ).get(deadKey) as Record<string, unknown> | undefined;
    if (!row) return false;

    const account = String(row['account']);
    const folder = String(row['folder']);
    const uidValidity = String(row['uid_validity']);
    const uid = Number(row['uid']);
    const cursor = this.store.cursors.getCursor(account, folder);
    if (cursor && cursor.uidValidity === uidValidity && cursor.lastUid >= uid) {
      this.store.cursors.saveCursor(account, folder, uidValidity, Math.max(0, uid - 1));
    }
    this.db.prepare('DELETE FROM dead_letter WHERE dead_key = ?').run(deadKey);
    return true;
  }

  enqueueNotification(notificationKey: string, message: MailMessage, result: TriageResult): void {
    this.db.prepare(
      `INSERT OR IGNORE INTO notification_outbox
       (notification_key, payload, next_attempt_at, created_at) VALUES (?, ?, ?, ?)`,
    ).run(notificationKey, JSON.stringify({ message, result }), now(), now());
  }

  pendingNotifications(limit = 50, readyOnly = false): NotificationOutboxRow[] {
    const boundedLimit = Math.max(1, Math.min(limit, 200));
    const rows = readyOnly
      ? this.db.prepare(
        `SELECT notification_key, payload, attempts, last_error, next_attempt_at, created_at
         FROM notification_outbox
         WHERE delivered_at IS NULL AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
         ORDER BY created_at LIMIT ?`,
      ).all(now(), boundedLimit)
      : this.db.prepare(
        `SELECT notification_key, payload, attempts, last_error, next_attempt_at, created_at
         FROM notification_outbox WHERE delivered_at IS NULL ORDER BY created_at LIMIT ?`,
      ).all(boundedLimit);
    const out: NotificationOutboxRow[] = [];
    for (const row of rows) {
      try {
        const payload = JSON.parse(String(row['payload'])) as { message: MailMessage; result: TriageResult };
        // Valid JSON of the wrong shape would otherwise reach every caller and
        // throw there instead of being skipped here.
        if (!payload?.message?.account || !payload?.result?.importance) {
          log.error(`Notification outbox record ${String(row['notification_key'])} has an unexpected shape`);
          continue;
        }
        out.push({
          notificationKey: String(row['notification_key']),
          message: payload.message,
          result: payload.result,
          attempts: Number(row['attempts']),
          lastError: (row['last_error'] as string) ?? null,
          nextAttemptAt: (row['next_attempt_at'] as string) ?? null,
          createdAt: String(row['created_at']),
        });
      } catch {
        log.error(`Notification outbox record ${String(row['notification_key'])} is corrupt`);
      }
    }
    return out;
  }

  /**
   * The latest notifications with how their delivery stands, newest first:
   * delivered, waiting to be retried, or held for a message put off. For the
   * settings page's log; the payload is read as pendingNotifications reads it.
   */
  recentNotifications(limit = 100): Array<NotificationOutboxRow & { deliveredAt: string | null }> {
    const rows = this.db.prepare(
      `SELECT notification_key, payload, attempts, last_error, next_attempt_at, created_at, delivered_at
       FROM notification_outbox ORDER BY COALESCE(delivered_at, created_at) DESC LIMIT ?`,
    ).all(Math.max(1, Math.min(limit, 500)));
    const out: Array<NotificationOutboxRow & { deliveredAt: string | null }> = [];
    for (const row of rows) {
      try {
        const payload = JSON.parse(String(row['payload'])) as { message: MailMessage; result: TriageResult };
        if (!payload?.message?.account || !payload?.result?.importance) continue;
        out.push({
          notificationKey: String(row['notification_key']),
          message: payload.message,
          result: payload.result,
          attempts: Number(row['attempts']),
          lastError: (row['last_error'] as string) ?? null,
          nextAttemptAt: (row['next_attempt_at'] as string) ?? null,
          createdAt: String(row['created_at']),
          deliveredAt: (row['delivered_at'] as string) ?? null,
        });
      } catch {
        // A corrupt row is not the page's problem to show; the pending reader has said so.
      }
    }
    return out;
  }

  markNotificationDelivered(notificationKey: string): void {
    const row = this.db.prepare(
      'SELECT payload FROM notification_outbox WHERE notification_key = ?',
    ).get(notificationKey) as Record<string, unknown> | undefined;
    let payload = row ? String(row['payload']) : undefined;
    if (payload) {
      try {
        const parsed = JSON.parse(payload) as {
          result?: { sensitiveVerification?: boolean; verificationCode?: string };
        };
        if (parsed.result?.sensitiveVerification && parsed.result.verificationCode) {
          delete parsed.result.verificationCode;
          payload = JSON.stringify(parsed);
        }
      } catch {
        // Delivery state must still be recorded if an older or corrupt payload cannot be parsed.
      }
    }
    if (payload !== undefined) {
      this.db.prepare(
        'UPDATE notification_outbox SET delivered_at = ?, last_error = NULL, next_attempt_at = NULL, payload = ? WHERE notification_key = ?',
      ).run(now(), payload, notificationKey);
    } else {
      this.db.prepare(
        'UPDATE notification_outbox SET delivered_at = ?, last_error = NULL, next_attempt_at = NULL WHERE notification_key = ?',
      ).run(now(), notificationKey);
    }
    // Delivered is notified, however late: on a retry, or when a held one's
    // time came. The row says so, for the queue, the "notified" mark and the
    // feedback asked about it, as it does for one delivered at once.
    this.db.prepare('UPDATE seen SET pushed = 1 WHERE dedup_key = ? AND pushed = 0').run(notificationKey);
  }

  /**
   * A notification owed for a message the owner dealt with before it could
   * go, in the page, through MCP or by answering it elsewhere: it is not
   * sent, its digest line goes with it, and the message is marked withheld,
   * so that putting it back returns it to the queue as a notified message
   * would. Who dealt with it makes no difference to that.
   */
  withholdNotification(notificationKey: string): void {
    this.db.prepare('DELETE FROM notification_outbox WHERE notification_key = ? AND delivered_at IS NULL').run(notificationKey);
    this.db.prepare('DELETE FROM digest_queue WHERE dedup_key = ?').run(notificationKey);
    this.db.prepare('UPDATE seen SET withheld = 1 WHERE dedup_key = ? AND withheld = 0').run(notificationKey);
  }

  /**
   * Forget an entry no output will ever accept.
   *
   * A declined notification is not a failed one: leaving it pending would grow
   * a backlog that never drains, and prune() only removes delivered rows.
   */
  dropNotification(notificationKey: string): void {
    this.db.prepare('DELETE FROM notification_outbox WHERE notification_key = ?').run(notificationKey);
  }

  markNotificationFailed(notificationKey: string, error: unknown): void {
    const row = this.db.prepare(
      'SELECT attempts FROM notification_outbox WHERE notification_key = ?',
    ).get(notificationKey) as Record<string, unknown> | undefined;
    if (!row) return;
    const attempts = Number(row['attempts'] ?? 0) + 1;
    const nextAttemptAt = new Date(Date.now() + notificationRetryDelayMs(attempts)).toISOString();
    this.db.prepare(
      `UPDATE notification_outbox SET attempts = ?, last_error = ?, next_attempt_at = ?
       WHERE notification_key = ?`,
    ).run(attempts, String(error).slice(0, 500), nextAttemptAt, notificationKey);
  }

  /** Hold a notification until a time, without counting an attempt: the owner put its message off until then. */
  deferNotification(notificationKey: string, until: string): void {
    this.db.prepare(
      'UPDATE notification_outbox SET next_attempt_at = ? WHERE notification_key = ? AND delivered_at IS NULL',
    ).run(until, notificationKey);
  }

  /**
   * Notifications not yet delivered, leaving out those held for a message the
   * owner put off: they wait for the time chosen, and are not a delivery
   * problem (see notificationOutboxHeld).
   */
  notificationOutboxPending(): number {
    const row = this.db.prepare(
      `SELECT COUNT(*) AS n FROM notification_outbox n LEFT JOIN seen s ON s.dedup_key = n.notification_key
       WHERE n.delivered_at IS NULL AND NOT ${HELD_FOR_LATER}`,
    ).get(now()) as Record<string, unknown>;
    return Number(row['n'] ?? 0);
  }

  /** Notifications held until the time the owner put their message off until. */
  notificationOutboxHeld(): number {
    const row = this.db.prepare(
      `SELECT COUNT(*) AS n FROM notification_outbox n LEFT JOIN seen s ON s.dedup_key = n.notification_key
       WHERE n.delivered_at IS NULL AND ${HELD_FOR_SNOOZE}`,
    ).get(now()) as Record<string, unknown>;
    return Number(row['n'] ?? 0);
  }

  /** Notifications waiting out the hold, or for an agent that took their message: the owner is told when its time ends. */
  notificationOutboxWithAgents(): number {
    const row = this.db.prepare(
      `SELECT COUNT(*) AS n FROM notification_outbox n JOIN seen s ON s.dedup_key = n.notification_key
       WHERE n.delivered_at IS NULL AND s.notify_at > ?1 AND s.handled_at IS NULL
         AND NOT COALESCE(s.snoozed_until > ?1, 0)`,
    ).get(now()) as Record<string, unknown>;
    return Number(row['n'] ?? 0);
  }

  notificationOutboxDelayed(): number {
    const at = now();
    const row = this.db.prepare(
      `SELECT COUNT(*) AS n FROM notification_outbox n LEFT JOIN seen s ON s.dedup_key = n.notification_key
       WHERE n.delivered_at IS NULL AND n.next_attempt_at > ?1 AND NOT ${HELD_FOR_LATER}`,
    ).get(at) as Record<string, unknown>;
    return Number(row['n'] ?? 0);
  }

  queueDigest(dedupKey: string, payload: unknown): void {
    this.db
      .prepare('INSERT OR IGNORE INTO digest_queue (dedup_key, payload, created_at) VALUES (?, ?, ?)')
      .run(dedupKey, JSON.stringify(payload), now());
  }

  /** Replace an existing digest payload while preserving its place in the queue. */
  upsertDigest(dedupKey: string, payload: unknown): void {
    this.db.prepare(
      `INSERT INTO digest_queue (dedup_key, payload, created_at) VALUES (?, ?, ?)
       ON CONFLICT(dedup_key) DO UPDATE SET payload = excluded.payload`,
    ).run(dedupKey, JSON.stringify(payload), now());
  }

  /** Keep what a sent digest listed, so the page can still show it once the queue is cleared. */
  recordDigestLog(sentAt: string, entries: Array<{ dedupKey: string; payload: unknown }>): void {
    const items = entries.map((entry) => ({ ...(entry.payload as Record<string, unknown>), key: entry.dedupKey }));
    this.db.prepare('INSERT INTO digest_log (sent_at, items) VALUES (?, ?)').run(sentAt, JSON.stringify(items));
  }

  /** The most recent sent digest, or undefined when none is kept. */
  lastDigestLog(): { sentAt: string; items: Array<Record<string, unknown>> } | undefined {
    const row = this.db.prepare('SELECT sent_at, items FROM digest_log ORDER BY id DESC LIMIT 1').get() as
      | Record<string, unknown>
      | undefined;
    if (!row) return undefined;
    try {
      const items = JSON.parse(String(row['items'])) as unknown;
      return Array.isArray(items) ? { sentAt: String(row['sent_at']), items: items as Array<Record<string, unknown>> } : undefined;
    } catch {
      return undefined;
    }
  }

  digestPending(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM digest_queue').get() as Record<string, unknown>;
    return Number(row['n'] ?? 0);
  }

  peekDigestEntries(): Array<{ dedupKey: string; payload: unknown }> {
    const rows = this.db
      .prepare('SELECT dedup_key, payload FROM digest_queue ORDER BY created_at')
      .all() as Array<Record<string, unknown>>;
    const items: Array<{ dedupKey: string; payload: unknown }> = [];
    for (const row of rows) {
      try {
        items.push({ dedupKey: String(row['dedup_key']), payload: JSON.parse(String(row['payload'])) });
      } catch {
        log.warn('A corrupt digest queue record was skipped.');
      }
    }
    return items;
  }

  peekDigest(): unknown[] {
    return this.peekDigestEntries().map((entry) => entry.payload);
  }

  clearDigest(dedupKeys?: string[]): void {
    if (!dedupKeys?.length) {
      this.db.exec('DELETE FROM digest_queue');
      return;
    }
    const remove = this.db.prepare('DELETE FROM digest_queue WHERE dedup_key = ?');
    for (const key of dedupKeys) remove.run(key);
  }

  drainDigest(): unknown[] {
    const items = this.peekDigest();
    this.clearDigest();
    return items;
  }

  // ---- meta ----
}
