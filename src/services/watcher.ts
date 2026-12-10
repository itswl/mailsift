/**
 * Orchestration: fetch -> deduplicate -> triage -> push or queue for digest.
 *
 * Accounts fetch concurrently, while triage is batched to reduce LLM cost.
 * Two entry points feed the same pipeline: the scheduled poll and IDLE
 * wake-ups for a single folder.
 */
import type { ImapFlow } from 'imapflow';
import { IMPORTANCE_RANK, type Account, type Importance, type Rules, type WatchConfig } from '../config.js';
import {
  connect,
  fetchNew,
  listFolders,
  sentFolderPath,
  ShuttingDownError,
  targetFolders,
  type FetchFailure,
  type FolderCursor,
  type MessageBudget,
} from '../imap/client.js';
import { fetchSent, firstRefusal, SentSearchRefused, sentMailEnabled } from '../imap/sent.js';
import type { Folder } from '../imap/folders.js';
import {
  dedupKey, SENSITIVE_WORDS, sensitiveKindOf, snippet, type MailMessage,
} from '../imap/message.js';
import { pingHeartbeat } from './heartbeat.js';
import {
  triage, effectiveRank, isSelfForward, pushThreshold, rank, suppressSelfForwards,
  type ThreadContextEntry, type TriageResult,
} from './triage.js';
import * as digest from './digest.js';
import * as health from './health.js';
import type { Sink } from './sink.js';
import type { SentCursorRow, SentRecord, StateStore } from './state.js';
import { getLogger } from '../logger.js';
import { intEnv } from '../env.js';
import { metrics } from '../metrics.js';
import { requestWake } from '../agents/wake.js';
import { holdUntil } from '../agents/work.js';

const log = getLogger('watcher');

function threadContextLimit(): number {
  return intEnv('LLM_THREAD_CONTEXT_MESSAGES', 3, 0, 5);
}

export const HEARTBEAT_KEY = 'last_poll_at';
export const PRUNE_KEY = 'last_prune_date';
/**
 * Timestamp of the last IDLE wake-up that reached the pipeline, keyed by
 * account and folder.
 *
 * Listeners are per folder, so a single per-account key let one healthy
 * listener report freshness on behalf of a sibling that had given up, and the
 * health tool showed IDLE as working while half of it was gone.
 */
export const IDLE_WAKE_KEY = 'idle_last_wake_at:';
export const idleWakeKey = (account: string, folder: string): string => `${IDLE_WAKE_KEY}${account}|${folder}`;

export interface PollStats {
  accountsOk: number;
  accountsFailed: number;
  fetched: number;
  fresh: number;
  pushed: number;
  queued: number;
  spamRescued: number;
  /** Judged to matter and held for an agent's first look: the owner is told when the hold ends, unless an agent settles it first. */
  held: number;
  failures: string[];
}

function newStats(): PollStats {
  return {
    accountsOk: 0, accountsFailed: 0, fetched: 0, fresh: 0,
    pushed: 0, queued: 0, spamRescued: 0, held: 0, failures: [],
  };
}

export function summarizeStats(stats: PollStats): string {
  return (
    `accounts ${stats.accountsOk} ok/${stats.accountsFailed} failed | ` +
    `fetched ${stats.fetched} | fresh ${stats.fresh} | ` +
    `pushed ${stats.pushed} (spam recovered ${stats.spamRescued}) | queued ${stats.queued}` +
    (stats.held ? ` | held for an agent ${stats.held}` : '')
  );
}

type PendingCursor = [account: string, folder: string, uidValidity: string, lastUid: number];
/** What one poll read from one mailbox's Sent folder, and where its cursor goes once it is stored. */
export interface SentBatch {
  account: string;
  accountName: string;
  folder: string;
  messages: SentRecord[];
  cursor: SentCursorRow;
}
type CollectAccountResult = {
  messages: MailMessage[];
  cursors: PendingCursor[];
  failures?: string[];
  deadLetters?: FetchFailure[];
  sent?: SentBatch;
};
/** Everything fetched and ready for the deduplicate -> triage -> deliver stage. */
interface Collected {
  messages: MailMessage[];
  cursors: PendingCursor[];
  deadLetters?: Array<FetchFailure & { account: string }>;
  /** The owner's own mail, stored apart and never judged. */
  sent?: SentBatch[];
}

export class Watcher {
  /** Tail of the exclusive-section chain; see exclusive(). */
  private chain: Promise<unknown> = Promise.resolve();
  private settings: WatchConfig;

  constructor(
    config: WatchConfig,
    readonly state: StateStore,
    readonly sink: Sink,
  ) {
    this.settings = config;
    // The outbox's depth, pulled at export time: the one backlog a health
    // check cannot see from counters alone.
    metrics.observeGauge('mailsift.outbox.depth', () => this.state.notificationOutboxPending());
  }

  /** The mailboxes this watcher checks, as last put in place, and the rules it was started with. */
  get config(): WatchConfig {
    return this.settings;
  }

  /**
   * Check these mailboxes from the next poll on: one was added, changed or
   * removed while the service runs. A poll under way finishes on the list it
   * started with.
   */
  setAccounts(accounts: readonly Account[]): void {
    this.settings = { ...this.settings, accounts: accounts.map((account) => ({ ...account, folders: [...account.folders] })) };
  }

  /**
   * Run state-changing work one job at a time.
   *
   * The scheduled poll and IDLE wake-ups both end in filterFresh -> dispatch.
   * Interleaved, two of them could pass isSeen for the same message before
   * either marks it, and an outbox flush could resend a notification another
   * job is pushing at that moment. IMAP fetching stays outside this section so
   * a wake-up is not held up by a long poll.
   */
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.chain.then(work);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /**
   * Fetch new mail from all target folders for one account.
   *
   * Cursors are not persisted here. They advance only after triage and delivery,
   * so an interruption cannot silently skip a batch.
   */
  async collectAccount(
    account: Account,
    budget: MessageBudget,
  ): Promise<CollectAccountResult> {
    const messages: MailMessage[] = [];
    const cursors: PendingCursor[] = [];
    const failures: string[] = [];
    const deadLetters: FetchFailure[] = [];
    const client = await connect(account, { purpose: 'the poll' });

    try {
      const folders = await targetFolders(client, account);
      if (folders.length === 0) {
        const failure = `no selectable folders to scan; configured folders: ${account.folders.join(', ')}`;
        log.error(`[${account.name}] ${failure}`);
        return { messages, cursors, failures: [failure] };
      }
      log.info(
        `[${account.name}] scanning folders: ${folders
          .map((f) => `${f.path}${f.isSpam ? ' (spam)' : ''}`)
          .join(', ')}`,
      );

      for (const folder of folders) {
        if (budget.remaining <= 0) break;
        const saved = this.state.getCursor(account.username, folder.path);
        const cursor: FolderCursor | undefined = saved
          ? { uidValidity: saved.uidValidity, lastUid: saved.lastUid }
          : undefined;
        try {
          const result = await fetchNew(client, account, folder, cursor, budget);
          messages.push(...result.messages);
          deadLetters.push(...result.failures);
          if (result.cursor) cursors.push([account.username, folder.path, result.cursor.uidValidity, result.cursor.lastUid]);
        } catch (error) {
          failures.push(`${folder.path}: ${error}`);
          log.error(`[${account.name}/${folder.path}] fetch failed: ${error}`);
        }
      }
      // After the inbound folders, on the same connection, with a budget of its own.
      const sent = await this.collectSent(client, account);
      return { messages, cursors, failures, deadLetters, ...(sent ? { sent } : {}) };
    } finally {
      await client.logout().catch(() => undefined);
    }
  }

  /**
   * Read what is new in the mailbox's Sent folder, for the conversation.
   *
   * Never a failure of the poll: a mailbox without a Sent folder is normal,
   * and one whose Sent folder cannot be read is logged and stays healthy, as
   * the mail it has to deliver does not depend on it.
   */
  private async collectSent(client: ImapFlow, account: Account): Promise<SentBatch | undefined> {
    if (!sentMailEnabled()) return undefined;
    try {
      const folder = sentFolderPath(await listFolders(client));
      if (!folder) return undefined;
      const result = await fetchSent(client, account, folder, this.state.getSentCursor(account.username));
      return { account: account.username, accountName: account.name, folder, messages: result.messages, cursor: result.cursor };
    } catch (error) {
      // A server that keeps refusing is said once, until it answers again.
      if (error instanceof SentSearchRefused && !firstRefusal(`${account.username}|${error.folder}`)) {
        log.debug(`[${account.name}] the Sent folder's server still refuses to search`);
        return undefined;
      }
      log.warn(`[${account.name}] the Sent folder could not be read this time (the poll goes on): ${String(error).slice(0, 200)}`);
      return undefined;
    }
  }

  async collectAll(stats: PollStats, accounts: readonly Account[] = this.config.accounts): Promise<Collected> {
    const limit = intEnv('MAX_CONCURRENT_ACCOUNTS', 5, 1, 64);
    const budget: MessageBudget = {
      remaining: intEnv('MAX_MESSAGES_PER_POLL_TOTAL', 500, 1),
    };
    const messages: MailMessage[] = [];
    const cursors: PendingCursor[] = [];
    const deadLetters: Array<FetchFailure & { account: string }> = [];
    const sent: SentBatch[] = [];
    const queue = [...accounts];

    const worker = async (): Promise<void> => {
      for (;;) {
        const account = queue.shift();
        if (!account) return;
        try {
          const result = await this.collectAccount(account, budget);
          const failures = result.failures ?? [];
          if (failures.length === 0) stats.accountsOk += 1;
          else {
            stats.accountsFailed += 1;
            stats.failures.push(...failures.map((failure) => `${account.name}/${failure}`));
          }
          messages.push(...result.messages);
          cursors.push(...result.cursors);
          if (result.sent) sent.push(result.sent);
          metrics.addCounter('mailsift.accounts.processed', 1, {
            provider: account.provider,
            outcome: failures.length === 0 ? 'success' : 'partial_failure',
          });
          for (const dead of result.deadLetters ?? []) {
            deadLetters.push({ ...dead, account: account.username });
          }
          const healthTask = failures.length
            ? health.recordAccountFailure(this.state, this.sink, account, failures.join('; '))
            : health.recordAccountSuccess(this.state, this.sink, account);
          await healthTask.catch((e) => log.error(`Failed to send account health notice: ${e}`));
        } catch (error) {
          stats.accountsFailed += 1;
          stats.failures.push(`${account.name}: ${error}`);
          metrics.addCounter('mailsift.accounts.processed', 1, { provider: account.provider, outcome: 'failure' });
          // Not connected because the service is stopping (a restart for a setting saved, say), it says nothing
          // about the mailbox: counted, two such in a row would send an outage alert, and a recovery after the start.
          if (error instanceof ShuttingDownError) {
            log.info(`[${account.name}] cut off by the service stopping; not counted against the mailbox: ${error}`);
            continue;
          }
          log.error(`[${account.name}] account processing failed: ${error}`);
          // Account loss must be visible; silent monitoring gaps are unacceptable.
          await health
            .recordAccountFailure(this.state, this.sink, account, error)
            .catch((e) => log.error(`Failed to send account failure alert: ${e}`));
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, worker));
    stats.fetched = messages.length;
    return { messages, cursors, deadLetters, ...(sent.length ? { sent } : {}) };
  }

  /**
   * Keep only unseen messages. Marking is deferred until dispatch completes.
   * Deduplicate within a poll because one message may appear in two folders.
   */
  filterFresh(messages: MailMessage[]): MailMessage[] {
    const batch = new Set<string>();
    const fresh: MailMessage[] = [];
    for (const message of messages) {
      const key = dedupKey(message);
      // Seen, or filed by the owner by hand from a folder listed live: not new mail either way.
      if (batch.has(key) || this.state.isSeen(key) || this.state.filedByOwner(key)) continue;
      batch.add(key);
      fresh.push(message);
    }
    return fresh;
  }

  private triageRules() {
    const feedback = this.state.feedbackRuleHints(2);
    return {
      ...this.config.rules,
      feedbackAlwaysImportant: feedback.alwaysImportant,
      feedbackNeverImportant: feedback.neverImportant,
      selfAddresses: suppressSelfForwards() ? this.config.accounts.map((a) => a.username) : [],
    };
  }

  /** Build transient LLM context from locally stored summaries and snippets. */
  private triageThreadContexts(messages: MailMessage[]): ReadonlyMap<MailMessage, ThreadContextEntry[]> {
    const limit = threadContextLimit();
    const contexts = new Map<MailMessage, ThreadContextEntry[]>();
    if (limit === 0) return contexts;

    const historyByThread = new Map<string, ThreadContextEntry[]>();
    const previousInBatch = new Map<string, ThreadContextEntry[]>();
    const ordered = messages.map((message, index) => ({ message, index, time: Date.parse(message.date) }))
      .sort((a, b) => {
        const timeA = Number.isFinite(a.time) ? a.time : 0;
        const timeB = Number.isFinite(b.time) ? b.time : 0;
        return timeA - timeB || a.index - b.index;
      });

    for (const { message } of ordered) {
      if (!message.threadKey) continue;
      const key = JSON.stringify([message.account, message.threadKey]);
      let history = historyByThread.get(key);
      if (!history) {
        history = this.state.getThreadContext(message.account, message.threadKey, limit)
          .reverse()
          .map((row) => ({
            subject: row.subject ?? '',
            from: row.senderName ? `${row.senderName} <${row.sender ?? ''}>` : row.sender ?? '',
            date: row.mailDate ?? row.createdAt,
            summary: row.summary ?? '',
            snippet: row.snippet ?? '',
          }))
          .filter((entry) => entry.summary || entry.snippet);
        historyByThread.set(key, history);
      }

      const earlier = previousInBatch.get(key) ?? [];
      const entries = [...history, ...earlier].slice(-limit);
      if (entries.length) contexts.set(message, entries);

      const sensitive = sensitiveKindOf(message.subject, message.body);
      const current: ThreadContextEntry = {
        subject: sensitive ? SENSITIVE_WORDS[sensitive].hidden : message.subject,
        from: `${message.fromName} <${message.fromAddr}>`,
        date: message.date,
        summary: '',
        snippet: sensitive ? '' : snippet(message),
      };
      previousInBatch.set(key, [...earlier, current].slice(-limit));
    }
    return contexts;
  }

  /**
   * Send what waits in the outbox and is due, between polls: a hold that
   * ended, a message an agent gave back or handed over, a retry whose time
   * came. Takes its turn with the polls, so a notification is never sent by
   * two of them at once.
   */
  flushDue(): Promise<void> {
    return this.exclusive(() => this.flushNotificationOutbox());
  }

  private async flushNotificationOutbox(): Promise<void> {
    // Failed deliveries carry a durable next_attempt_at timestamp. Only due
    // entries are sent here; recovery_status still exposes delayed entries.
    for (const entry of this.state.pendingNotifications(50, true)) {
      // The owner saw this message in the page while its notification waited
      // for a retry. Put off: it waits for the time they chose, when the
      // reminder comes too. Dealt with: telling them now would be noise, and
      // so would listing it again in a digest that may already have gone out.
      const row = this.state.getMail(entry.notificationKey);
      if (row?.handledAt) {
        // As if it had been answered elsewhere: withheld, with its digest
        // line, so putting it back returns it to the queue whoever dealt with it.
        this.state.withholdNotification(entry.notificationKey);
        continue;
      }
      if (row?.snoozedUntil && Date.parse(row.snoozedUntil) > Date.now()) {
        this.state.deferNotification(entry.notificationKey, row.snoozedUntil);
        continue;
      }
      // An agent has the message, or its hold was moved since this entry was
      // read: it waits for the time on the row, which is when the owner is told.
      if (row?.notifyAt && Date.parse(row.notifyAt) > Date.now()) {
        this.state.deferNotification(entry.notificationKey, row.notifyAt);
        continue;
      }
      // Answered from another client while its notification waited: dealt
      // with, and the notification dropped with its digest line.
      if (row && this.answeredAlready(entry.notificationKey, entry.message.subject, true)) continue;
      const outcome = await this.sink.push(entry.message, entry.result);
      if (outcome === 'delivered') {
        this.state.markNotificationDelivered(entry.notificationKey);
        this.state.clearDigest([entry.notificationKey]);
        metrics.addCounter('mailsift.notifications.delivered', 1, { channel: 'outbox_retry' });
      } else if (outcome === 'declined') {
        // Policy, not a failure: every later retry would decline it too. Make
        // sure the digest really does carry it before dropping the only other
        // copy: a crash between enqueueNotification and queueDigest leaves a
        // row whose message is marked seen and queued nowhere. upsertDigest
        // also refreshes any digest copy to match the final notification.
        this.state.upsertDigest(entry.notificationKey, digest.toDigestItem(entry.message, entry.result));
        this.state.dropNotification(entry.notificationKey);
        log.info(`Every output declines ${entry.notificationKey}; left to the digest.`);
      } else {
        this.state.markNotificationFailed(entry.notificationKey, 'sink delivery failed');
        metrics.addCounter('mailsift.notifications.failed', 1, { channel: 'outbox_retry' });
      }
    }
  }

  private outcomeFields(message: MailMessage, result: TriageResult) {
    return {
      messageId: message.messageId,
      ...(message.threadKey ? { threadKey: message.threadKey } : {}),
      accountLabel: message.accountLabel,
      sender: message.fromAddr,
      senderName: message.fromName,
      folder: message.folder,
      inSpam: message.inSpam,
      // Its place in the folder, so the reader can fetch it later without searching.
      ...(message.uid > 0 && message.uidValidity ? { uid: message.uid, uidValidity: message.uidValidity } : {}),
      category: result.category,
      summary: result.summary,
      reason: result.reason,
      deadline: result.deadline,
      decidedBy: result.decidedBy,
      mailDate: message.date,
      snippet: snippet(message),
      // The code is shown in the web view; it never reaches the LLM or the
      // webhook payload, both of which still hide verification content.
      ...(result.sensitiveVerification && result.verificationCode
        ? { verificationCode: result.verificationCode }
        : {}),
      ...(message.attachmentManifest ? { attachmentManifest: message.attachmentManifest } : {}),
    };
  }

  /** Revisit only fallback mail that is still waiting in the daily digest. */
  private async retriageFallbackDigest(stats: PollStats, rules: Rules): Promise<void> {
    const rows = this.state.fallbackDigestRows();
    if (rows.length === 0) return;

    const messages: MailMessage[] = rows.map((row) => {
      const account = this.config.accounts.find((candidate) => candidate.username === row.account);
      const body = row.snippet ?? '';
      return {
        account: row.account,
        accountLabel: row.accountLabel ?? row.account,
        provider: account?.provider ?? '',
        folder: row.folder ?? '',
        inSpam: row.inSpam,
        uid: 0,
        messageId: row.messageId ?? `<${row.dedupKey}>`,
        ...(row.threadKey ? { threadKey: row.threadKey } : {}),
        subject: row.subject ?? '',
        fromAddr: row.sender ?? '',
        fromName: row.senderName ?? '',
        toAddrs: [],
        date: row.mailDate ?? row.createdAt,
        body,
        hasAttachments: Boolean(row.attachmentManifest?.items.length),
        ...(row.attachmentManifest ? { attachmentManifest: row.attachmentManifest } : {}),
        // Recipients and List-Unsubscribe were not retained in local state.
        listUnsubscribe: false,
      };
    });

    const llmOutcomes: Array<unknown | null> = [];
    const results = await triage(messages, rules, (error) => llmOutcomes.push(error));
    for (const outcome of llmOutcomes) {
      try {
        if (outcome) await health.recordLlmFailure(this.state, this.sink, outcome);
        else await health.recordLlmSuccess(this.state, this.sink);
      } catch (error) {
        log.error(`Failed to send LLM availability alert during recovery re-triage: ${error}`);
      }
    }

    const pushLimit = pushThreshold();
    const digestThreshold =
      IMPORTANCE_RANK[(process.env.DIGEST_MIN_IMPORTANCE ?? 'info') as Importance] ?? 0;
    for (const [index, [message, result]] of results.entries()) {
      // A failed retry leaves the original fallback decision and digest entry
      // untouched so a later recovery can try it again. Mail handled locally
      // (a code, a sign-in link) never needed the model, and re-reading its
      // hidden placeholder would only lose the code that was stored.
      if (result.decidedBy === 'fallback' || result.sensitiveVerification) continue;

      const key = rows[index]!.dedupKey;
      const safeMessage = result.sensitiveVerification
        ? { ...message, subject: SENSITIVE_WORDS[result.sensitiveKind ?? 'code'].subject, body: '' }
        : message;
      const forwardedCopy = Boolean(isSelfForward(message, rules));
      // Seen in the page meanwhile: a message put off is not announced before
      // its time, by any output, and one already dealt with not at all. Its
      // new verdict is kept. Read again now, not as it was before the model
      // was asked: the owner may have acted on it while the backlog was judged.
      const row = this.state.getMail(key) ?? rows[index]!;
      const putOffUntil = !row.handledAt && row.snoozedUntil && Date.parse(row.snoozedUntil) > Date.now()
        ? row.snoozedUntil : undefined;
      const wouldPush = !forwardedCopy && effectiveRank(message, result) >= pushLimit;
      const shouldPush = wouldPush && !row.handledAt && !putOffUntil;
      const fields = this.outcomeFields(safeMessage, result);

      metrics.addCounter('mailsift.messages.triaged', 1, {
        provider: message.provider,
        importance: result.importance,
        decided_by: result.decidedBy,
      });

      if (forwardedCopy) {
        this.state.recordOutcome(key, result.importance, false, fields);
        this.state.clearDigest([key]);
        continue;
      }

      // Answered from another client while it waited for its verdict: a reply
      // read from Sent while it was out of the queue was not held against it
      // then, so it is now, before anything is said about it.
      if (!row.handledAt && (wouldPush || rank(result) >= IMPORTANCE_RANK.warning)
        && this.answeredAlready(key, safeMessage.subject, wouldPush)) {
        this.state.recordOutcome(key, result.importance, false, fields);
        continue;
      }
      // Marked done while it waited: the notification it is now owed is
      // withheld, as for one answered elsewhere, and so is its digest line.
      if (row.handledAt && wouldPush) {
        this.state.recordOutcome(key, result.importance, false, fields);
        this.state.withholdNotification(key);
        continue;
      }

      if (shouldPush) {
        const outboxMessage = { ...safeMessage, body: snippet(safeMessage) };
        this.state.enqueueNotification(key, outboxMessage, result);
        const outcome = await this.sink.push(safeMessage, result);
        if (outcome === 'delivered') {
          this.state.markNotificationDelivered(key);
          this.state.clearDigest([key]);
          this.state.recordOutcome(key, result.importance, true, fields);
          metrics.addCounter('mailsift.notifications.delivered', 1, { channel: 'recovery_retriage' });
          stats.pushed += 1;
          if (message.inSpam) stats.spamRescued += 1;
        } else if (outcome === 'declined') {
          this.state.dropNotification(key);
          this.state.recordOutcome(key, result.importance, false, fields);
          this.state.upsertDigest(key, digest.toDigestItem(safeMessage, result));
          stats.queued += 1;
          log.info(`Recovery push was declined; kept the updated digest entry: ${safeMessage.subject}`);
        } else {
          this.state.markNotificationFailed(key, 'sink delivery failed');
          this.state.recordOutcome(key, result.importance, false, fields);
          this.state.upsertDigest(key, digest.toDigestItem(safeMessage, result));
          metrics.addCounter('mailsift.notifications.failed', 1, { channel: 'recovery_retriage' });
          stats.queued += 1;
          log.warn(`Recovery push failed; kept the updated digest entry: ${safeMessage.subject}`);
        }
        continue;
      }

      // Waits in the outbox for the time the owner chose, and goes out then
      // on the outputs that have no reminder of their own. That is its only
      // way out: listed in a digest meanwhile, it would be announced early and
      // then again. The flush files it in the digest if every output declines.
      if (wouldPush && putOffUntil) {
        this.state.enqueueNotification(key, { ...safeMessage, body: snippet(safeMessage) }, result);
        this.state.deferNotification(key, putOffUntil);
        this.state.recordOutcome(key, result.importance, false, fields);
        this.state.clearDigest([key]);
        continue;
      }
      this.state.recordOutcome(key, result.importance, false, fields);
      if (message.inSpam || rank(result) >= digestThreshold) {
        this.state.upsertDigest(key, digest.toDigestItem(safeMessage, result));
      } else {
        this.state.clearDigest([key]);
      }
    }
    const retriaged = results.filter(([, result]) => result.decidedBy !== 'fallback' && !result.sensitiveVerification).length;
    log.info(`Re-triaged ${retriaged}/${rows.length} fallback digest messages after LLM recovery.`);
  }

  async dispatch(messages: MailMessage[], stats: PollStats): Promise<void> {
    if (messages.length === 0) return;

    const pushLimit = pushThreshold();
    const digestThreshold =
      IMPORTANCE_RANK[(process.env.DIGEST_MIN_IMPORTANCE ?? 'info') as Importance] ?? 0;

    const wasUnavailable = Boolean(this.state.getMeta(health.LLM_FAIL_COUNT_KEY));
    const llmOutcomes: Array<unknown | null> = [];
    const onLlmResult = (error: unknown | null): void => { llmOutcomes.push(error); };
    const deciderOutcomes: Array<unknown | null> = [];
    const onDeciderResult = (error: unknown | null): void => { deciderOutcomes.push(error); };

    const rules = this.triageRules();
    const threadContexts = this.triageThreadContexts(messages);
    for (const [message, result] of await triage(messages, rules, onLlmResult, threadContexts, onDeciderResult)) {
      metrics.addCounter('mailsift.messages.triaged', 1, {
        provider: message.provider,
        importance: result.importance,
        decided_by: result.decidedBy,
      });
      const safeMessage = result.sensitiveVerification
        ? { ...message, subject: SENSITIVE_WORDS[result.sensitiveKind ?? 'code'].subject, body: '' }
        : message;
      // Create the seen row before the outcome. An interruption before completion
      // leaves the message eligible for the next poll.
      const key = dedupKey(message);
      this.state.markSeen(key, safeMessage.account, safeMessage.subject);
      const fields = this.outcomeFields(safeMessage, result);

      // A copy forwarded in from another monitored mailbox is never notified,
      // whatever the thresholds say. The guard used to sit only on the
      // below-threshold branch, so a spam bonus or PUSH_MIN_IMPORTANCE=info
      // let the second notification through after all.
      const forwardedCopy = Boolean(isSelfForward(message, rules));
      const wouldPush = !forwardedCopy && effectiveRank(message, result) >= pushLimit;
      // Already answered from another mail client (the answer is in Sent):
      // stored as dealt with, never notified and not listed in the digest,
      // and still eligible for the queue if it is put back when it was owed a
      // notification. Warnings are looked at whatever PUSH_MIN_IMPORTANCE
      // says: a browser that asked for warnings is told of them by Web Push,
      // which leaves a handled row alone. See StateStore.answerStored.
      if (!forwardedCopy && (wouldPush || rank(result) >= IMPORTANCE_RANK.warning)
        && this.answeredAlready(key, safeMessage.subject, wouldPush, message.messageId)) {
        this.state.recordOutcome(key, result.importance, false, fields);
        continue;
      }
      if (wouldPush) {
        // Persist a bounded, resendable copy before the external write. The
        // outbox is at-least-once: a crash after provider acceptance and before
        // the delivered mark can still duplicate a notification, so adapters
        // should use notificationKey for idempotency where supported.
        const outboxMessage = { ...safeMessage, body: snippet(safeMessage) };
        this.state.enqueueNotification(key, outboxMessage, result);
        // An agent is listening: it has the first look. The notification
        // waits in the outbox for the hold to end and goes out then, unless
        // the agent settles the message, takes it or hands it over first.
        // The outbox is its only way out meanwhile, as for a message put off:
        // listed in a digest too, it would be announced twice. A code is
        // never held: it is worth something for minutes.
        const heldUntil = result.sensitiveVerification ? undefined : holdUntil(this.state);
        if (heldUntil) {
          this.state.recordOutcome(key, result.importance, false, fields);
          this.state.holdNotification(key, heldUntil);
          stats.held += 1;
          requestWake('first_look');
          continue;
        }
        const outcome = await this.sink.push(safeMessage, result);
        if (outcome === 'delivered') {
          this.state.markNotificationDelivered(key);
          metrics.addCounter('mailsift.notifications.delivered', 1, { channel: 'realtime' });
          stats.pushed += 1;
          if (message.inSpam) stats.spamRescued += 1;
        } else if (outcome === 'declined') {
          // No retry can change an output's own policy, so drop the queued copy
          // rather than leaving a notification that can never be delivered.
          this.state.dropNotification(key);
          log.info(`Every output declined the message; queued for digest: ${safeMessage.subject}`);
        } else {
          this.state.markNotificationFailed(key, 'sink delivery failed');
          metrics.addCounter('mailsift.notifications.failed', 1, { channel: 'realtime' });
          log.warn(`Delivery failed; queued for digest: ${safeMessage.subject}`);
        }
        this.state.recordOutcome(key, result.importance, outcome === 'delivered', fields);
        if (outcome === 'delivered') continue;
        // Undelivered and already marked seen, so the digest is its only route.
        this.state.queueDigest(key, digest.toDigestItem(safeMessage, result));
        stats.queued += 1;
        continue;
      }

      this.state.recordOutcome(key, result.importance, false, fields);
      // A copy forwarded in from another monitored mailbox adds nothing to the
      // digest: the original was triaged at its source, so it was either
      // notified already or is listed here itself. Repeating it only crowds out
      // mail that has not been seen. The row stays, so list_mail still finds it.
      if (forwardedCopy) continue;
      // Always include spam in the digest: it is the category most likely to hide
      // an important message.
      if (message.inSpam || rank(result) >= digestThreshold) {
        this.state.queueDigest(key, digest.toDigestItem(safeMessage, result));
        stats.queued += 1;
      }
    }

    // Triage calls run sequentially, so replay their availability events in
    // order after all of this batch's outcomes have been committed. A final
    // successful call is the recovery boundary for the fallback digest sweep.
    for (const outcome of llmOutcomes) {
      try {
        if (outcome) await health.recordLlmFailure(this.state, this.sink, outcome);
        else await health.recordLlmSuccess(this.state, this.sink);
      } catch (error) {
        log.error(`Failed to send LLM availability alert: ${error}`);
      }
    }
    // One verdict per dispatch, a failure if any batch failed. A backfill runs
    // many batches, and replaying each in turn let a flaky decision service
    // send "off" and "restored" back to back within one poll.
    if (deciderOutcomes.length > 0) {
      const failure = deciderOutcomes.find((outcome) => outcome);
      try {
        if (failure) await health.recordDeciderFailure(this.state, this.sink, failure);
        else await health.recordDeciderSuccess(this.state, this.sink);
      } catch (error) {
        log.error(`Failed to send decider availability alert: ${error}`);
      }
    }
    if (wasUnavailable && llmOutcomes.length > 0 && llmOutcomes.at(-1) === null) {
      await this.retriageFallbackDigest(stats, rules);
    }
  }

  /** The owner's own addresses: an answer that went only to these answered nobody. */
  private ownAddresses(): string[] {
    return this.config.accounts.map((account) => account.username.trim().toLowerCase());
  }

  /**
   * Whether a message about to be put before the owner was answered already
   * (see StateStore.answerStored); if so it is dealt with and nothing more is
   * said about it. A failure to tell is a no, and is logged. `subject` is the
   * one safe to log: a code's is hidden.
   */
  private answeredAlready(key: string, subject: string, withheld: boolean, messageId?: string): boolean {
    try {
      const answered = this.state.answerStored(key, this.ownAddresses(), withheld, messageId);
      if (answered) log.info(`Already answered from another client; dealt with, not notified: ${subject}`);
      return answered;
    } catch (error) {
      log.warn(`Checking for an answer in Sent failed (the message is handled as usual): ${String(error).slice(0, 160)}`);
      return false;
    }
  }

  /**
   * Store what the poll read from each Sent folder, and move its cursor.
   *
   * Before the received mail of the same poll is dispatched, so that a
   * message answered from another client before the poll saw it is stored
   * as dealt with rather than notified. Each mailbox on its own: one that
   * fails is logged and read again next time, and the poll goes on.
   */
  private storeSent(batches: readonly SentBatch[]): void {
    for (const batch of batches) {
      try {
        let stored = 0;
        for (const message of batch.messages) if (this.state.recordSent(message).inserted) stored += 1;
        this.state.saveSentCursor(batch.account, batch.cursor);
        if (batch.messages.length) {
          log.info(`[${batch.accountName}/${batch.folder}] read ${batch.messages.length} sent messages, ${stored} new`);
        }
      } catch (error) {
        log.warn(`[${batch.accountName}/${batch.folder}] storing sent mail failed (the poll goes on): ${String(error).slice(0, 200)}`);
      }
    }
  }

  /**
   * Hold the sent mail stored so far against the queue: after the received
   * mail of the same poll is stored, so an answer to a message that arrived
   * in this very poll is found too.
   */
  private answerFromSent(): void {
    try {
      const handled = this.state.answerFromSent(this.ownAddresses());
      if (handled.length) log.info(`Answered from another client: ${handled.length} message(s) taken off the queue`);
    } catch (error) {
      log.warn(`Holding sent mail against the queue failed (the poll goes on): ${String(error).slice(0, 200)}`);
    }
  }

  /** Prune old seen records once per day. */
  private maybePrune(): void {
    const keepDays = intEnv('STATE_RETENTION_DAYS', 90);
    if (keepDays <= 0) return;
    const today = new Date().toISOString().slice(0, 10);
    if (this.state.getMeta(PRUNE_KEY) === today) return;
    try {
      const removed = this.state.prune(keepDays);
      this.state.setMeta(PRUNE_KEY, today);
      if (removed) log.info(`Pruned ${removed} records older than ${keepDays} days`);
    } catch (error) {
      log.warn(`State pruning failed (poll continues): ${error}`);
    }
  }

  /** Deduplicate, triage, deliver, then advance cursors. Call inside exclusive(). */
  private async commit(collected: Collected, stats: PollStats, quietWhenEmpty = false): Promise<void> {
    this.storeSent(collected.sent ?? []);
    const fresh = this.filterFresh(collected.messages);
    stats.fresh = fresh.length;

    if (fresh.length) await this.dispatch(fresh, stats);
    else if (!quietWhenEmpty) log.info('No new messages in this poll.');
    this.answerFromSent();

    for (const dead of collected.deadLetters ?? []) {
      this.state.recordDeadLetter({
        account: dead.account,
        folder: dead.folder,
        uidValidity: dead.uidValidity,
        uid: dead.uid,
        messageId: dead.messageId,
        subject: dead.subject,
        reason: dead.reason,
      });
      metrics.addCounter('mailsift.dead_letters.created', 1, { reason: dead.reason.includes('size') ? 'oversized' : 'parse' });
    }

    // Only after triage and delivery complete are these UIDs safe to advance.
    // If dispatch throws, the next poll retries them.
    for (const [account, folder, uidValidity, lastUid] of collected.cursors) {
      this.state.advanceCursor(account, folder, uidValidity, lastUid);
    }
  }

  async pollOnce(): Promise<PollStats> {
    const stats = newStats();
    const started = performance.now();
    metrics.addCounter('mailsift.polls.started');
    // Drain first: retrying a queued notification needs no IMAP state, so a
    // provider that accepts the connection and then stops responding must not
    // hold up deliveries that are already waiting.
    await this.exclusive(() => this.flushNotificationOutbox());
    const collected = await this.collectAll(stats);

    return this.exclusive(async () => {
      await this.commit(collected, stats);

      // Without an external sink the digest remains available from the local
      // triaged mail and can be delivered if an output is added later.
      if (this.sink.configured && digest.shouldSend(this.state)) await digest.sendDigest(this.state, this.sink);

      this.maybePrune();

      const stuck = this.state.countUndispatched();
      if (stuck) {
        log.warn(
          `${stuck} messages are marked without a triage result (likely interrupted). ` +
            'Run node dist/src/main.js --recover to retry them.',
        );
      }

      // Write the heartbeat last: a poll stuck in IMAP must not appear healthy.
      this.state.setMeta(HEARTBEAT_KEY, new Date().toISOString());
      // Tell an outside monitor the loop is alive; not awaited, never throws.
      void pingHeartbeat();
      metrics.recordHistogram('mailsift.poll.duration_ms', performance.now() - started);
      metrics.addCounter('mailsift.polls.completed');
      log.info(summarizeStats(stats));
      return stats;
    });
  }

  /**
   * Check these mailboxes now, apart from the scheduled poll: ones just added
   * or changed, which should not wait out the interval for their first check.
   * Each one's health is recorded as a poll records it; the digest, the
   * pruning and the heartbeat stay the scheduled poll's, which checks them all.
   */
  async pollAccounts(accounts: readonly Account[]): Promise<PollStats> {
    const stats = newStats();
    if (accounts.length === 0) return stats;
    const collected = await this.collectAll(stats, accounts);
    return this.exclusive(async () => {
      await this.commit(collected, stats, true);
      log.info(`Checked ${accounts.map((account) => account.name).join(', ')} as just saved | ${summarizeStats(stats)}`);
      return stats;
    });
  }

  /**
   * Fetch one folder on an already open connection and run it through the pipeline.
   *
   * This is the IDLE wake-up path. A folder without a cursor is left to the
   * scheduled poll, whose bounded lookback handles first contact, so a wake-up
   * during the initial backfill cannot double it. So is a cursor whose
   * UIDVALIDITY no longer matches the folder the listener has open: starting
   * over takes where the folder ended as it was opened (fetchNew), and on a
   * listener's connection, open for a while, that would count mail that came
   * since as already there. The poll opens the folder afresh.
   */
  async pollFolder(account: Account, folder: Folder, client: ImapFlow): Promise<PollStats> {
    const stats = newStats();
    const cursor = this.state.getCursor(account.username, folder.path);
    const open = client.mailbox;
    const validity = typeof open === 'object' && open && open.path === folder.path ? String(open.uidValidity ?? '') : '';
    if (!cursor || (validity && cursor.uidValidity !== validity)) {
      log.info(`[${account.name}/${folder.path}] ${cursor ? 'the folder was rebuilt' : 'no cursor yet'}; leaving the first scan to the scheduled poll`);
      return stats;
    }
    const result = await fetchNew(client, account, folder, cursor);
    stats.accountsOk = 1;
    stats.fetched = result.messages.length;

    return this.exclusive(async () => {
      await this.commit(
        {
          messages: result.messages,
          cursors: result.cursor ? [[account.username, folder.path, result.cursor.uidValidity, result.cursor.lastUid]] : [],
          deadLetters: result.failures.map((failure) => ({ ...failure, account: account.username })),
        },
        stats,
        true,
      );
      this.state.setMeta(idleWakeKey(account.username, folder.path), new Date().toISOString());
      log.info(`[${account.name}/${folder.path}] IDLE wake-up | ${summarizeStats(stats)}`);
      return stats;
    });
  }
}
