/** The stored mail itself: dedup, verdicts, the queue, queries and threads.
 *
 * One group's slice of the old StateStore (services/state.ts); the facade
 * there delegates to this class, and sibling groups are reached through
 * `this.store.<group>`.
 */
import { VERIFICATION_SUMMARY_PREFIX } from '../../imap/message.js';
import { now, toRow, likeEscape, contactMatches, weightOf, doneListDays, REJUDGED_KEY, SNOOZE_CHECKED_KEY, ATTENTION_SINCE_KEY, ATTENTION_WINDOW_DAYS, FRESH_WAKE_MARK_MS, MAX_REJUDGED, SIGN_IN_LINK_SUMMARY_PREFIX, CONTACT_SCAN_ROWS, MAX_CONTACTS, PERSONAL_CATEGORIES, BULK_CATEGORIES, AUTOMATED_LOCAL, OWN_COPY, ROW_COLUMNS } from './shared.js';
import type { DatabaseSync } from './shared.js';
import type { MailRecord, MailRow, QueryOptions, MailThread, Contact, MailActionAudit, FeedbackLabel, RowCursor } from './types.js';
import type { StateStore } from '../state.js';

export class MailStore {
  constructor(private readonly db: DatabaseSync, private readonly store: StateStore) {}

  /** Read only. Marking waits until the message is fully processed. */
  isSeen(dedupKey: string): boolean {
    return this.db.prepare('SELECT 1 FROM seen WHERE dedup_key = ?').get(dedupKey) !== undefined;
  }

  /**
   * A message mailsift never stored that the owner moved by hand (into spam,
   * out of it, to the inbox or to any folder) from a folder listed live: the
   * owner has dealt with it, so where it lands it is not new mail, and the
   * poll does not judge, notify, queue or digest it. Kept as long as the rest.
   */
  fileByOwner(dedupKey: string, account: string): void {
    this.db.prepare('INSERT OR IGNORE INTO owner_filed (dedup_key, account, created_at) VALUES (?, ?, ?)')
      .run(dedupKey.slice(0, 1400), account.slice(0, 320), now());
  }

  /** Whether the owner filed this message by hand (see fileByOwner). */
  filedByOwner(dedupKey: string): boolean {
    return this.db.prepare('SELECT 1 FROM owner_filed WHERE dedup_key = ?').get(dedupKey) !== undefined;
  }

  markSeen(dedupKey: string, account: string, subject: string): boolean {
    const result = this.db
      .prepare('INSERT OR IGNORE INTO seen (dedup_key, account, subject, created_at) VALUES (?, ?, ?, ?)')
      .run(dedupKey, account, subject.slice(0, 300), now());
    return Number(result.changes) > 0;
  }

  recordOutcome(dedupKey: string, importance: string, pushed: boolean, fields: MailRecord = {}): void {
    // The verdict, its before-read and the re-judged note are one transaction:
    // a crash between the update and the note would lose or double the count
    // the notification dispatcher relies on.
    this.store.transaction(() => this.recordOutcomeTx(dedupKey, importance, pushed, fields));
  }

  private recordOutcomeTx(dedupKey: string, importance: string, pushed: boolean, fields: MailRecord): void {
    const before = this.db.prepare('SELECT importance, pushed FROM seen WHERE dedup_key = ?').get(dedupKey) as
      | Record<string, unknown>
      | undefined;
    this.db
      .prepare(
        `UPDATE seen SET importance = ?, pushed = ?, message_id = ?, thread_key = ?, account_label = ?,
           sender = ?, sender_name = ?, folder = ?, in_spam = ?, category = ?,
           summary = ?, reason = ?, deadline = ?, decided_by = ?, mail_date = ?, snippet = ?, attachments_json = ?,
           verification_code = ?, code_expires_at = ?, uid = COALESCE(?, uid), uid_validity = COALESCE(?, uid_validity)
         WHERE dedup_key = ?`,
      )
      .run(
        importance, pushed ? 1 : 0,
        fields.messageId ?? null, fields.threadKey ?? null, fields.accountLabel ?? null,
        fields.sender ?? null, fields.senderName ?? null,
        fields.folder ?? null, fields.inSpam ? 1 : 0, fields.category ?? null,
        fields.summary ?? null, fields.reason ?? null, fields.deadline ?? null,
        fields.decidedBy ?? null, fields.mailDate ?? null, fields.snippet ?? null,
        fields.attachmentManifest ? JSON.stringify(fields.attachmentManifest) : null,
        fields.verificationCode ?? null,
        fields.codeExpiresAt ?? null,
        // A second verdict is made from the stored row and knows no UID; what the poll recorded stays.
        fields.uid && fields.uid > 0 && fields.uidValidity ? fields.uid : null,
        fields.uid && fields.uid > 0 && fields.uidValidity ? fields.uidValidity : null,
        dedupKey,
      );
    // A second verdict for a row that already had one. Its counts may be the
    // same as before, so the page is told through the revision, and a verdict
    // that now matters more is left for the notification dispatcher.
    if (before?.['importance']) {
      this.store.meta.bumpMailRevision();
      if (before['importance'] !== importance || Boolean(before['pushed']) !== pushed) this.noteRejudged(dedupKey);
    }
  }

  /** Append one key to the re-judged list, in one statement so no reader can interleave. */
  private noteRejudged(dedupKey: string): void {
    this.db.prepare(
      `INSERT INTO meta (key, value) VALUES (?, json_array(?))
       ON CONFLICT(key) DO UPDATE SET value = CASE
         WHEN NOT json_valid(value) THEN json_array(?)
         WHEN json_array_length(value) >= ? THEN value
         ELSE json_insert(value, '$[#]', ?) END`,
    ).run(REJUDGED_KEY, dedupKey, dedupKey, MAX_REJUDGED, dedupKey);
  }

  /** Count records marked without a triage result; normally zero. */
  countUndispatched(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM seen WHERE importance IS NULL').get() as
      | Record<string, unknown>
      | undefined;
    return Number(row?.['n'] ?? 0);
  }

  dropUndispatched(): number {
    return Number(this.db.prepare('DELETE FROM seen WHERE importance IS NULL').run().changes);
  }

  queryMail(options: QueryOptions = {}): MailRow[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (options.sinceHours !== undefined) {
      clauses.push('created_at >= ?');
      params.push(new Date(Date.now() - options.sinceHours * 3_600_000).toISOString());
    }
    if (options.importance) {
      clauses.push('importance = ?');
      params.push(options.importance);
    }
    // Exact match: categories are a fixed vocabulary, so a filter must not
    // behave like the substring search that `search` provides.
    if (options.category) {
      clauses.push('category = ?');
      params.push(options.category);
    }
    if (options.spamOnly) clauses.push('in_spam = 1');
    if (options.pushedOnly) clauses.push('pushed = 1');
    // A verification message without a stored code still belongs here: one
    // filed before codes were kept, or one whose code could not be extracted,
    // which is the one most worth opening.
    if (options.codesOnly) {
      clauses.push("((verification_code IS NOT NULL AND verification_code != '') OR summary LIKE ?)");
      params.push(`${VERIFICATION_SUMMARY_PREFIX}%`);
    }
    if (options.account) {
      clauses.push('(account = ? OR account_label = ?)');
      params.push(options.account, options.account);
    }
    if (options.search) {
      // The words as they were typed, % and _ included, in what a person reads of a message: its subject,
      // sender, judgement, preview and the names and types of its files. Not the fields that only hold
      // mailsift's own bookkeeping: a thread's key starts with the mailbox's address, and the attachment
      // list's own field names are in every message that has one, so a search for either named everything.
      // A Message-ID is the sender's machine text: it is matched whole, with or without its angle brackets.
      const pattern = `%${likeEscape(options.search)}%`;
      const like = (column: string): string => `${column} LIKE ? ESCAPE '\\'`;
      const id = options.search.trim();
      clauses.push(
        `(${['subject', 'sender', 'sender_name', 'reason', 'category', 'summary', 'snippet'].map(like).join(' OR ')} `
          + 'OR message_id = ? OR message_id = ? '
          + "OR EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(attachments_json) THEN attachments_json END, '$.items') "
          + `WHERE ${like("json_extract(value, '$.filename')")} OR ${like("json_extract(value, '$.contentType')")}))`,
      );
      params.push(...Array<string>(7).fill(pattern), id, id.startsWith('<') ? id : `<${id}>`, pattern, pattern);
    }
    if (options.beforeCreatedAt) {
      if (options.beforeDedupKey) {
        clauses.push('(created_at < ? OR (created_at = ? AND dedup_key < ?))');
        params.push(options.beforeCreatedAt, options.beforeCreatedAt, options.beforeDedupKey);
      } else {
        clauses.push('created_at < ?');
        params.push(options.beforeCreatedAt);
      }
    }

    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(Math.max(1, Math.min(options.limit ?? 50, 200)));

    return (
      this.db
        .prepare(`SELECT ${ROW_COLUMNS.join(', ')} FROM seen ${where} ORDER BY created_at DESC, dedup_key DESC LIMIT ?`)
        .all(...params) as Array<Record<string, unknown>>
    ).map(toRow);
  }

  /**
   * Whether a string has the shape of a record key: an email address, a bar,
   * and the rest. A real Message-ID ("<...>", or a bare one with no bar
   * after an address) never does; a look-alike's does. Decided by shape
   * alone, so that it holds after retention has removed every record of a
   * mailbox, and for a mailbox no longer configured.
   */
  keyShaped(value: string): boolean {
    const text = value.trim();
    if (text.startsWith('<')) return false;
    const bar = text.indexOf('|');
    if (bar <= 0) return false;
    return /^[^\s@<>|]+@[^\s@<>|]+$/.test(text.slice(0, bar));
  }

  /**
   * Every stored record a Message-ID or a key names, with its mailbox. One
   * message can be stored once per mailbox (a forwarded copy, or a message
   * addressed to two of them), and getMail returns only one of those.
   */
  recordsFor(messageId: string): Array<{ dedupKey: string; account: string; by: 'messageId' | 'key' }> {
    // Every record the string names: as a Message-ID (one per mailbox it was
    // stored for), and as a record's own key. A sender can write a Message-ID
    // that spells another record's key, so a string can name both; the caller
    // decides what to do with that rather than this picking one.
    const byKeyAll = (this.db.prepare('SELECT dedup_key, account FROM seen WHERE dedup_key = ?')
      .all(messageId) as Array<Record<string, unknown>>)
      .map((row) => ({ dedupKey: String(row['dedup_key']), account: String(row['account'] ?? ''), by: 'key' as const }));
    // A string shaped like a key is matched as a Message-ID only to show that
    // it is also one, beside the record whose key it is. On its own it names
    // nothing: that record is gone, and the look-alike is not it.
    if (this.keyShaped(messageId) && !byKeyAll.length) return [];
    const byId = (this.db.prepare(
      'SELECT dedup_key, account FROM seen WHERE message_id = ? ORDER BY created_at, dedup_key',
    ).all(messageId) as Array<Record<string, unknown>>)
      .map((row) => ({ dedupKey: String(row['dedup_key']), account: String(row['account'] ?? ''), by: 'messageId' as const }));
    const byKey = byKeyAll.filter((row) => !byId.some((other) => other.dedupKey === row.dedupKey));
    return [...byId, ...byKey];
  }

  /**
   * The stored records of one mailbox for these Message-IDs, by Message-ID:
   * what a folder listed live from that mailbox already knows about. A record
   * is one mailbox's, so a message stored for another mailbox is not one of them.
   */
  storedFor(account: string, messageIds: readonly string[]): Map<string, MailRow> {
    const found = new Map<string, MailRow>();
    const wanted = [...new Set(messageIds.filter((id) => typeof id === 'string' && id.length > 0 && id.length <= 1000))];
    for (let at = 0; at < wanted.length; at += 200) {
      const chunk = wanted.slice(at, at + 200);
      const rows = this.db.prepare(
        `SELECT ${ROW_COLUMNS.join(', ')}, snippet FROM seen WHERE account = ? AND message_id IN (${chunk.map(() => '?').join(', ')})`,
      ).all(account, ...chunk) as Array<Record<string, unknown>>;
      for (const raw of rows) {
        const row = toRow(raw);
        if (row.messageId && !found.has(row.messageId)) found.set(row.messageId, row);
      }
    }
    return found;
  }

  /**
   * The record whose message is at exactly this place in a mailbox: one UID
   * of one folder, in this version of it (its UIDVALIDITY). UIDs are never
   * given to another message there, so this is that message's record,
   * whatever its Message-ID says or whether it has one. Two records that
   * claim one place (left by an older version) are neither believed.
   */
  recordAt(account: string, folder: string, uid: number, uidValidity: string): MailRow | undefined {
    if (!(uid > 0) || !uidValidity) return undefined;
    const rows = this.db.prepare(
      `SELECT ${ROW_COLUMNS.join(', ')}, snippet FROM seen WHERE account = ? AND folder = ? AND uid = ? AND uid_validity = ? LIMIT 2`,
    ).all(account, folder, uid, uidValidity) as Array<Record<string, unknown>>;
    return rows.length === 1 ? toRow(rows[0]!) : undefined;
  }

  getMail(messageId: string): MailRow | undefined {
    const key = this.keyOf(messageId);
    if (key === undefined) return undefined;
    const row = this.db.prepare(`SELECT ${ROW_COLUMNS.join(', ')}, snippet FROM seen WHERE dedup_key = ?`)
      .get(key) as Record<string, unknown> | undefined;
    return row ? toRow(row) : undefined;
  }

  // ---- The "needs you" queue ----

  /**
   * The record a page link, a key or a Message-ID names.
   *
   * A record's key is its own name and is tried first. Failing that, a
   * Message-ID, the first stored copy of it; but never a string shaped like a
   * key (see keyShaped). A sender can write a Message-ID that spells a key,
   * and such a string must not fall through to that look-alike when the
   * record it names is gone.
   */
  keyOf(idOrKey: string): string | undefined {
    const exact = this.db.prepare('SELECT dedup_key FROM seen WHERE dedup_key = ?').get(idOrKey) as Record<string, unknown> | undefined;
    if (exact) return String(exact['dedup_key']);
    if (this.keyShaped(idOrKey)) return undefined;
    const byId = this.db.prepare(
      'SELECT dedup_key FROM seen WHERE message_id = ? ORDER BY created_at, dedup_key LIMIT 1',
    ).get(idOrKey) as Record<string, unknown> | undefined;
    return byId ? String(byId['dedup_key']) : undefined;
  }

  /**
   * Mark a message dealt with, or put it back.
   *
   * This is mailsift's own note about the message, not a mailbox flag: it
   * takes the row out of the queue on every device and changes nothing at the
   * provider. Marking twice keeps the first time.
   */
  /**
   * Done, or not. `bySpam`: it is put in spam, which counts it as done until
   * it is taken out again (see undoSpamDone). Any other change to whether it
   * is done, or to its reminder, is the owner's own, and Not spam leaves it.
   */
  setHandled(
    idOrKey: string, handled: boolean, bySpam = false, by: { actor?: string | undefined; note?: string | undefined } = {},
  ): MailRow | undefined {
    const key = this.keyOf(idOrKey);
    if (key === undefined) return undefined;
    // Putting a message back is the owner's decision that it is still to deal
    // with, and is remembered (kept_at), so that a reply found in Sent later,
    // one written before that decision, does not take it away again.
    // Settled is settled whoever had it: an agent that took it has it no
    // longer, and nobody is waiting to be told of it. Who settled it, and what
    // they said of it, stay on the row for the owner to read.
    const result = handled
      ? this.db.prepare(
        `UPDATE seen SET handled_at = ?, done_by_spam = ?, handled_by = ?, handled_note = ?,
           taken_by = NULL, taken_until = NULL, notify_at = NULL
         WHERE dedup_key = ? AND handled_at IS NULL`,
      ).run(now(), bySpam ? 1 : 0, by.actor ?? null, by.note ? by.note.slice(0, 500) : null, key)
      : this.db.prepare(
        `UPDATE seen SET handled_at = NULL, kept_at = ?, done_by_spam = 0, handled_by = NULL, handled_note = NULL
         WHERE dedup_key = ? AND handled_at IS NOT NULL`,
      ).run(now(), key);
    if (Number(result.changes) > 0) this.store.meta.bumpMailRevision();
    return this.getMail(key);
  }

  /**
   * Taken out of spam: open again if being put in spam is what made it done,
   * and nothing changed it since. One the owner marked done stays done.
   */
  undoSpamDone(dedupKey: string): MailRow | undefined {
    const result = this.db.prepare(
      'UPDATE seen SET handled_at = NULL, kept_at = ?, done_by_spam = 0 WHERE dedup_key = ? AND done_by_spam = 1 AND handled_at IS NOT NULL',
    ).run(now(), dedupKey);
    if (Number(result.changes) > 0) this.store.meta.bumpMailRevision();
    return this.getMail(dedupKey);
  }

  /** When the queue starts; see ATTENTION_SINCE_KEY. Set on first use if an older file lacks it. */
  attentionSince(): string {
    const stored = this.store.meta.getMeta(ATTENTION_SINCE_KEY);
    if (stored) return stored;
    const at = now();
    this.store.meta.casMeta(ATTENTION_SINCE_KEY, undefined, at);
    return this.store.meta.getMeta(ATTENTION_SINCE_KEY) || at;
  }

  /**
   * What belongs in the queue: mail that was notified or judged critical and
   * that nobody has marked handled.
   *
   * A verification code or a sign-in link is not a to-do, it is gone in
   * minutes; mailsift's own health alerts and digests are not mail. Both stay
   * out, as does anything older than the queue itself or than a month. A
   * message the owner asked to be reminded of is out until that time, and
   * in from then on (see queueRule).
   */
  attentionWhere(): { clause: string; params: string[] } {
    const rule = this.queueRule();
    return { clause: `handled_at IS NULL AND ${rule.clause}`, params: rule.params };
  }

  /**
   * What belongs in the queue, whether or not it has been dealt with.
   *
   * A row with a reminder goes by the reminder alone. Before its time it is
   * out, however it was judged. From its time on it is in, however it was
   * judged too, because the owner asked to be reminded of it, and the
   * queue's month is counted from the reminder rather than from the day the
   * message came, which may be long before.
   *
   * Notified means pushed, or withheld: due a notification that was not
   * sent because the owner had already answered the message from another
   * client (see handleAnswered), so that putting it back returns it here.
   *
   * Owed a notification that waits (notify_at still to come) counts too: the
   * hold in which an agent has the first look, or the time an agent that took
   * the message may keep it, is not a reason to hide from the owner mail that
   * is about to be theirs. And a message an agent handed over is in, whatever
   * it was judged, from the moment it was handed over: the agent said it
   * needs the owner.
   *
   * The cases are written as halves of an OR, each bounded by a column of its
   * own, rather than as one CASE: SQLite then reads the first half through the
   * created_at index, the second through the index of reminders and the third
   * through the index of what was handed over, where a CASE would make it read
   * every row kept.
   */
  queueRule(): { clause: string; params: string[] } {
    const at = now();
    const start = this.queueStart(at);
    return {
      clause:
        `((snoozed_until IS NULL
           AND importance IS NOT NULL
           AND (pushed = 1 OR withheld = 1 OR importance = 'critical' OR notify_at > ?)
           AND (verification_code IS NULL OR verification_code = '')
           AND (summary IS NULL OR (summary NOT LIKE ? AND summary NOT LIKE ?))
           AND (decided_by IS NULL OR decided_by NOT IN ('health', 'digest'))
           AND created_at >= ?)
         OR (snoozed_until <= ? AND snoozed_until >= ?)
         OR (handed_at >= ? AND snoozed_until IS NULL))`,
      params: [at, `${VERIFICATION_SUMMARY_PREFIX}%`, `${SIGN_IN_LINK_SUMMARY_PREFIX}%`, start, at, start, start],
    };
  }

  /** The earliest moment a row can count from and still be in the queue: its first day, or a month ago. */
  private queueStart(at: string): string {
    const monthAgo = new Date(Date.parse(at) - ATTENTION_WINDOW_DAYS * 86_400_000).toISOString();
    const since = this.attentionSince();
    return since > monthAgo ? since : monthAgo;
  }

  /**
   * What was dealt with lately, most recently dealt with first.
   *
   * This is the way back for a message marked done. It has left the queue,
   * and the list shows a window of days that the message may be older than,
   * so without this it is on neither. `queued` says whether putting the
   * message back returns it to the queue.
   */
  recentlyHandled(limit = 20): Array<{ row: MailRow; queued: boolean }> {
    const rule = this.queueRule();
    const since = new Date(Date.now() - doneListDays() * 86_400_000).toISOString();
    return (
      this.db.prepare(
        `SELECT ${ROW_COLUMNS.join(', ')}, (CASE WHEN ${rule.clause} THEN 1 ELSE 0 END) AS would_queue
         FROM seen WHERE handled_at IS NOT NULL AND handled_at >= ?
         ORDER BY handled_at DESC, dedup_key DESC LIMIT ?`,
      ).all(...rule.params, since, Math.max(1, Math.min(Math.floor(limit), 100))) as Array<Record<string, unknown>>
    ).map((raw) => ({ row: toRow(raw), queued: Boolean(raw['would_queue']) }));
  }

  /** How many were dealt with lately: all of them, where recentlyHandled lists the most recent. */
  recentlyHandledCount(): number {
    const since = new Date(Date.now() - doneListDays() * 86_400_000).toISOString();
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM seen WHERE handled_at IS NOT NULL AND handled_at >= ?')
      .get(since) as Record<string, unknown> | undefined;
    return Number(row?.['n'] ?? 0);
  }

  /**
   * The queue, newest first: by when each row came into it, which for a
   * message that was put off is when its reminder came, not when it arrived.
   */
  attention(limit = 50): MailRow[] {
    const { clause, params } = this.attentionWhere();
    return (
      this.db.prepare(
        `SELECT ${ROW_COLUMNS.join(', ')} FROM seen WHERE ${clause}
         ORDER BY COALESCE(snoozed_until, handed_at, created_at) DESC, dedup_key DESC LIMIT ?`,
      ).all(...params, Math.max(1, Math.min(Math.floor(limit), 200))) as Array<Record<string, unknown>>
    ).map(toRow);
  }

  /** How long the queue is, which is also the number on the app's badge. */
  attentionCount(): number {
    const { clause, params } = this.attentionWhere();
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM seen WHERE ${clause}`).get(...params) as Record<string, unknown>;
    return Number(row['n'] ?? 0);
  }

  /** Whether one message is in the queue now. */
  inAttention(idOrKey: string): boolean {
    const key = this.keyOf(idOrKey);
    if (key === undefined) return false;
    const { clause, params } = this.attentionWhere();
    return this.db.prepare(`SELECT 1 FROM seen WHERE dedup_key = ? AND ${clause}`).get(key, ...params) !== undefined;
  }

  // ---- Reminders: "not now, remind me then" ----

  /**
   * Put a message off until a time, or with null cancel that.
   *
   * Like handled, this is mailsift's own note and changes nothing at the
   * provider. Asking to be reminded of a message says it is not done, so a
   * message marked done is put back by it; cancelling leaves done alone.
   * `until` is stored as given, which the caller has made an ISO 8601 UTC
   * time; the queue compares it with the clock as text.
   */
  setSnoozed(idOrKey: string, until: string | null): MailRow | undefined {
    const key = this.keyOf(idOrKey);
    if (key === undefined) return undefined;
    // Every reminder set, moved, brought forward or taken away is the owner
    // deciding about the message now, after any reply already in Sent: kept_at
    // remembers when, as for a message put back (see setHandled).
    const result = until
      ? this.db.prepare(
        `UPDATE seen SET snoozed_until = ?, handled_at = NULL, kept_at = ?, done_by_spam = 0
         WHERE dedup_key = ? AND (snoozed_until IS NOT ? OR handled_at IS NOT NULL)`,
      ).run(until, now(), key, until)
      : this.db.prepare('UPDATE seen SET snoozed_until = NULL, kept_at = ? WHERE dedup_key = ? AND snoozed_until IS NOT NULL').run(now(), key);
    // Open pages move the row out of the queue, or back into it.
    if (Number(result.changes) > 0) {
      this.store.meta.bumpMailRevision();
      // A notification held for the old time comes no later than the new one,
      // or at once when the reminder is taken away: Feishu and the webhook have
      // no reminder of their own, so it is theirs. A later time defers it again
      // when the old one comes, since the outbox reads the row before sending.
      const due = until ?? now();
      this.db.prepare(
        `UPDATE notification_outbox SET next_attempt_at = ?
         WHERE notification_key = ? AND delivered_at IS NULL AND next_attempt_at > ?`,
      ).run(due, key, due);
    }
    return this.getMail(key);
  }

  /**
   * Bring a message back now: its reminder counts as having come.
   *
   * This is "Back now", and the way back to a reminder that had come and was
   * then put off again. Cancelling the reminder instead would hand the row
   * back to its judgement, which leaves out a message that was not judged to
   * matter or that arrived more than a month ago; the owner asked for it
   * back, so like any reminder that came it is in the queue whatever it was
   * judged, for a month from now.
   *
   * The time stored is the dispatcher's last look for reminders, which while
   * the page is served is less than a minute ago, rather than this moment.
   * The dispatcher announces only what came after its last look, so a message
   * brought back by hand is not announced again a minute later: the owner is
   * the one who asked. That look is used only while it is recent, which is
   * what says a dispatcher is keeping the time. An older one (the page has
   * not been served for a while, and MCP is answering on its own) would
   * count the month in the queue from then: the message would sort below
   * everything that came since, past the queue's first page, and leave it
   * early. So it is this moment whenever the look is not recent, or ahead of
   * the clock, or missing. A dispatcher that resumes later from its old look
   * may then remind of it once, within the day, which is the smaller harm
   * than a message asked back and quietly gone again.
   */
  wakeNow(idOrKey: string): MailRow | undefined {
    const at = now();
    const raw = this.store.meta.getMeta(SNOOZE_CHECKED_KEY);
    const mark = raw && Number.isFinite(Date.parse(raw)) ? new Date(Date.parse(raw)).toISOString() : undefined;
    const recent = new Date(Date.parse(at) - FRESH_WAKE_MARK_MS).toISOString();
    const usable = mark !== undefined && mark <= at && mark >= recent;
    const row = this.setSnoozed(idOrKey, usable ? mark : at);
    // Nobody is told of it, on any output: a notification held until its
    // time is dropped, since the owner is the one who asked for it back.
    if (row) {
      this.db.prepare('DELETE FROM notification_outbox WHERE notification_key = ? AND delivered_at IS NULL').run(row.dedupKey);
    }
    return row;
  }

  /**
   * What is put off and still to come, soonest first.
   *
   * A message marked done after it was put off keeps its time but is not
   * listed: it will not come back, so saying when it would is not true.
   */
  snoozed(limit = 50): MailRow[] {
    return (
      this.db.prepare(
        `SELECT ${ROW_COLUMNS.join(', ')} FROM seen
         WHERE snoozed_until > ? AND handled_at IS NULL
         ORDER BY snoozed_until ASC, dedup_key ASC LIMIT ?`,
      ).all(now(), Math.max(1, Math.min(Math.floor(limit), 200))) as Array<Record<string, unknown>>
    ).map(toRow);
  }

  /** How many are put off and still to come: all of them, where snoozed() lists a page. */
  snoozedCount(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM seen WHERE snoozed_until > ? AND handled_at IS NULL')
      .get(now()) as Record<string, unknown> | undefined;
    return Number(row?.['n'] ?? 0);
  }

  /**
   * The rows whose reminder came after `after` and no later than `upTo`,
   * soonest first, and tell open pages that the queue changed if there are any.
   *
   * Nothing is written to a row: the queue reads the clock, so a reminder is
   * in it from its minute on whoever looks. What waking adds is the
   * announcement, since a page is otherwise told only of commits, and the
   * list of whom to remind.
   */
  wakeSnoozed(after: string, upTo: string): MailRow[] {
    const rows = (
      this.db.prepare(
        `SELECT ${ROW_COLUMNS.join(', ')} FROM seen
         WHERE snoozed_until > ? AND snoozed_until <= ?
         ORDER BY snoozed_until ASC, dedup_key ASC LIMIT 500`,
      ).all(after, upTo) as Array<Record<string, unknown>>
    ).map(toRow);
    if (rows.length) this.store.meta.bumpMailRevision();
    return rows;
  }

  // ---- Run by agents: the first look, taking, handing over ----

  /**
   * Judged rows strictly after a cursor, oldest first.
   *
   * A row is filed before it is judged, so the newest one may still be
   * waiting for its outcome; it is left out here and picked up on the next
   * read, because the cursor only ever moves to a row that was returned.
   */
  rowsAfter(cursor: RowCursor, limit = 50): MailRow[] {
    return (
      this.db.prepare(
        // The first condition is implied by the third; it is there so the
        // created_at index bounds the scan, which the OR alone would not let it do.
        `SELECT ${ROW_COLUMNS.join(', ')} FROM seen
         WHERE created_at >= ? AND importance IS NOT NULL
           AND (created_at > ? OR (created_at = ? AND dedup_key > ?))
         ORDER BY created_at ASC, dedup_key ASC LIMIT ?`,
      ).all(
        cursor.createdAt, cursor.createdAt, cursor.createdAt, cursor.dedupKey,
        Math.max(1, Math.min(Math.floor(limit), 200)),
      ) as
        Array<Record<string, unknown>>
    ).map(toRow);
  }

  // ---- Push subscriptions ----

  /** Recent, already-processed messages from one mailbox thread. */
  getThreadContext(account: string, threadKey: string, limit = 3): MailRow[] {
    const safeLimit = Math.max(0, Math.min(Math.floor(limit), 5));
    if (safeLimit === 0) return [];
    return (
      this.db.prepare(
        `SELECT ${ROW_COLUMNS.join(', ')}, snippet FROM seen
         WHERE account = ? AND thread_key = ? AND importance IS NOT NULL
         ORDER BY COALESCE(mail_date, created_at) DESC, created_at DESC
         LIMIT ?`,
      ).all(account, threadKey, safeLimit) as Array<Record<string, unknown>>
    ).map(toRow);
  }

  /**
   * Every stored message in one thread, oldest first, for the thread resource.
   *
   * Unlike getThreadContext this spans accounts and keeps undecided rows: a
   * reader asking for a conversation wants all of it, not the part that was
   * triaged, and the same thread can land in two monitored mailboxes.
   */
  getThreadMail(threadKey: string, limit = 50): MailRow[] {
    const safeLimit = Math.max(1, Math.min(Math.floor(limit), 200));
    return (
      this.db.prepare(
        `SELECT ${ROW_COLUMNS.join(', ')}, snippet FROM seen
         WHERE thread_key = ?
         ORDER BY COALESCE(mail_date, created_at) ASC, created_at ASC
         LIMIT ?`,
      ).all(threadKey, safeLimit) as Array<Record<string, unknown>>
    ).map(toRow);
  }

  /** Group the bounded local mail view into conversation-like threads. */
  queryThreads(options: QueryOptions = {}): MailThread[] {
    const requested = Math.max(1, Math.min(options.limit ?? 30, 200));
    // A thread can contain many messages. Read a bounded multiplier so a busy
    // thread does not consume the whole page while keeping this query cheap.
    const scanLimit = Math.min(1000, Math.max(requested * 20, requested));
    const rows = this.queryMail({ ...options, limit: scanLimit });
    const groups = new Map<string, MailRow[]>();
    for (const row of rows) {
      const key = row.threadKey || `${row.account}|${row.messageId || row.dedupKey}`;
      const existing = groups.get(key);
      if (existing) existing.push(row);
      else groups.set(key, [row]);
    }

    // The list stays the received mail's: a thread is in it for its received
    // messages in the window, and the owner's own only add to what it says.
    // A received copy of one of the owner's own messages (a list sending a
    // post back to its poster, a Bcc to themselves) is the owner's message,
    // counted once, as sent.
    const own = this.ownCopies([...groups.keys()]);
    const threads = [...groups.entries()]
      .map(([threadKey, all]) => {
        const messages = all.filter((row) => !own.has(`${row.account}|${row.messageId ?? ''}`));
        if (!messages.length) return undefined;
        messages.sort((a, b) =>
          b.createdAt.localeCompare(a.createdAt) || b.dedupKey.localeCompare(a.dedupKey));
        const latest = messages[0]!;
        return {
          threadKey,
          account: latest.account,
          accountLabel: latest.accountLabel,
          messageCount: messages.length,
          latest,
          messages,
          sentCount: 0,
          lastSentAt: null,
          lastWordYours: false,
        } as MailThread;
      })
      .filter((thread): thread is MailThread => thread !== undefined)
      .sort((a, b) =>
        b.latest.createdAt.localeCompare(a.latest.createdAt)
        || b.latest.dedupKey.localeCompare(a.latest.dedupKey))
      .slice(0, requested);
    // Counted in the same window as the received messages, so "N messages" means one thing.
    const since = options.sinceHours !== undefined
      ? new Date(Date.now() - options.sinceHours * 3_600_000).toISOString() : undefined;
    const sent = this.sentByThread(threads.map((thread) => thread.threadKey), since);
    for (const thread of threads) {
      const mine = sent.get(thread.threadKey);
      if (!mine) continue;
      thread.sentCount = mine.count;
      thread.lastSentAt = mine.lastAt;
      // Against the latest received message of the whole thread, not only of
      // the window: a reply to a message older than the window is still the last word.
      const received = this.latestReceivedIn(thread.threadKey) ?? thread.latest.mailDate ?? thread.latest.createdAt;
      thread.lastWordYours = Boolean(mine.lastAt) && mine.lastAt! > received;
    }
    return threads;
  }

  /** `account|Message-ID` of every sent message in these threads: what a received copy of one is matched on. */
  private ownCopies(threadKeys: readonly string[]): Set<string> {
    const out = new Set<string>();
    const keys = [...new Set(threadKeys)].filter(Boolean);
    for (let at = 0; at < keys.length; at += 200) {
      const chunk = keys.slice(at, at + 200);
      for (const row of this.db.prepare(
        `SELECT account, message_id FROM sent_mail WHERE thread_key IN (${chunk.map(() => '?').join(', ')})`,
      ).all(...chunk) as Array<Record<string, unknown>>) out.add(`${String(row['account'])}|${String(row['message_id'])}`);
    }
    return out;
  }

  /**
   * How many of the owner's messages each thread holds (since `since`, when
   * given, as the received messages it is shown with), and when the latest
   * of them all was sent.
   */
  private sentByThread(threadKeys: readonly string[], since?: string): Map<string, { count: number; lastAt: string | null }> {
    const out = new Map<string, { count: number; lastAt: string | null }>();
    const keys = [...new Set(threadKeys)].filter(Boolean);
    for (let at = 0; at < keys.length; at += 200) {
      const chunk = keys.slice(at, at + 200);
      const rows = this.db.prepare(
        `SELECT thread_key, COUNT(CASE WHEN COALESCE(mail_date, created_at) >= ? THEN 1 END) AS n,
                MAX(COALESCE(mail_date, created_at)) AS last_at
         FROM sent_mail WHERE thread_key IN (${chunk.map(() => '?').join(', ')}) GROUP BY thread_key`,
      ).all(since ?? '', ...chunk) as Array<Record<string, unknown>>;
      for (const row of rows) {
        out.set(String(row['thread_key']), { count: Number(row['n'] ?? 0), lastAt: (row['last_at'] as string) ?? null });
      }
    }
    return out;
  }

  /** When the newest received message of a thread is dated; a copy of the owner's own is not one. */
  private latestReceivedIn(threadKey: string): string | undefined {
    const row = this.db.prepare(
      `SELECT MAX(COALESCE(mail_date, created_at)) AS at FROM seen WHERE thread_key = ? AND NOT ${OWN_COPY}`,
    ).get(threadKey) as Record<string, unknown> | undefined;
    return (row?.['at'] as string) ?? undefined;
  }

  // ---- The owner's own mail, for the conversation only ----

  /**
   * Keep one judgement of a message. `counts` false keeps it on the record and
   * out of the sender rules: two votes about one sender make a standing rule,
   * which an agent may only bring about when it may change the rules.
   */
  recordFeedback(messageId: string, label: FeedbackLabel, note = '', dedupKey?: string, counts = true): void {
    // The caller may already know which stored copy it means; otherwise the id is looked up.
    const found = dedupKey
      ? (this.db.prepare('SELECT dedup_key FROM seen WHERE dedup_key = ?').get(dedupKey) as Record<string, unknown> | undefined)
      : undefined;
    const key = dedupKey ? (found ? String(found['dedup_key']) : undefined) : this.keyOf(messageId);
    const row = key === undefined ? undefined : { dedup_key: key };
    this.db.prepare(
      'INSERT INTO feedback (message_id, dedup_key, label, note, created_at, counts) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(messageId, row ? String(row['dedup_key']) : null, label, note.slice(0, 1000), now(), counts ? 1 : 0);
    // "Handled" said through MCP takes the message off the page's queue too,
    // so an agent and the reader never disagree about what is still open.
    if (label === 'handled' && row) this.setHandled(String(row['dedup_key']), true);
  }

  feedbackSummary(): Record<string, number> {
    const summary: Record<string, number> = {};
    for (const row of this.db.prepare(
      'SELECT label, COUNT(*) AS n FROM feedback GROUP BY label ORDER BY label',
    ).all() as Array<Record<string, unknown>>) {
      summary[String(row['label'])] = Number(row['n']);
    }
    return summary;
  }

  feedbackRuleHints(minSamples = 2): { alwaysImportant: string[]; neverImportant: string[] } {
    const rows = this.db.prepare(
      // Counted in messages, not labels: one message marked twice is one
      // vote, or a single misjudged mail could mute its sender for good. A
      // message put in the spam folder is a vote that the sender does not
      // matter, as a false positive is, until the owner takes one of the
      // sender's messages out of spam again.
      // The latest not_spam per sender is worked out once, not once per vote.
      `WITH cleared AS (
         SELECT lower(t.sender) AS sender, MAX(g.id) AS id FROM feedback g JOIN seen t ON t.dedup_key = g.dedup_key
         WHERE g.label = 'not_spam' AND g.counts = 1 AND t.sender IS NOT NULL GROUP BY lower(t.sender))
       SELECT s.sender, CASE WHEN f.label = 'spam' THEN 'false_positive' ELSE f.label END AS vote, COUNT(DISTINCT f.dedup_key) AS n
       FROM feedback f JOIN seen s ON s.dedup_key = f.dedup_key
       LEFT JOIN cleared c ON c.sender = lower(s.sender)
       WHERE s.sender IS NOT NULL AND s.sender != '' AND f.counts = 1
         AND (f.label IN ('missed', 'false_positive') OR (f.label = 'spam' AND (c.id IS NULL OR c.id < f.id)))
       GROUP BY s.sender, vote HAVING COUNT(DISTINCT f.dedup_key) >= ?`,
    ).all(Math.max(1, minSamples)) as Array<Record<string, unknown>>;
    const alwaysImportant: string[] = [];
    const neverImportant: string[] = [];
    for (const row of rows) {
      const sender = String(row['sender']).toLowerCase();
      if (row['vote'] === 'missed') alwaysImportant.push(sender);
      if (row['vote'] === 'false_positive' && !neverImportant.includes(sender)) neverImportant.push(sender);
    }
    return { alwaysImportant, neverImportant };
  }

  /**
   * Addresses for what is being typed into To, Cc or Bcc, best first: those
   * the owner has written to, by how often and how lately; then people who
   * wrote to the owner and look like people (not spam, not bulk, notices or
   * codes, not an address that writes for a machine, not one of the owner's
   * own). At most `limit`; nothing for an empty query.
   */
  contacts(query: string, limit = 8, own: readonly string[] = []): Contact[] {
    const q = query.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
    if (!q) return [];
    const max = Math.max(1, Math.min(Math.floor(limit) || 8, MAX_CONTACTS));
    const nowMs = Date.now();
    const mine = new Set(own.map((address) => address.trim().toLowerCase()));
    // A coarse filter in SQL on the query's longest word, in the cases SQLite
    // can tell apart (it folds only ASCII), then the real match here.
    const longest = q.split(' ').sort((a, b) => b.length - a.length)[0]!;
    const variants = [...new Set([longest, longest.toUpperCase(), longest.charAt(0).toUpperCase() + longest.slice(1)])]
      .map((v) => `%${likeEscape(v)}%`);
    const like = (column: string): string => variants.map(() => `${column} LIKE ? ESCAPE '\\'`).join(' OR ');

    interface Seen { name: string; nameAt: string; weight: number; sent: Set<number>; received: number; lastAt: string | null; bulk: number }
    const people = new Map<string, Seen>();
    const person = (address: string): Seen => {
      let entry = people.get(address);
      if (!entry) {
        entry = { name: '', nameAt: '', weight: 0, sent: new Set(), received: 0, lastAt: null, bulk: 0 };
        people.set(address, entry);
      }
      return entry;
    };
    const named = (entry: Seen, name: string, at: string): void => {
      const clean = name.replace(/[\r\n\t]+/g, ' ').trim();
      if (clean && at >= entry.nameAt) { entry.name = clean.slice(0, 200); entry.nameAt = at; }
    };

    const sentRows = this.db.prepare(
      `SELECT s.id AS id, s.account AS account, COALESCE(s.mail_date, s.created_at) AS at,
              json_extract(r.value, '$.address') AS address, json_extract(r.value, '$.name') AS name
       FROM sent_mail s, json_each(s.recipients) r
       WHERE ${like("json_extract(r.value, '$.address')")} OR ${like("json_extract(r.value, '$.name')")}
       ORDER BY at DESC LIMIT ?`,
    ).all(...variants, ...variants, CONTACT_SCAN_ROWS) as Array<Record<string, unknown>>;
    const written = new Set<string>();
    for (const row of sentRows) {
      const address = String(row['address'] ?? '').trim().toLowerCase();
      const name = String(row['name'] ?? '');
      // A copy to the mailbox it left from is the owner keeping one, not someone written to.
      if (!address.includes('@') || address === String(row['account'] ?? '').toLowerCase()) continue;
      if (!contactMatches(q, name, address)) continue;
      const entry = person(address);
      const at = String(row['at'] ?? '');
      const id = Number(row['id']);
      if (!entry.sent.has(id)) { entry.sent.add(id); entry.weight += weightOf(at, nowMs); }
      if (!entry.lastAt || at > entry.lastAt) entry.lastAt = at;
      named(entry, name, at);
      written.add(address);
    }

    const seenColumns = `sender, sender_name, COALESCE(mail_date, created_at) AS at, category, in_spam, decided_by,
              verification_code, summary`;
    const seenRows = [
      ...this.db.prepare(
        `SELECT ${seenColumns} FROM seen WHERE sender LIKE '%@%' AND (${like('sender')} OR ${like('sender_name')})
         ORDER BY created_at DESC LIMIT ?`,
      ).all(...variants, ...variants, CONTACT_SCAN_ROWS) as Array<Record<string, unknown>>,
      // A received name stored in another Unicode form than the query's
      // (full-width Latin, half-width kana, an accent written apart) slips past
      // LIKE, which compares bytes: any name with a character outside ASCII
      // that the filter above left out is matched here instead, after NFKC.
      ...this.db.prepare(
        `SELECT ${seenColumns} FROM seen WHERE sender LIKE '%@%' AND sender_name GLOB '*[^ -~]*'
           AND NOT (${like('sender')} OR ${like('sender_name')})
         ORDER BY created_at DESC LIMIT ?`,
      ).all(...variants, ...variants, CONTACT_SCAN_ROWS) as Array<Record<string, unknown>>,
    ];
    const readers = new Map<string, Seen & { personal: number; score: number }>();
    for (const row of seenRows) {
      const address = String(row['sender'] ?? '').trim().toLowerCase();
      const name = String(row['sender_name'] ?? '');
      if (!contactMatches(q, name, address)) continue;
      const at = String(row['at'] ?? '');
      const category = String(row['category'] ?? '');
      const summary = String(row['summary'] ?? '');
      const bulk = Boolean(row['in_spam']) || BULK_CATEGORIES.has(category)
        || Boolean(row['verification_code']) || summary.startsWith(VERIFICATION_SUMMARY_PREFIX)
        || summary.startsWith(SIGN_IN_LINK_SUMMARY_PREFIX)
        || ['health', 'digest'].includes(String(row['decided_by'] ?? ''));
      // Whoever was written to keeps the name they were last seen under, from either side.
      if (written.has(address)) {
        // Spam or bulk mail from an address the owner writes to (a forged From
        // line, say) neither counts for it nor renames it.
        if (!bulk) {
          const entry = person(address);
          entry.received += 1;
          named(entry, name, at);
        }
        continue;
      }
      if (mine.has(address)) continue;
      let entry = readers.get(address);
      if (!entry) {
        entry = { name: '', nameAt: '', weight: 0, sent: new Set(), received: 0, lastAt: null, bulk: 0, personal: 0, score: 0 };
        readers.set(address, entry);
      }
      if (bulk) { entry.bulk += 1; continue; }
      if (!PERSONAL_CATEGORIES.has(category)) continue;
      entry.personal += 1;
      entry.score += weightOf(at, nowMs);
      if (!entry.lastAt || at > entry.lastAt) entry.lastAt = at;
      named(entry, name, at);
    }

    const order = (a: { weight: number; lastAt: string | null }, b: { weight: number; lastAt: string | null }): number =>
      b.weight - a.weight || String(b.lastAt ?? '').localeCompare(String(a.lastAt ?? ''));
    const first = [...people.entries()]
      .filter(([address]) => written.has(address))
      .map(([address, entry]) => ({ address, ...entry }))
      .sort(order)
      .map((entry): Contact => ({
        address: entry.address, name: entry.name, sent: entry.sent.size, received: entry.received, lastAt: entry.lastAt, source: 'sent',
      }));
    const second = [...readers.entries()]
      .filter(([address, entry]) => entry.personal > 0 && entry.bulk < entry.personal && !AUTOMATED_LOCAL.test(address.slice(0, address.lastIndexOf('@'))))
      .map(([address, entry]) => ({ address, ...entry, weight: entry.score }))
      .sort(order)
      .map((entry): Contact => ({
        address: entry.address, name: entry.name, sent: 0, received: entry.personal, lastAt: entry.lastAt, source: 'received',
      }));
    return [...first, ...second].slice(0, max);
  }

  recordMailAction(input: {
    account: string;
    messageId: string;
    action: string;
    sourceFolder?: string;
    destinationFolder?: string;
    success: boolean;
    error?: string;
    client?: string;
  }): void {
    this.db.prepare(
      `INSERT INTO mail_actions
       (account, message_id, action, source_folder, destination_folder, success, error, client, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.account.slice(0, 320), input.messageId.slice(0, 1000), input.action.slice(0, 80),
      input.sourceFolder?.slice(0, 500) ?? null, input.destinationFolder?.slice(0, 500) ?? null,
      input.success ? 1 : 0, input.error?.slice(0, 500) ?? null, input.client?.slice(0, 100) ?? null, now(),
    );
  }

  listMailActions(limit = 50): MailActionAudit[] {
    const rows = this.db.prepare(
      `SELECT account, message_id, action, source_folder, destination_folder,
              success, error, client, created_at
       FROM mail_actions ORDER BY created_at DESC, id DESC LIMIT ?`,
    ).all(Math.max(1, Math.min(limit, 200))) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      account: String(row['account']),
      messageId: String(row['message_id']),
      action: String(row['action']),
      ...(row['source_folder'] ? { sourceFolder: String(row['source_folder']) } : {}),
      ...(row['destination_folder'] ? { destinationFolder: String(row['destination_folder']) } : {}),
      success: Boolean(row['success']),
      ...(row['error'] ? { error: String(row['error']) } : {}),
      ...(row['client'] ? { client: String(row['client']) } : {}),
      createdAt: String(row['created_at']),
    }));
  }

  summarize(sinceHours = 24): Record<string, unknown> {
    const cutoff = new Date(Date.now() - sinceHours * 3_600_000).toISOString();
    const totals = this.db
      .prepare(
        `SELECT COUNT(*) AS total, COALESCE(SUM(pushed),0) AS pushed,
                COALESCE(SUM(in_spam),0) AS from_spam,
                COALESCE(SUM(CASE WHEN in_spam=1 AND pushed=1 THEN 1 ELSE 0 END),0) AS rescued
         FROM seen WHERE created_at >= ?`,
      )
      .get(cutoff) as Record<string, unknown>;

    const byImportance: Record<string, number> = {};
    for (const row of this.db
      .prepare(
        `SELECT COALESCE(importance,'Undecided') AS k, COUNT(*) AS n
         FROM seen WHERE created_at >= ? GROUP BY importance`,
      )
      .all(cutoff) as Array<Record<string, unknown>>) {
      byImportance[String(row['k'])] = Number(row['n']);
    }

    return {
      windowHours: sinceHours,
      total: Number(totals['total']),
      pushed: Number(totals['pushed']),
      fromSpamFolder: Number(totals['from_spam']),
      rescuedFromSpam: Number(totals['rescued']),
      byImportance,
    };
  }

  // ---- Digest queue ----
}
