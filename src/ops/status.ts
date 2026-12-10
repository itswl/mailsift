/**
 * The status operations: dead letters and recovery, and service health.
 *
 * Defined here, in their own file like the work, leash and page families,
 * instead of in the catalogue's long buildCatalogue: everything they need
 * arrives on the Builder. What is here needs only the store and the health
 * counters — no message is touched, which is why this family was the safe
 * first of the remaining ones to move.
 */
import {  z  } from 'zod';
import {  envRaw, envTextOpt  } from '../env.js';
import type {  Builder  } from './catalogue.js';
import type {  NotificationOutboxRow, StateStore  } from '../services/state.js';
import {  loadConfig  } from '../config.js';
import { 
  ACCOUNT_LAST_ERROR_KEY, ACCOUNT_LAST_FAILURE_KEY, ACCOUNT_LAST_SUCCESS_KEY,
  accountAlertThreshold, DECIDER_FAIL_COUNT_KEY, FAIL_COUNT_KEY, LLM_FAIL_COUNT_KEY,
 } from '../services/health.js';
import {  deciderConfigured  } from '../services/decider.js';
import {  pushThreshold, resolveLlmBaseUrl, spamBonus, spamBonusWarning, suppressSelfForwards  } from '../services/triage.js';
import {  retryAttempts  } from '../services/delivery.js';
import {  HEARTBEAT_KEY, IDLE_WAKE_KEY  } from '../services/watcher.js';
import {  idleEnabled, idleFolderTokens  } from '../imap/idle.js';
import {  ledgerChainStatus  } from '../agents/ledger.js';
import {  intEnv  } from '../env.js';

/** One queued notification as the status operations show it. */
function outboxSummary(row: NotificationOutboxRow, store: StateStore): Record<string, unknown> {
  // Held for a message the owner put off: waiting for the time chosen, not failing.
  const mail = store.getMail(row.notificationKey);
  const held = mail && !mail.handledAt && mail.snoozedUntil && Date.parse(mail.snoozedUntil) > Date.now()
    ? mail.snoozedUntil : undefined;
  return {
    ...(held ? { heldUntil: held } : {}),
    notificationKey: row.notificationKey,
    createdAt: row.createdAt,
    attempts: row.attempts,
    lastError: row.lastError,
    nextAttemptAt: row.nextAttemptAt,
    account: row.message.account,
    subject: row.message.subject,
    sender: row.message.fromAddr,
    inSpam: row.message.inSpam,
    importance: row.result.importance,
    category: row.result.category,
    decidedBy: row.result.decidedBy,
  };
}

/** The status operations: dead letters, recovery, and health. */
export function defineStatus(b: Builder): void {
  const { store, define } = b;
  const json = (value: unknown): unknown => value;

  define(
    'list_dead_letters',
    {
      description:
        'List messages that were explicitly skipped because they were oversized or could not be parsed. ' +
        'These records are excluded from normal triage but remain visible for recovery and investigation.',
      inputSchema: { limit: z.number().int().positive().max(200).default(50) },
    },
    async (args) => {
      const deadLetters = store.listDeadLetters(args.limit);
      return json({ count: deadLetters.length, deadLetters });
    },
  );

  define(
    'recovery_status',
    {
      description:
        'Show account health timelines, folder UID progress, the dead-letter backlog, and the ' +
        'notifications still queued for retry, including each next attempt time. A queued entry means delivery genuinely ' +
        'failed (an output declining a message under its own threshold settles it instead of queueing it), unless it ' +
        'has heldUntil: then the owner put the message off, and its notification waits for that time on purpose.',
      inputSchema: {
        deadLetterLimit: z.number().int().positive().max(200).default(50),
        outboxLimit: z.number().int().positive().max(200).default(50),
      },
    },
    async (args) => {
      const accounts = loadConfig().accounts.map((account) => ({
        name: account.name,
        address: account.username,
        consecutiveFailures: Number(store.getMeta(FAIL_COUNT_KEY + account.username) ?? 0),
        lastSuccessAt: store.getMeta(ACCOUNT_LAST_SUCCESS_KEY + account.username) ?? null,
        lastFailureAt: store.getMeta(ACCOUNT_LAST_FAILURE_KEY + account.username) ?? null,
        lastError: store.getMeta(ACCOUNT_LAST_ERROR_KEY + account.username) ?? null,
      }));
      const deadLetters = store.listDeadLetters(args.deadLetterLimit);
      const outbox = store.pendingNotifications(args.outboxLimit);
      return json({
        accounts,
        cursors: store.listCursors(),
        deadLetters,
        deadLetterCount: deadLetters.length,
        notificationOutbox: outbox.map((row) => outboxSummary(row, store)),
        notificationOutboxPending: store.notificationOutboxPending(),
      });
    },
  );

  // Rewinding a cursor costs a re-fetch and a repeat notification rather than
  // a lasting policy change, but it still writes, so it moves with feedback.
  {
    define(
      'retry_dead_letter',
      {
        description: 'Requeue one explicitly skipped message by rewinding its folder cursor. The next poll will retry it.',
        inputSchema: { deadKey: z.string().min(1).max(500) },
      },
      async (args) => json({ deadKey: args.deadKey, requeued: store.retryDeadLetter(args.deadKey) }),
    );
  }

  define(
    'health',
    {
      description:
        'Show service health: last poll, account outages, LLM status, and digest backlog. ' +
        'Check this first when investigating a missing notification.',
      inputSchema: {},
    },
    async () => {
      const last = store.getMeta(HEARTBEAT_KEY);
      const ageSeconds = last ? Math.round((Date.now() - new Date(last).valueOf()) / 1000) : null;
      const interval = intEnv('POLL_INTERVAL_SECONDS', 300, 1);

      const failing: Array<Record<string, unknown>> = [];
      try {
        for (const account of loadConfig().accounts) {
          const count = store.getMeta(FAIL_COUNT_KEY + account.username);
          if (count) {
            failing.push({
              account: account.name,
              consecutiveFailures: Number(count),
              lastSuccessAt: store.getMeta(ACCOUNT_LAST_SUCCESS_KEY + account.username) || null,
            });
          }
        }
      } catch (error) {
        failing.push({ error: String(error) });
      }
      // Keyed by account and folder, because listeners are per folder: a single
      // per-account entry let a healthy listener vouch for a dead sibling.
      const idleWakes: Record<string, string> = {};
      for (const row of store.listMeta(IDLE_WAKE_KEY)) {
        idleWakes[row.key.slice(IDLE_WAKE_KEY.length)] = row.value;
      }

      return json({
        lastPollAt: last ?? null,
        lastPollAgeSeconds: ageSeconds,
        pollIntervalSeconds: interval,
        // A fresh heartbeat alone is not health: it is written after every
        // poll, including one in which a mailbox could not be read.
        healthy: ageSeconds !== null && ageSeconds <= interval * 3 + 120
          && !failing.some((entry) => Number(entry['consecutiveFailures'] ?? 0) >= accountAlertThreshold()),
        // The ledger's hash chain, verified on read: a broken chain means a
        // row was rewritten or removed outside mailsift (see agents/ledger.ts).
        ledgerChain: (() => { const s = ledgerChainStatus(store); return { ok: s.ok, sealedRows: s.sealed, ...(s.brokenId ? { brokenAtRow: s.brokenId } : {}) }; })(),
          failingAccounts: failing,
        llm: {
          model: envTextOpt('LLM_MODEL') ?? null,
          endpoint: (() => {
            try {
              return resolveLlmBaseUrl();
            } catch {
              return null;
            }
          })(),
          consecutiveFailures: Number(store.getMeta(LLM_FAIL_COUNT_KEY) ?? 0),
        },
        decider: {
          configured: deciderConfigured(),
          consecutiveFailures: Number(store.getMeta(DECIDER_FAIL_COUNT_KEY) || 0),
        },
        idle: { enabled: idleEnabled(), folders: idleFolderTokens(), lastWakeAt: idleWakes },
        // The thresholds that decide whether a message is notified. Without
        // them "why was I not told about this" cannot be answered from here.
        delivery: {
          pushMinImportance: envRaw('PUSH_MIN_IMPORTANCE', 'warning'),
          pushMinRank: pushThreshold(),
          spamRankBonus: spamBonus(),
          spamBonusWarning: spamBonusWarning() ?? null,
          digestMinImportance: envRaw('DIGEST_MIN_IMPORTANCE', 'info'),
          feishuMinImportanceOverride: envTextOpt('FEISHU_MIN_IMPORTANCE') ?? null,
          webhookMinImportanceOverride: envTextOpt('WEBHOOK_MIN_IMPORTANCE') ?? null,
          suppressSelfForwards: suppressSelfForwards(),
          sinkRetryAttempts: retryAttempts(),
        },
        digestPending: store.digestPending(),
        notificationOutboxPending: store.notificationOutboxPending(),
        notificationOutboxDelayed: store.notificationOutboxDelayed(),
      });
    },
  );
}
