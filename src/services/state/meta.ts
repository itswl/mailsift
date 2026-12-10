/** Key-value state and the change counters the live page polls.
 *
 * One group's slice of the old StateStore (services/state.ts); the facade
 * there delegates to this class, and sibling groups are reached through
 * `this.store.<group>`.
 */
import { MAIL_REVISION_KEY, SIGNATURE_WINDOW_DAYS } from './shared.js';
import type { DatabaseSync } from './shared.js';
import type { StateStore } from '../state.js';

export class MetaStore {
  constructor(private readonly db: DatabaseSync, private readonly store: StateStore) {}

  bumpMailRevision(): void {
    this.db.prepare(
      `INSERT INTO meta (key, value) VALUES (?, '1')
       ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`,
    ).run(MAIL_REVISION_KEY);
  }

  // ---- Change tracking, for the live page and the push dispatcher ----

  /**
   * A counter SQLite moves whenever another connection commits.
   *
   * Reading it costs nothing, so a watcher can ask once a second and do real
   * work only when the number moved. Writes made through this same handle do
   * not move it, which is why each watcher keeps a handle of its own.
   */
  dataVersion(): number {
    const row = this.db.prepare('PRAGMA data_version').get() as Record<string, unknown> | undefined;
    return Number(row?.['data_version'] ?? 0);
  }

  /**
   * Two short strings that change when the page would draw something else.
   *
   * `mail` covers the list, the queue and the digest: a row added, judged,
   * notified, handled, moved, put off or come back from being put off (those
   * last three through the revision), a digest queued or sent. `poll` covers the
   * status line: the heartbeat, a mailbox starting or ceasing to fail, the
   * outbox. A commit that touches neither (an audit entry, a cursor) leaves
   * both alone, so the page is not told to redraw for nothing.
   *
   * The scan is bounded to recent rows, on a cutoff that only moves at
   * midnight, so it stays cheap on a large table and a row ageing out does not
   * read as a change more than once a day.
   */
  changeSignature(): { mail: string; poll: string } {
    const cutoff = new Date(Date.now() - SIGNATURE_WINDOW_DAYS * 86_400_000);
    cutoff.setUTCHours(0, 0, 0, 0);
    const rows = this.db.prepare(
      `SELECT COUNT(*) AS n, MAX(created_at) AS latest, COUNT(importance) AS judged,
              COALESCE(SUM(CASE importance WHEN 'critical' THEN 3 WHEN 'warning' THEN 2 ELSE 1 END), 0) AS weight,
              COALESCE(SUM(pushed), 0) AS pushed, COALESCE(SUM(in_spam), 0) AS spam,
              COUNT(handled_at) AS handled, MAX(handled_at) AS handled_latest
       FROM seen WHERE created_at >= ?`,
    ).get(cutoff.toISOString()) as Record<string, unknown>;
    const queue = this.db.prepare(
      'SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(payload)), 0) AS size FROM digest_queue',
    ).get() as Record<string, unknown>;
    const sent = this.db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM digest_log').get() as Record<string, unknown>;
    const mail = [
      rows['n'], rows['latest'] ?? '', rows['judged'], rows['weight'], rows['pushed'], rows['spam'],
      rows['handled'], rows['handled_latest'] ?? '', this.getMeta(MAIL_REVISION_KEY) ?? '0',
      queue['n'], queue['size'], sent['id'],
    ].join('|');

    const failing = this.listMeta('account_fail_count:').map((entry) => `${entry.key}=${entry.value}`).join(',');
    const poll = [this.getMeta('last_poll_at') ?? '', failing, this.store.outbox.notificationOutboxPending()].join('|');
    return { mail, poll };
  }

  getMeta(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
      | Record<string, unknown>
      | undefined;
    return row ? String(row['value']) : undefined;
  }

  /** Every meta row under a prefix, for keys that are grouped rather than single. */
  listMeta(prefix: string): Array<{ key: string; value: string }> {
    return (
      this.db
        .prepare("SELECT key, value FROM meta WHERE key LIKE ? || '%' AND value != '' ORDER BY key")
        .all(prefix) as Array<Record<string, unknown>>
    ).map((row) => ({ key: String(row['key']), value: String(row['value']) }));
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  /** Remove a meta value outright, for a setting that is gone rather than set to nothing. */
  deleteMeta(key: string): void {
    this.db.prepare('DELETE FROM meta WHERE key = ?').run(key);
  }

  /**
   * Change a meta value only if it still holds what the caller last read.
   *
   * `expected` undefined means "only if the key is absent". True is returned
   * to the one caller whose write went in, so two processes racing for the
   * same step (minting a key pair, claiming a batch of rows) cannot both
   * believe they won. Swapping a value for itself changes nothing and wins
   * nothing.
   */
  casMeta(key: string, expected: string | undefined, next: string): boolean {
    if (expected === undefined) {
      return Number(this.db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)').run(key, next).changes) > 0;
    }
    if (expected === next) return false;
    return Number(
      this.db.prepare('UPDATE meta SET value = ? WHERE key = ? AND value = ?').run(next, key, expected).changes,
    ) > 0;
  }

  /** Several keys in one statement, so they are written together or not at all. */
  setMetas(entries: Array<[string, string]>): void {
    if (entries.length === 0) return;
    this.db
      .prepare(
        `INSERT INTO meta (key, value) VALUES ${entries.map(() => '(?, ?)').join(', ')}
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(...entries.flat());
  }
}
