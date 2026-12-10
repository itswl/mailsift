/** The owner's own sent mail: stored copies, conversations, and the fixes that keep one letter from counting twice.
 *
 * One group's slice of the old StateStore (services/state.ts); the facade
 * there delegates to this class, and sibling groups are reached through
 * `this.store.<group>`.
 */
import { now, toRow, toSentRow, toOwnOnly, addressSet, SENT_TEXT_CHARS, CONVERSATION_LIMIT, SENT_FOLDER_CLIENT, ANSWER_BATCH, OWN_COPY, ROW_COLUMNS, SENT_TWIN_WINDOW_MS } from './shared.js';
import type { DatabaseSync } from './shared.js';
import type { MailRow, SentAddress, SentRecord, SentRow, SentCursorRow, ConversationEntry } from './types.js';
import type { StateStore } from '../state.js';

export class SentStore {
  constructor(private readonly db: DatabaseSync, private readonly store: StateStore) {}

  /**
   * Store one sent message, or complete the one already stored.
   *
   * One row per mailbox and Message-ID. A send from the page or MCP is stored
   * the moment it leaves, with its exact recipients and text; when the poll
   * then finds it in Sent it only fills in where it is. The poll storing it
   * first (a provider that files its copy at once) is completed the other way
   * round: the page's own record of whom it went to replaces the header's.
   * A page or MCP send has already dealt with the message it answers, so its
   * row is never held against the queue again (see answerFromSent).
   */
  recordSent(record: SentRecord): { id: number; inserted: boolean } {
    // Names in one Unicode form (NFKC: full-width letters, half-width kana and
    // accents written apart become what they look like), so a search for the
    // name finds them however the sender's client wrote it.
    const person = (kind: string) => (r: SentAddress) => ({ kind, name: r.name.normalize('NFKC'), address: r.address });
    const recipients = JSON.stringify([
      ...record.to.map(person('to')), ...record.cc.map(person('cc')), ...record.bcc.map(person('bcc')),
    ].slice(0, 300));
    const names = JSON.stringify(record.attachmentNames.slice(0, 50).map((name) => name.slice(0, 300)));
    const fromPoll = record.source === 'poll';
    const known = record.uid !== undefined && record.uid > 0 && Boolean(record.uidValidity);
    const find = (): Record<string, unknown> | undefined => this.db.prepare('SELECT id FROM sent_mail WHERE account = ? AND message_id = ?')
      .get(record.account, record.messageId) as Record<string, unknown> | undefined;
    let existing = find();
    // The copy in Sent of a letter stored as it left, under another Message-ID: Outlook and QQ give a letter
    // sent through them an id of their own, and that is the one its recipients see and answer. One row, under it.
    if (!existing && fromPoll) {
      const twin = this.sentTwinOf(record, recipients);
      if (twin !== undefined) {
        this.db.prepare(
          `UPDATE sent_mail SET message_id = ?, thread_key = ?, folder = ?, uid = ?, uid_validity = ? WHERE id = ?`,
        ).run(
          record.messageId.slice(0, 1000), record.threadKey.slice(0, 1400), record.folder ?? null,
          known ? record.uid! : null, known ? record.uidValidity! : null, twin,
        );
        this.store.meta.bumpMailRevision();
        return { id: twin, inserted: false };
      }
    }
    if (!existing) {
      // OR IGNORE: the poll and a send from the page (two processes) can store the same letter at once.
      const result = this.db.prepare(
        `INSERT OR IGNORE INTO sent_mail
         (account, account_label, message_id, thread_key, in_reply_to, answers, subject, from_addr, from_name, recipients,
          mail_date, body, attachment_count, attachment_names, folder, uid, uid_validity, source, checked_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        record.account, record.accountLabel ?? null, record.messageId.slice(0, 1000), record.threadKey.slice(0, 1400),
        record.inReplyTo?.slice(0, 1000) ?? null, record.answers?.slice(0, 1000) ?? null, record.subject.slice(0, 1000),
        record.fromAddr.slice(0, 320), record.fromName?.slice(0, 300) ?? null, recipients,
        record.date ?? null, record.text.slice(0, SENT_TEXT_CHARS), record.attachmentCount, names,
        record.folder ?? null, known ? record.uid! : null, known ? record.uidValidity! : null, record.source,
        fromPoll ? null : now(), now(),
      );
      if (Number(result.changes) > 0) {
        // Open pages show it: in a conversation, and in a thread's count.
        this.store.meta.bumpMailRevision();
        return { id: Number(result.lastInsertRowid), inserted: true };
      }
      existing = find();
      if (!existing) throw new Error('a sent message could be neither stored nor found');
    }
    const id = Number(existing['id']);
    if (fromPoll) {
      this.db.prepare(
        `UPDATE sent_mail SET folder = COALESCE(?, folder), uid = COALESCE(?, uid), uid_validity = COALESCE(?, uid_validity)
         WHERE id = ?`,
      ).run(record.folder ?? null, known ? record.uid! : null, known ? record.uidValidity! : null, id);
    } else {
      this.db.prepare(
        `UPDATE sent_mail SET recipients = ?, body = ?, attachment_count = ?, attachment_names = ?, source = ?,
           checked_at = COALESCE(checked_at, ?)
         WHERE id = ?`,
      ).run(recipients, record.text.slice(0, SENT_TEXT_CHARS), record.attachmentCount, names, record.source, now(), id);
    }
    return { id, inserted: false };
  }

  getSent(id: number): SentRow | undefined {
    const raw = this.db.prepare('SELECT * FROM sent_mail WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return raw ? toSentRow(raw) : undefined;
  }

  /** The owner's messages in one thread, oldest first. */
  sentInThread(threadKey: string, limit = 200): SentRow[] {
    return (
      this.db.prepare(
        `SELECT * FROM (SELECT * FROM sent_mail WHERE thread_key = ?
           ORDER BY COALESCE(mail_date, created_at) DESC, id DESC LIMIT ?)
         ORDER BY COALESCE(mail_date, created_at) ASC, id ASC`,
      ).all(threadKey, Math.max(1, Math.min(Math.floor(limit), 500))) as Array<Record<string, unknown>>
    ).map(toSentRow);
  }

  /** How many sent messages are stored, for the log and the health view. */
  sentCount(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM sent_mail').get() as Record<string, unknown>;
    return Number(row['n'] ?? 0);
  }

  /**
   * The newest part of a thread: its received messages and the owner's own,
   * oldest first, at most `limit`, with `omitted` the true number of the
   * thread's stored messages left out. With `current`, that message is always
   * in it, with the newest of the rest. A received copy of one of the owner's
   * own messages is the owner's message: shown once, as sent, unless it is
   * the one being read.
   */
  threadWindow(
    threadKey: string, limit = CONVERSATION_LIMIT, current?: MailRow,
  ): { entries: ConversationEntry[]; omitted: number; between: number } {
    const bound = Math.max(1, Math.min(Math.floor(limit), CONVERSATION_LIMIT));
    const at = (value: string | null, fallback: string): string => value || fallback;
    // The newest of each table, which together hold the newest of the thread.
    const received: ConversationEntry[] = (
      this.db.prepare(
        `SELECT ${ROW_COLUMNS.join(', ')}, snippet FROM seen WHERE thread_key = ? AND NOT ${OWN_COPY}
         ORDER BY COALESCE(mail_date, created_at) DESC, created_at DESC LIMIT ?`,
      ).all(threadKey, bound) as Array<Record<string, unknown>>
    ).map(toRow).map((r) => ({ direction: 'in' as const, at: at(r.mailDate, r.createdAt), row: r }));
    let sent: ConversationEntry[] = this.sentInThread(threadKey, bound)
      .map((s) => ({ direction: 'out' as const, at: at(s.date, s.createdAt), sent: s }));
    const count = (sql: string): number => Number((this.db.prepare(sql).get(threadKey) as Record<string, unknown>)['n'] ?? 0);
    const total = count(`SELECT COUNT(*) AS n FROM seen WHERE thread_key = ? AND NOT ${OWN_COPY}`)
      + count('SELECT COUNT(*) AS n FROM sent_mail WHERE thread_key = ?');
    const isCurrent = (entry: ConversationEntry): boolean => Boolean(current) && entry.direction === 'in' && entry.row.dedupKey === current!.dedupKey;
    if (current && !received.some(isCurrent)) {
      // Read from a copy of the owner's own message: it stands for that message, which is not shown twice.
      sent = sent.filter((entry) => !(entry.direction === 'out' && entry.sent.account === current.account && entry.sent.messageId === current.messageId));
      received.push({ direction: 'in', at: at(current.mailDate, current.createdAt), row: current });
    }
    const all = [...received, ...sent].sort((a, b) => a.at.localeCompare(b.at));
    const others = all.filter((entry) => !isCurrent(entry));
    const kept = new Set<ConversationEntry>([...all.filter(isCurrent), ...others.slice(-(bound - all.filter(isCurrent).length))]);
    const entries = all.filter((entry) => kept.has(entry));
    const omitted = Math.max(0, total - entries.length);
    // An older message opened sits apart from the newest: how many of the
    // left-out messages lie between it and the next one shown, so the reader
    // can mark the gap (a reply to it may be among them).
    let between = 0;
    const at0 = entries.findIndex(isCurrent);
    const after = at0 === -1 ? undefined : entries[at0 + 1];
    if (omitted && at0 !== -1 && after) {
      const from = entries[at0]!.at;
      const span = (sql: string): number => Number((this.db.prepare(sql).get(threadKey, from, after.at) as Record<string, unknown>)['n'] ?? 0);
      between = span(`SELECT COUNT(*) AS n FROM seen WHERE thread_key = ? AND NOT ${OWN_COPY}
          AND COALESCE(mail_date, created_at) > ? AND COALESCE(mail_date, created_at) < ?`)
        + span(`SELECT COUNT(*) AS n FROM sent_mail WHERE thread_key = ?
          AND COALESCE(mail_date, created_at) > ? AND COALESCE(mail_date, created_at) < ?`);
      between = Math.min(between, omitted);
    }
    return { entries, omitted, between };
  }

  /**
   * One stored message's conversation, as the reader shows it under the
   * message: the message itself and the newest of the rest of its thread.
   */
  conversation(row: MailRow, limit = CONVERSATION_LIMIT): { entries: ConversationEntry[]; omitted: number; between: number } {
    if (!row.threadKey) return { entries: [{ direction: 'in', at: row.mailDate || row.createdAt, row }], omitted: 0, between: 0 };
    return this.threadWindow(row.threadKey, limit, row);
  }

  // ---- Answered elsewhere ----

  /** An answer that went only to the owner's own addresses answers nobody. */
  private answersSomeone(sent: SentRow, own: readonly string[]): boolean {
    return !toOwnOnly([...sent.to, ...sent.cc, ...sent.bcc], own);
  }

  /**
   * Whether an answer counts against the owner's latest decision about the
   * message (put back, put off, its reminder changed; see kept_at): only one
   * written after it does. The message's own date is not compared: an
   * answer names it by Message-ID, so it cannot be older than it, and a
   * sender's clock that runs ahead would only make a real answer miss.
   */
  private afterDecision(sentDate: string | null, keptAt: unknown): boolean {
    if (typeof keptAt !== 'string' || !keptAt) return true;
    return Boolean(sentDate) && sentDate! > keptAt;
  }

  /**
   * The stored received message a sent one takes off the queue, if any: of
   * the same mailbox, the message it answers, still to be dealt with (in the
   * queue, or put off), and not decided on by the owner after the answer was
   * written.
   */
  private answeredBy(sent: SentRow, own: readonly string[]): { key: string; messageId: string; folder: string | null } | undefined {
    if (!sent.answers || !this.answersSomeone(sent, own)) return undefined;
    const rule = this.store.mail.queueRule();
    const raw = this.db.prepare(
      // In the queue, put off, or still owed a notification (one that failed
      // and waits for a retry): all are waiting on the owner.
      `SELECT dedup_key, message_id, folder, kept_at FROM seen
       WHERE account = ? AND message_id = ? AND handled_at IS NULL AND (${rule.clause} OR snoozed_until > ?
         OR EXISTS (SELECT 1 FROM notification_outbox n WHERE n.notification_key = seen.dedup_key AND n.delivered_at IS NULL))
       ORDER BY created_at LIMIT 1`,
    ).get(sent.account, sent.answers, ...rule.params, now()) as Record<string, unknown> | undefined;
    if (!raw || !this.afterDecision(sent.date, raw['kept_at'])) return undefined;
    return { key: String(raw['dedup_key']), messageId: String(raw['message_id'] ?? ''), folder: (raw['folder'] as string) ?? null };
  }

  /**
   * Take a received message off the queue because the owner answered it
   * elsewhere, as answering it in the page does, and say nothing more about
   * it: a notification still owed is dropped and its digest line removed.
   * `withheld` (or a notification found owed) keeps it eligible for the
   * queue as a notified message is, so putting it back returns it there.
   */
  private handleAnswered(target: { key: string; messageId: string; folder: string | null }, account: string, sentId: number, withheld: boolean): void {
    // The owner answered it, from this page or from another mail client: settled by them.
    this.store.mail.setHandled(target.key, true, false, { actor: 'owner' });
    const owed = this.db.prepare('SELECT 1 FROM notification_outbox WHERE notification_key = ? AND delivered_at IS NULL')
      .get(target.key) !== undefined;
    if (withheld || owed) this.store.outbox.withholdNotification(target.key);
    // Nothing more is said about it: not in a digest either.
    this.db.prepare('DELETE FROM digest_queue WHERE dedup_key = ?').run(target.key);
    this.db.prepare('UPDATE sent_mail SET answered_key = ? WHERE id = ?').run(target.key, sentId);
    this.store.mail.recordMailAction({
      account, messageId: target.messageId, action: 'handled', success: true, client: SENT_FOLDER_CLIENT,
      ...(target.folder ? { sourceFolder: target.folder } : {}),
    });
  }

  /**
   * Hold the sent messages the poll stored, and has not yet looked at,
   * against the queue: each one that answers a message still to be dealt
   * with takes it off, as answering it in the page does. Every row is looked
   * at once, so a message the owner puts back is not taken off again by the
   * same answer; a send from the page or MCP was looked at when it left.
   * Returns the keys taken off.
   */
  answerFromSent(own: readonly string[]): string[] {
    const handled: string[] = [];
    const rows = (this.db.prepare(
      'SELECT * FROM sent_mail WHERE checked_at IS NULL ORDER BY id LIMIT ?',
    ).all(ANSWER_BATCH) as Array<Record<string, unknown>>).map(toSentRow);
    const checked = this.db.prepare('UPDATE sent_mail SET checked_at = ? WHERE id = ?');
    for (const sent of rows) {
      const target = this.answeredBy(sent, own);
      if (target) {
        this.handleAnswered(target, sent.account, sent.id, false);
        handled.push(target.key);
      }
      checked.run(now(), sent.id);
    }
    return handled;
  }

  /**
   * Before a message is put before the owner (stored and about to be
   * notified, judged again after an outage, or a notification retried):
   * whether a stored answer to it says the owner dealt with it already. If
   * so it is taken off as answerFromSent does and true is returned, and the
   * caller notifies nothing. Called before a new row is judged, so nothing
   * reading judged rows (web push above all) sees it waiting. `withheld`:
   * the caller was about to notify it. `messageId`: for a row just filed,
   * whose Message-ID is written with its verdict.
   */
  answerStored(key: string, own: readonly string[], withheld = false, messageId?: string): boolean {
    const raw = this.db.prepare('SELECT account, message_id, folder, handled_at, kept_at FROM seen WHERE dedup_key = ?')
      .get(key) as Record<string, unknown> | undefined;
    const id = (raw?.['message_id'] as string | null) || messageId;
    if (!raw || raw['handled_at'] || !id) return false;
    const account = String(raw['account']);
    const answer = (this.db.prepare(
      'SELECT * FROM sent_mail WHERE account = ? AND answers = ? ORDER BY COALESCE(mail_date, created_at) DESC LIMIT 20',
    ).all(account, id) as Array<Record<string, unknown>>).map(toSentRow)
      .find((sent) => this.answersSomeone(sent, own) && this.afterDecision(sent.date, raw['kept_at']));
    if (!answer) return false;
    this.handleAnswered({ key, messageId: id, folder: (raw['folder'] as string) ?? null }, account, answer.id, withheld);
    return true;
  }

  /**
   * Read the owner's decisions about each message from before kept_at was
   * kept, from the audit: putting a message back, and every reminder set,
   * brought back or taken away, in the page (whose rows name the record's
   * key) and through MCP (whose rows name a Message-ID or a key, and maybe
   * the mailbox). An MCP mark_handled row may have marked a message done
   * rather than put it back; counted all the same, it can only keep a reply
   * written before it from taking off a message the owner had just looked at.
   */
  /**
   * The letter, stored as it left (from the page or MCP) and not yet found in
   * Sent, that a copy read from Sent is: the same mailbox, subject and
   * recipients, dated within a quarter of an hour of it; of several, the
   * nearest in time. Undefined when there is none.
   */
  private sentTwinOf(record: SentRecord, recipients: string): number | undefined {
    if (!record.date || !Number.isFinite(Date.parse(record.date))) return undefined;
    const at = Date.parse(record.date);
    const from = new Date(at - SENT_TWIN_WINDOW_MS).toISOString();
    const to = new Date(at + SENT_TWIN_WINDOW_MS).toISOString();
    const rows = this.db.prepare(
      `SELECT id, recipients, mail_date FROM sent_mail
       WHERE account = ? AND source != 'poll' AND folder IS NULL AND subject = ? AND mail_date BETWEEN ? AND ?`,
    ).all(record.account, record.subject.slice(0, 1000), from, to) as Array<Record<string, unknown>>;
    const wanted = addressSet(recipients);
    const same = rows.filter((row) => addressSet(String(row['recipients'] ?? '[]')) === wanted);
    same.sort((a, b) => Math.abs(Date.parse(String(a['mail_date'])) - at) - Math.abs(Date.parse(String(b['mail_date'])) - at));
    return same.length ? Number(same[0]!['id']) : undefined;
  }

  /**
   * Letters stored twice before twins were recognised: once as they left,
   * under the Message-ID mailsift gave them, and once from Sent, under the one
   * the provider gave them. The copy from Sent is kept (its id is the one
   * answers name, and it knows where the letter is), with what the first one
   * had settled; the first goes.
   */
  mergeStoredTwins(): void {
    const polled = this.db.prepare(
      `SELECT id, account, subject, recipients, mail_date FROM sent_mail WHERE source = 'poll' AND mail_date IS NOT NULL`,
    ).all() as Array<Record<string, unknown>>;
    for (const row of polled) {
      const at = Date.parse(String(row['mail_date']));
      if (!Number.isFinite(at)) continue;
      const twins = (this.db.prepare(
        `SELECT id, recipients, checked_at, answered_key FROM sent_mail
         WHERE account = ? AND source != 'poll' AND folder IS NULL AND subject = ? AND mail_date BETWEEN ? AND ?`,
      ).all(
        String(row['account']), String(row['subject'] ?? ''), new Date(at - SENT_TWIN_WINDOW_MS).toISOString(), new Date(at + SENT_TWIN_WINDOW_MS).toISOString(),
      ) as Array<Record<string, unknown>>).filter((twin) => addressSet(String(twin['recipients'] ?? '[]')) === addressSet(String(row['recipients'] ?? '[]')));
      const twin = twins[0];
      if (!twin) continue;
      this.db.prepare(
        `UPDATE sent_mail SET checked_at = COALESCE(checked_at, ?), answered_key = COALESCE(answered_key, ?) WHERE id = ?`,
      ).run((twin['checked_at'] as string | null) ?? null, (twin['answered_key'] as string | null) ?? null, Number(row['id']));
      this.db.prepare('DELETE FROM sent_mail WHERE id = ?').run(Number(twin['id']));
    }
  }

  backfillKeptAt(): void {
    this.db.prepare(
      `UPDATE seen SET kept_at = decided.at FROM (
         SELECT key, MAX(at) AS at FROM (
           SELECT target AS key, created_at AS at FROM mcp_audit
           WHERE success = 1 AND target IS NOT NULL AND action IN ('web:unhandled', 'web:snooze', 'web:wake', 'web:unsnooze')
           UNION ALL
           SELECT s.dedup_key AS key, m.at AS at FROM (
             -- Read as JSON only where it is JSON, whatever order SQLite tests these in:
             -- the page's own rows name a key in plain text.
             SELECT created_at AS at,
                    json_extract(CASE WHEN json_valid(target) THEN target ELSE '{}' END, '$.messageId') AS mid,
                    json_extract(CASE WHEN json_valid(target) THEN target ELSE '{}' END, '$.account') AS mailbox
             FROM mcp_audit WHERE success = 1 AND action IN ('mark_handled', 'snooze')
           ) m JOIN seen s
             ON m.mid IS NOT NULL AND (s.dedup_key = m.mid OR (s.message_id = m.mid AND (m.mailbox IS NULL OR s.account = m.mailbox)))
         ) GROUP BY key
       ) AS decided
       WHERE seen.dedup_key = decided.key AND (seen.kept_at IS NULL OR seen.kept_at < decided.at)`,
    ).run();
  }

  // ---- Where the poll is in each Sent folder ----

  getSentCursor(account: string): SentCursorRow | undefined {
    const raw = this.db.prepare('SELECT * FROM sent_cursors WHERE account = ?').get(account) as Record<string, unknown> | undefined;
    return raw ? {
      folder: String(raw['folder']),
      uidValidity: String(raw['uid_validity']),
      lastUid: Number(raw['last_uid']),
      backfillBelow: Number(raw['backfill_below'] ?? 0),
      backfillLeft: Number(raw['backfill_left'] ?? 0),
      backfillSince: (raw['backfill_since'] as string) ?? null,
    } : undefined;
  }

  saveSentCursor(account: string, cursor: SentCursorRow): void {
    this.db.prepare(
      `INSERT INTO sent_cursors (account, folder, uid_validity, last_uid, backfill_below, backfill_left, backfill_since, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(account) DO UPDATE SET folder = excluded.folder, uid_validity = excluded.uid_validity,
         last_uid = excluded.last_uid, backfill_below = excluded.backfill_below, backfill_left = excluded.backfill_left,
         backfill_since = excluded.backfill_since, updated_at = excluded.updated_at`,
    ).run(
      account, cursor.folder, cursor.uidValidity, cursor.lastUid, cursor.backfillBelow, cursor.backfillLeft,
      cursor.backfillSince, now(),
    );
  }

  // ---- Whom to write to ----
}
