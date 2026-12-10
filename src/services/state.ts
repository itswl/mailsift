/**
 * Local state: UID cursors, deduplication, digest queue, and health counters.
 *
 * Use node:sqlite (built into Node 22.5+) without compiling native dependencies.
 *
 * The store is a facade over one submodule per concern (state/*.ts): mail,
 * cursors, notifications, agents at work, meta, push, sent mail, the audit
 * tables and prune. Every method the server calls is delegated to the
 * submodule that owns its table; submodules reach each other through this
 * facade (`this.store.<group>`), never around it.
 */
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { envRaw } from '../env.js';
import { CursorsStore } from './state/cursors.js';
import { MailStore } from './state/mail.js';
import { OutboxStore } from './state/outbox.js';
import { WorkStore } from './state/work.js';
import { MetaStore } from './state/meta.js';
import { PushStore } from './state/push.js';
import { SentStore } from './state/sent.js';
import { AgentsStore } from './state/agents.js';
import { PruneStore } from './state/prune.js';
import { initializeSchema, restrictDbPermissions, schemaIsCurrent } from './state/schema.js';
import type { FeedbackLabel, MailRecord, MailRow, QueryOptions, RowCursor, SentCursorRow, SentRecord } from './state/types.js';
import { CONVERSATION_LIMIT, now } from './state/shared.js';
import type { MailMessage } from '../imap/message.js';
import type { TriageResult } from './triage.js';

const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire('node:sqlite') as typeof import('node:sqlite');
type DatabaseSync = import('node:sqlite').DatabaseSync;

export type { MailRecord, MailRow, QueryOptions, MailThread, SentAddress, SentSource, SentRecord, SentRow, SentCursorRow, Contact, ConversationEntry, MailActionAudit, McpAuditEvent, DeadLetterRow, CursorRow, NotificationOutboxRow, FeedbackLabel, PushSubscriptionRow, RowCursor } from './state/types.js';
export { NOBODYS } from './state/types.js';
export { ATTENTION_SINCE_KEY, REJUDGED_KEY, LEDGER_ANCHOR_KEY, SNOOZE_CHECKED_KEY, CONVERSATION_LIMIT, MAX_CONTACTS, SENT_TEXT_CHARS, SENT_FOLDER_CLIENT, doneListDays, notificationRetryDelayMs, contactMatches, toOwnOnly } from './state/shared.js';

export class StateStore {
  private readonly db: DatabaseSync;
  private txDepth = 0;

  readonly cursors: CursorsStore;
  readonly mail: MailStore;
  readonly outbox: OutboxStore;
  readonly work: WorkStore;
  readonly meta: MetaStore;
  readonly push: PushStore;
  readonly sent: SentStore;
  readonly agents: AgentsStore;
  readonly pruneStore: PruneStore;

  constructor(path: string = envRaw('STATE_DB_PATH', 'data/mailsift.db')) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    // The poller, its embedded MCP handler and the Docker healthcheck can all
    // open this file. WAL separates readers from the writer, but a second
    // writer must wait for the lock instead of failing immediately with
    // SQLITE_BUSY. Set the timeout before switching the journal mode, because
    // that switch also needs the write lock.
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.db.exec('PRAGMA journal_mode = WAL');
    this.meta = new MetaStore(this.db, this);
    this.cursors = new CursorsStore(this.db, this);
    this.mail = new MailStore(this.db, this);
    this.outbox = new OutboxStore(this.db, this);
    this.work = new WorkStore(this.db, this);
    this.push = new PushStore(this.db, this);
    this.sent = new SentStore(this.db, this);
    this.agents = new AgentsStore(this.db, this);
    this.pruneStore = new PruneStore(this.db, this);
    // Schema and migrations run only when the file is behind: this constructor
    // runs for every web request, and re-running every CREATE and ALTER probe
    // on each open is pure waste (and a write lock taken for nothing). The
    // probe reads sqlite_master and a few table_infos, so a file another
    // process — or an older release — left behind is still caught and brought
    // current, and an in-memory database (never current) always initializes.
    if (!schemaIsCurrent(this.db)) {
      initializeSchema(this.db, this.meta, {
        backfillKeptAt: () => this.sent.backfillKeptAt(),
        mergeStoredTwins: () => this.sent.mergeStoredTwins(),
      });
    }
    restrictDbPermissions(path);
  }

  close(): void {
    this.db.close();
  }

  /**
   * The raw database, for tests only. Production modules go through the
   * typed methods (the agents tables through state/agents.ts); reaching
   * past them is how table changes used to break callers silently.
   */
  get testSql(): DatabaseSync {
    return this.db;
  }

  /**
   * Run the work in one transaction: every statement stands or none does.
   * Nested calls join the transaction already open. `BEGIN IMMEDIATE` takes
   * the write lock up front, so a multi-step invariant (a verdict and its
   * re-judged note, a taking and its deferred notification) cannot be read
   * half-made by another process, and a crash inside leaves nothing behind.
   */
  transaction<T>(work: () => T): T {
    if (this.txDepth > 0) {
      this.txDepth += 1;
      try { return work(); } finally { this.txDepth -= 1; }
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth = 1;
    try {
      const out = work();
      this.db.exec('COMMIT');
      return out;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* the original error is the one to hear */ }
      throw error;
    } finally {
      this.txDepth = 0;
    }
  }

  /** Tell open pages that what they show changed, for a change made beside the mail. */
  touch(): void {
    this.meta.bumpMailRevision();
  }

  getCursor(account: string, folder: string) { return this.cursors.getCursor(account, folder); }
  saveCursor(account: string, folder: string, uidValidity: string, lastUid: number) { return this.cursors.saveCursor(account, folder, uidValidity, lastUid); }
  advanceCursor(account: string, folder: string, uidValidity: string, lastUid: number) { return this.cursors.advanceCursor(account, folder, uidValidity, lastUid); }
  fallbackDigestRows() { return this.cursors.fallbackDigestRows(); }
  listCursors() { return this.cursors.listCursors(); }
  clearCursors(account?: string) { return this.cursors.clearCursors(account); }
  isSeen(dedupKey: string) { return this.mail.isSeen(dedupKey); }
  fileByOwner(dedupKey: string, account: string) { return this.mail.fileByOwner(dedupKey, account); }
  filedByOwner(dedupKey: string) { return this.mail.filedByOwner(dedupKey); }
  markSeen(dedupKey: string, account: string, subject: string) { return this.mail.markSeen(dedupKey, account, subject); }
  recordOutcome(dedupKey: string, importance: string, pushed: boolean, fields: MailRecord = {}) { return this.mail.recordOutcome(dedupKey, importance, pushed, fields); }
  countUndispatched() { return this.mail.countUndispatched(); }
  dropUndispatched() { return this.mail.dropUndispatched(); }
  prune(keepDays = 90) { return this.pruneStore.prune(keepDays); }
  recordDeadLetter(input: {
    account: string; folder: string; uidValidity: string; uid: number;
    messageId: string; subject: string; reason: string;
  }) { return this.outbox.recordDeadLetter(input); }
  listDeadLetters(limit = 50) { return this.outbox.listDeadLetters(limit); }
  retryDeadLetter(deadKey: string) { return this.outbox.retryDeadLetter(deadKey); }
  enqueueNotification(notificationKey: string, message: MailMessage, result: TriageResult) { return this.outbox.enqueueNotification(notificationKey, message, result); }
  pendingNotifications(limit = 50, readyOnly = false) { return this.outbox.pendingNotifications(limit, readyOnly); }
  recentNotifications(limit = 100) { return this.outbox.recentNotifications(limit); }
  markNotificationDelivered(notificationKey: string) { return this.outbox.markNotificationDelivered(notificationKey); }
  withholdNotification(notificationKey: string) { return this.outbox.withholdNotification(notificationKey); }
  dropNotification(notificationKey: string) { return this.outbox.dropNotification(notificationKey); }
  markNotificationFailed(notificationKey: string, error: unknown) { return this.outbox.markNotificationFailed(notificationKey, error); }
  deferNotification(notificationKey: string, until: string) { return this.outbox.deferNotification(notificationKey, until); }
  notificationOutboxPending() { return this.outbox.notificationOutboxPending(); }
  notificationOutboxHeld() { return this.outbox.notificationOutboxHeld(); }
  notificationOutboxWithAgents() { return this.outbox.notificationOutboxWithAgents(); }
  notificationOutboxDelayed() { return this.outbox.notificationOutboxDelayed(); }
  recordFeedback(messageId: string, label: FeedbackLabel, note = '', dedupKey?: string, counts = true) { return this.mail.recordFeedback(messageId, label, note, dedupKey, counts); }
  feedbackSummary() { return this.mail.feedbackSummary(); }
  feedbackRuleHints(minSamples = 2) { return this.mail.feedbackRuleHints(minSamples); }
  observability() { return this.agents.observability(); }
  mcpAuditByAction() { return this.agents.mcpAuditByAction(); }
  recordMcpAudit(action: string, client: string, success: boolean, target?: string) { return this.agents.recordMcpAudit(action, client, success, target); }
  listMcpAudit(limit = 50) { return this.agents.listMcpAudit(limit); }
  queryMail(options: QueryOptions = {}) { return this.mail.queryMail(options); }
  keyShaped(value: string) { return this.mail.keyShaped(value); }
  recordsFor(messageId: string) { return this.mail.recordsFor(messageId); }
  storedFor(account: string, messageIds: readonly string[]) { return this.mail.storedFor(account, messageIds); }
  recordAt(account: string, folder: string, uid: number, uidValidity: string) { return this.mail.recordAt(account, folder, uid, uidValidity); }
  getMail(messageId: string) { return this.mail.getMail(messageId); }
  setHandled(
    idOrKey: string, handled: boolean, bySpam = false, by: { actor?: string | undefined; note?: string | undefined } = {},
  ) { return this.mail.setHandled(idOrKey, handled, bySpam, by); }
  undoSpamDone(dedupKey: string) { return this.mail.undoSpamDone(dedupKey); }
  attentionSince() { return this.mail.attentionSince(); }
  recentlyHandled(limit = 20) { return this.mail.recentlyHandled(limit); }
  recentlyHandledCount() { return this.mail.recentlyHandledCount(); }
  attention(limit = 50) { return this.mail.attention(limit); }
  attentionCount() { return this.mail.attentionCount(); }
  inAttention(idOrKey: string) { return this.mail.inAttention(idOrKey); }
  setSnoozed(idOrKey: string, until: string | null) { return this.mail.setSnoozed(idOrKey, until); }
  wakeNow(idOrKey: string) { return this.mail.wakeNow(idOrKey); }
  snoozed(limit = 50) { return this.mail.snoozed(limit); }
  snoozedCount() { return this.mail.snoozedCount(); }
  wakeSnoozed(after: string, upTo: string) { return this.mail.wakeSnoozed(after, upTo); }
  holdNotification(dedupKey: string, until: string | null) { return this.work.holdNotification(dedupKey, until); }
  notificationOwed(dedupKey: string) { return this.work.notificationOwed(dedupKey); }
  takeMail(idOrKey: string, actor: string, until: string) { return this.work.takeMail(idOrKey, actor, until); }
  releaseMail(idOrKey: string, onlyFrom?: string, byOwner = false) { return this.work.releaseMail(idOrKey, onlyFrom, byOwner); }
  overdueTakes(at: string = now()) { return this.work.overdueTakes(at); }
  takenMail(actor?: string) { return this.work.takenMail(actor); }
  handOver(idOrKey: string, actor: string, reason: string, tell: boolean) { return this.work.handOver(idOrKey, actor, reason, tell); }
  ownerTouched(idOrKey: string) { return this.work.ownerTouched(idOrKey); }
  rearmNotification(notificationKey: string, message: MailMessage, result: TriageResult) { return this.work.rearmNotification(notificationKey, message, result); }
  firstLooks(limit = 50) { return this.work.firstLooks(limit); }
  notifyDue(after: string, upTo: string) { return this.work.notifyDue(after, upTo); }
  agentCounts() { return this.work.agentCounts(); }
  updateMailLocation(
    dedupKey: string, folder: string, inSpam: boolean, at: { uid?: number; uidValidity?: string } = {},
  ) { return this.work.updateMailLocation(dedupKey, folder, inSpam, at); }
  placeOf(dedupKey: string) { return this.work.placeOf(dedupKey); }
  rememberUid(dedupKey: string, folder: string, uid: number, uidValidity: string) { return this.work.rememberUid(dedupKey, folder, uid, uidValidity); }
  dataVersion() { return this.meta.dataVersion(); }
  changeSignature() { return this.meta.changeSignature(); }
  rowsAfter(cursor: RowCursor, limit = 50) { return this.mail.rowsAfter(cursor, limit); }
  savePushSubscription(input: {
    endpoint: string; p256dh: string; auth: string; level: 'critical' | 'warning'; codes: boolean; lang: string;
    label?: string; origin?: string; credential?: string;
  }) { return this.push.savePushSubscription(input); }
  prunePushSubscriptions(validCredentials: string[]) { return this.push.prunePushSubscriptions(validCredentials); }
  getPushSubscription(endpoint: string) { return this.push.getPushSubscription(endpoint); }
  listPushSubscriptions() { return this.push.listPushSubscriptions(); }
  deletePushSubscription(endpoint: string) { return this.push.deletePushSubscription(endpoint); }
  renamePushSubscription(endpoint: string, label: string | null) { return this.push.renamePushSubscription(endpoint, label); }
  recordPushResult(endpoint: string, ok: boolean) { return this.push.recordPushResult(endpoint, ok); }
  getThreadContext(account: string, threadKey: string, limit = 3) { return this.mail.getThreadContext(account, threadKey, limit); }
  getThreadMail(threadKey: string, limit = 50) { return this.mail.getThreadMail(threadKey, limit); }
  queryThreads(options: QueryOptions = {}) { return this.mail.queryThreads(options); }
  recordSent(record: SentRecord) { return this.sent.recordSent(record); }
  getSent(id: number) { return this.sent.getSent(id); }
  sentInThread(threadKey: string, limit = 200) { return this.sent.sentInThread(threadKey, limit); }
  sentCount() { return this.sent.sentCount(); }
  threadWindow(
    threadKey: string, limit = CONVERSATION_LIMIT, current?: MailRow,
  ) { return this.sent.threadWindow(threadKey, limit, current); }
  conversation(row: MailRow, limit = CONVERSATION_LIMIT) { return this.sent.conversation(row, limit); }
  answerFromSent(own: readonly string[]) { return this.sent.answerFromSent(own); }
  answerStored(key: string, own: readonly string[], withheld = false, messageId?: string) { return this.sent.answerStored(key, own, withheld, messageId); }
  getSentCursor(account: string) { return this.sent.getSentCursor(account); }
  saveSentCursor(account: string, cursor: SentCursorRow) { return this.sent.saveSentCursor(account, cursor); }
  contacts(query: string, limit = 8, own: readonly string[] = []) { return this.mail.contacts(query, limit, own); }
  recordMailAction(input: {
    account: string;
    messageId: string;
    action: string;
    sourceFolder?: string;
    destinationFolder?: string;
    success: boolean;
    error?: string;
    client?: string;
  }) { return this.mail.recordMailAction(input); }
  listMailActions(limit = 50) { return this.mail.listMailActions(limit); }
  summarize(sinceHours = 24) { return this.mail.summarize(sinceHours); }
  queueDigest(dedupKey: string, payload: unknown) { return this.outbox.queueDigest(dedupKey, payload); }
  upsertDigest(dedupKey: string, payload: unknown) { return this.outbox.upsertDigest(dedupKey, payload); }
  recordDigestLog(sentAt: string, entries: Array<{ dedupKey: string; payload: unknown }>) { return this.outbox.recordDigestLog(sentAt, entries); }
  lastDigestLog() { return this.outbox.lastDigestLog(); }
  digestPending() { return this.outbox.digestPending(); }
  peekDigestEntries() { return this.outbox.peekDigestEntries(); }
  peekDigest() { return this.outbox.peekDigest(); }
  clearDigest(dedupKeys?: string[]) { return this.outbox.clearDigest(dedupKeys); }
  drainDigest() { return this.outbox.drainDigest(); }
  getMeta(key: string) { return this.meta.getMeta(key); }
  listMeta(prefix: string) { return this.meta.listMeta(prefix); }
  setMeta(key: string, value: string) { return this.meta.setMeta(key, value); }
  deleteMeta(key: string) { return this.meta.deleteMeta(key); }
  casMeta(key: string, expected: string | undefined, next: string) { return this.meta.casMeta(key, expected, next); }
  setMetas(entries: Array<[string, string]>) { return this.meta.setMetas(entries); }
}
