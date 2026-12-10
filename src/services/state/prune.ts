/** Retention: one transaction that removes what is older than its keep-by.
 *
 * One group's slice of the old StateStore (services/state.ts); the facade
 * there delegates to this class, and sibling groups are reached through
 * `this.store.<group>`.
 */
import { getLogger } from '../../logger.js';
const log = getLogger('state');

import { LEDGER_ANCHOR_KEY, ATTENTION_WINDOW_DAYS } from './shared.js';
import type { DatabaseSync } from './shared.js';
import type { StateStore } from '../state.js';

export class PruneStore {
  constructor(private readonly db: DatabaseSync, private readonly store: StateStore) {}

  prune(keepDays = 90): number {
    // One transaction: a crash halfway through the deletes must not leave a
    // half-pruned database (some tables cleaned, their neighbours not).
    return this.store.transaction(() => this.pruneTx(keepDays));
  }

  private pruneTx(keepDays: number): number {
    const cutoff = new Date(Date.now() - keepDays * 86_400_000).toISOString();
    // A code past its hour is worthless to everyone, including whoever later
    // reads this database: blank it wherever the row itself is kept longer
    // (a snoozed or taken message), instead of keeping it to retention.
    this.db.prepare('UPDATE seen SET verification_code = NULL, code_expires_at = NULL WHERE code_expires_at IS NOT NULL AND code_expires_at <= ?')
      .run(new Date().toISOString());
    // A reminder may be asked for up to a year ahead, further than the rows
    // are kept. Its row stays until the reminder has come and its time in the
    // queue is over, or the owner would be promised a reminder that never comes.
    const reminded = new Date(Date.now() - ATTENTION_WINDOW_DAYS * 86_400_000).toISOString();
    const seen = Number(this.db.prepare(
      'DELETE FROM seen WHERE created_at < ? AND (snoozed_until IS NULL OR snoozed_until < ?)',
    ).run(cutoff, reminded).changes);
    const dead = Number(this.db.prepare('DELETE FROM dead_letter WHERE created_at < ?').run(cutoff).changes);
    const outbox = Number(this.db.prepare(
      'DELETE FROM notification_outbox WHERE delivered_at IS NOT NULL AND delivered_at < ?',
    ).run(cutoff).changes);
    const mcpAudit = Number(this.db.prepare('DELETE FROM mcp_audit WHERE created_at < ?').run(cutoff).changes);
    this.db.prepare('DELETE FROM owner_filed WHERE created_at < ?').run(cutoff);
    const mailActions = Number(this.db.prepare('DELETE FROM mail_actions WHERE created_at < ?').run(cutoff).changes);
    // What agents did and asked goes with the mail it was about. A proposal still waiting is kept until it is decided.
    // The chain's anchor moves to the newest row going: verification resumes
    // from it, and the log line carries the same hash out of the database, so
    // deleting the anchor row and the meta together still meets a witness.
    const anchor = this.db.prepare(
      'SELECT hash FROM ledger WHERE at < ? AND hash IS NOT NULL ORDER BY id DESC LIMIT 1',
    ).get(cutoff) as Record<string, unknown> | undefined;
    if (typeof anchor?.['hash'] === 'string' && anchor['hash']) {
      this.store.meta.setMeta(LEDGER_ANCHOR_KEY, anchor['hash']);
      log.info(`ledger pruned up to its row hash ${anchor['hash']}`);
    }
    this.db.prepare('DELETE FROM ledger WHERE at < ?').run(cutoff);
    this.db.prepare(`DELETE FROM proposals WHERE created_at < ? AND status != 'pending'`).run(cutoff);
    const digests = Number(this.db.prepare('DELETE FROM digest_log WHERE sent_at < ?').run(cutoff).changes);
    // The owner's own mail goes with the same retention, counted from the day
    // it was sent (a first look back stores a month of it at once), or from
    // the day it was stored when that is earlier, so a date in the future
    // does not keep a row for ever.
    const sent = Number(this.db.prepare(
      'DELETE FROM sent_mail WHERE MIN(COALESCE(mail_date, created_at), created_at) < ?',
    ).run(cutoff).changes);
    return seen + dead + outbox + mcpAudit + mailActions + digests + sent;
  }
}
