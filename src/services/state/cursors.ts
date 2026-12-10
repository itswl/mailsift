/** UID cursors: where each folder was read to, and the backfill walk.
 *
 * One group's slice of the old StateStore (services/state.ts); the facade
 * there delegates to this class, and sibling groups are reached through
 * `this.store.<group>`.
 */
import { now, toRow } from './shared.js';
import type { DatabaseSync } from './shared.js';
import type { MailRow, CursorRow } from './types.js';
import type { StateStore } from '../state.js';

export class CursorsStore {
  constructor(private readonly db: DatabaseSync, private readonly store: StateStore) {}

  getCursor(account: string, folder: string): { uidValidity: string; lastUid: number } | undefined {
    const row = this.db
      .prepare('SELECT uid_validity, last_uid FROM cursors WHERE account = ? AND folder = ?')
      .get(account, folder) as Record<string, unknown> | undefined;
    return row
      ? { uidValidity: String(row['uid_validity']), lastUid: Number(row['last_uid']) }
      : undefined;
  }

  saveCursor(account: string, folder: string, uidValidity: string, lastUid: number): void {
    this.db
      .prepare(
        `INSERT INTO cursors (account, folder, uid_validity, last_uid, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(account, folder) DO UPDATE SET
           uid_validity = excluded.uid_validity,
           last_uid = excluded.last_uid,
           updated_at = excluded.updated_at`,
      )
      .run(account, folder, uidValidity, lastUid, now());
  }

  /**
   * Move a cursor forward. Unlike saveCursor it never rewinds within the same
   * UIDVALIDITY: a wake-up fetch and a scheduled poll can commit the same
   * folder in either order, and the later one may have seen fewer messages.
   */
  advanceCursor(account: string, folder: string, uidValidity: string, lastUid: number): void {
    this.db
      .prepare(
        `INSERT INTO cursors (account, folder, uid_validity, last_uid, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(account, folder) DO UPDATE SET
           last_uid = CASE WHEN cursors.uid_validity = excluded.uid_validity
                           THEN MAX(cursors.last_uid, excluded.last_uid)
                           ELSE excluded.last_uid END,
           uid_validity = excluded.uid_validity,
           updated_at = excluded.updated_at`,
      )
      .run(account, folder, uidValidity, lastUid, now());
  }

  /**
   * Fallback messages still waiting in the digest and without an active push
   * retry. The digest join is the delivery boundary: messages already sent or
   * removed from the queue are never reconsidered.
   */
  fallbackDigestRows(): MailRow[] {
    const rows = this.db.prepare(
      `SELECT s.* FROM seen s
       JOIN digest_queue d ON d.dedup_key = s.dedup_key
       LEFT JOIN notification_outbox n
         ON n.notification_key = s.dedup_key AND n.delivered_at IS NULL
       WHERE s.decided_by = 'fallback' AND s.snippet IS NOT NULL
         AND n.notification_key IS NULL
       ORDER BY d.created_at`,
    ).all() as Array<Record<string, unknown>>;
    return rows.map(toRow);
  }

  /**
   * Every folder cursor, newest write first.
   *
   * Answers how far each folder has been processed, which is the first thing
   * to look at when a mailbox seems to be lagging.
   */
  listCursors(): CursorRow[] {
    return (
      this.db
        .prepare('SELECT account, folder, uid_validity, last_uid, updated_at FROM cursors ORDER BY updated_at DESC')
        .all() as Array<Record<string, unknown>>
    ).map((row) => ({
      account: String(row['account']),
      folder: String(row['folder']),
      uidValidity: String(row['uid_validity']),
      lastUid: Number(row['last_uid']),
      updatedAt: String(row['updated_at']),
    }));
  }

  clearCursors(account?: string): number {
    const result = account
      ? this.db.prepare('DELETE FROM cursors WHERE account = ?').run(account)
      : this.db.prepare('DELETE FROM cursors').run();
    return Number(result.changes);
  }

  // ---- Deduplication ----
}
