import { chmodSync } from 'node:fs';
import { VERIFICATION_SUMMARY_PREFIX } from '../../imap/message.js';
import type { DatabaseSync } from './shared.js';
import { ATTENTION_SINCE_KEY, KEPT_BACKFILL_KEY, LOCAL_LABEL_MIGRATION_KEY, SENT_TWINS_KEY, now } from './shared.js';
import type { MetaStore } from './meta.js';

/**
 * The schema, its additive migrations, and the one-time data fixes.
 *
 * Runs only when the probe finds the file behind (see services/state.ts):
 * every statement here is idempotent, so the probe only has to be honest.
 */
/**
 * The state file holds tokens' hashes, proposal arguments and the ledger:
 * owner-read only, whatever umask the process started with (the settings
 * store already narrows its own file; the WAL sidecars are this file's too).
 */
export function restrictDbPermissions(path: string): void {
  if (path === ':memory:') return;
  for (const suffix of ['', '-wal', '-shm']) {
    try { chmodSync(`${path}${suffix}`, 0o600); } catch { /* not created yet */ }
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS cursors (
  account TEXT NOT NULL, folder TEXT NOT NULL,
  uid_validity TEXT NOT NULL, last_uid INTEGER NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY (account, folder)
);
CREATE TABLE IF NOT EXISTS seen (
  dedup_key TEXT PRIMARY KEY, account TEXT NOT NULL, account_label TEXT,
  message_id TEXT, thread_key TEXT, subject TEXT, sender TEXT, sender_name TEXT,
  folder TEXT, in_spam INTEGER NOT NULL DEFAULT 0,
  importance TEXT, category TEXT, summary TEXT, reason TEXT, deadline TEXT,
  decided_by TEXT, pushed INTEGER NOT NULL DEFAULT 0,
  mail_date TEXT, snippet TEXT, attachments_json TEXT, verification_code TEXT, handled_at TEXT,
  uid INTEGER, uid_validity TEXT, snoozed_until TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS digest_queue (
  dedup_key TEXT PRIMARY KEY, payload TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS dead_letter (
  dead_key TEXT PRIMARY KEY, account TEXT NOT NULL, folder TEXT NOT NULL,
  uid_validity TEXT NOT NULL, uid INTEGER NOT NULL, message_id TEXT,
  subject TEXT, reason TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS notification_outbox (
  notification_key TEXT PRIMARY KEY, payload TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT, next_attempt_at TEXT, created_at TEXT NOT NULL, delivered_at TEXT
);
CREATE TABLE IF NOT EXISTS feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT, message_id TEXT NOT NULL, dedup_key TEXT,
  label TEXT NOT NULL, note TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS mcp_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT NOT NULL, client TEXT, target TEXT,
  success INTEGER NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS mail_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL, message_id TEXT NOT NULL,
  action TEXT NOT NULL, source_folder TEXT, destination_folder TEXT,
  success INTEGER NOT NULL, error TEXT, client TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS digest_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, sent_at TEXT NOT NULL, items TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL,
  level TEXT NOT NULL DEFAULT 'warning', codes INTEGER NOT NULL DEFAULT 1, lang TEXT NOT NULL DEFAULT 'en',
  label TEXT, origin TEXT, created_at TEXT NOT NULL, last_ok_at TEXT, failures INTEGER NOT NULL DEFAULT 0,
  credential TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_seen_created ON seen (created_at);
CREATE INDEX IF NOT EXISTS idx_seen_importance ON seen (importance);
CREATE INDEX IF NOT EXISTS idx_mail_actions_created ON mail_actions (created_at);
CREATE TABLE IF NOT EXISTS owner_filed (
  dedup_key TEXT PRIMARY KEY, account TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sent_mail (
  id INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL, account_label TEXT,
  message_id TEXT NOT NULL, thread_key TEXT NOT NULL, in_reply_to TEXT, answers TEXT,
  subject TEXT, from_addr TEXT, from_name TEXT, recipients TEXT NOT NULL DEFAULT '[]',
  mail_date TEXT, body TEXT NOT NULL DEFAULT '',
  attachment_count INTEGER NOT NULL DEFAULT 0, attachment_names TEXT NOT NULL DEFAULT '[]',
  folder TEXT, uid INTEGER, uid_validity TEXT, source TEXT NOT NULL,
  checked_at TEXT, answered_key TEXT, created_at TEXT NOT NULL,
  UNIQUE (account, message_id)
);
CREATE INDEX IF NOT EXISTS idx_sent_thread ON sent_mail (thread_key, mail_date);
CREATE INDEX IF NOT EXISTS idx_sent_date ON sent_mail (mail_date);
CREATE INDEX IF NOT EXISTS idx_sent_unchecked ON sent_mail (id) WHERE checked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_sent_answers ON sent_mail (account, answers);
CREATE TABLE IF NOT EXISTS sent_cursors (
  account TEXT PRIMARY KEY, folder TEXT NOT NULL, uid_validity TEXT NOT NULL, last_uid INTEGER NOT NULL,
  backfill_below INTEGER NOT NULL DEFAULT 0, backfill_left INTEGER NOT NULL DEFAULT 0, backfill_since TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agents (
  name TEXT PRIMARY KEY, token_hash TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '',
  grants TEXT NOT NULL DEFAULT '{}', wake_url TEXT NOT NULL DEFAULT '', wake_token TEXT,
  created_at TEXT NOT NULL, rotated_at TEXT, revoked_at TEXT, expires_at TEXT, last_seen_at TEXT, last_work_at TEXT,
  last_wake_at TEXT, last_wake_ok INTEGER, last_wake_error TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_token ON agents (token_hash) WHERE token_hash != '';
CREATE TABLE IF NOT EXISTS ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL, op TEXT NOT NULL,
  outcome TEXT NOT NULL, dedup_key TEXT, account TEXT, target TEXT, detail TEXT, reason TEXT,
  proposal_id INTEGER, via TEXT, prev_hash TEXT, hash TEXT
);
CREATE INDEX IF NOT EXISTS idx_ledger_at ON ledger (at);
CREATE INDEX IF NOT EXISTS idx_ledger_key ON ledger (dedup_key, id) WHERE dedup_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ledger_actor ON ledger (actor, id);
CREATE TABLE IF NOT EXISTS proposals (
  id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL, agent TEXT NOT NULL, op TEXT NOT NULL,
  args TEXT NOT NULL, dedup_key TEXT, account TEXT, title TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending', decided_at TEXT, decided_by TEXT, decision_note TEXT,
  result TEXT, expires_at TEXT NOT NULL, told_agent INTEGER NOT NULL DEFAULT 0, args_bytes INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_proposals_status ON proposals (status, id);
CREATE INDEX IF NOT EXISTS idx_proposals_key ON proposals (dedup_key, id) WHERE dedup_key IS NOT NULL;
`;

export function schemaIsCurrent(db: DatabaseSync): boolean {
      try {
        const objects = db.prepare(
          "SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'",
        ).all() as Array<Record<string, unknown>>;
        const tables = new Set<string>();
        const indexes = new Set<string>();
        for (const row of objects) {
          if (row['type'] === 'table') tables.add(String(row['name']));
          else if (row['type'] === 'index') indexes.add(String(row['name']));
        }
        const needTables = ['cursors', 'seen', 'digest_queue', 'dead_letter', 'notification_outbox', 'feedback',
          'mcp_audit', 'mail_actions', 'meta', 'digest_log', 'push_subscriptions', 'owner_filed', 'sent_mail',
          'sent_cursors', 'agents', 'ledger', 'proposals'];
        if (needTables.some((name) => !tables.has(name))) return false;
        const needIndexes = ['idx_seen_created', 'idx_seen_importance', 'idx_mail_actions_created', 'idx_sent_thread',
          'idx_sent_date', 'idx_sent_unchecked', 'idx_sent_answers', 'idx_agents_token', 'idx_ledger_at', 'idx_ledger_key',
          'idx_ledger_actor', 'idx_proposals_status', 'idx_proposals_key', 'idx_outbox_retry', 'idx_seen_thread',
          'idx_seen_snoozed', 'idx_seen_message_id', 'idx_feedback_label', 'idx_seen_place', 'idx_seen_notify',
          'idx_seen_taken', 'idx_seen_handed'];
        if (needIndexes.some((name) => !indexes.has(name))) return false;
        const columnsOf = (table: string): Set<string> => new Set(
          (db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>)
            .map((column) => String(column['name'])),
        );
        const seen = columnsOf('seen');
        const needSeen = ['attachments_json', 'thread_key', 'verification_code', 'handled_at', 'code_expires_at', 'uid',
          'uid_validity', 'snoozed_until', 'kept_at', 'withheld', 'done_by_spam', 'notify_at', 'taken_by', 'taken_until',
          'handed_at', 'handed_by', 'handed_reason', 'handled_by', 'handled_note'];
        if (needSeen.some((name) => !seen.has(name))) return false;
        if (!columnsOf('notification_outbox').has('next_attempt_at')) return false;
        if (!columnsOf('mcp_audit').has('target')) return false;
        if (!columnsOf('mail_actions').has('client')) return false;
        if (!columnsOf('feedback').has('counts')) return false;
        const agentCols = columnsOf('agents');
        if (!agentCols.has('last_work_at') || !agentCols.has('expires_at')) return false;
        const ledger = columnsOf('ledger');
        if (!ledger.has('prev_hash') || !ledger.has('hash')) return false;
        if (!columnsOf('proposals').has('args_bytes')) return false;
        const stamps = db.prepare('SELECT key FROM meta WHERE key IN (?, ?, ?, ?)').all(
          LOCAL_LABEL_MIGRATION_KEY, KEPT_BACKFILL_KEY, SENT_TWINS_KEY, ATTENTION_SINCE_KEY,
        ) as Array<Record<string, unknown>>;
        return stamps.length === 4;
      } catch {
        return false;
      }
}

export function initializeSchema(db: DatabaseSync, meta: MetaStore, hooks: { backfillKeptAt: () => void; mergeStoredTwins: () => void }): void {
      db.exec(SCHEMA);
      // Additive migration for databases created before attachment metadata was
      // exposed. Multiple service processes may open the same DB concurrently.
      const seenColumns = db.prepare('PRAGMA table_info(seen)').all() as Array<Record<string, unknown>>;
      for (const [name, definition] of [
        ['attachments_json', 'TEXT'], ['thread_key', 'TEXT'], ['verification_code', 'TEXT'], ['handled_at', 'TEXT'], ['code_expires_at', 'TEXT'],
        ['uid', 'INTEGER'], ['uid_validity', 'TEXT'], ['snoozed_until', 'TEXT'],
        ['kept_at', 'TEXT'], ['withheld', 'INTEGER NOT NULL DEFAULT 0'], ['done_by_spam', 'INTEGER NOT NULL DEFAULT 0'],
        // Run by agents: when the owner is to be told, who has the message, who handed it over, who settled it.
        ['notify_at', 'TEXT'], ['taken_by', 'TEXT'], ['taken_until', 'TEXT'],
        ['handed_at', 'TEXT'], ['handed_by', 'TEXT'], ['handed_reason', 'TEXT'],
        ['handled_by', 'TEXT'], ['handled_note', 'TEXT'],
      ] as const) {
        if (seenColumns.some((column) => column['name'] === name)) continue;
        try {
          db.exec(`ALTER TABLE seen ADD COLUMN ${name} ${definition}`);
        } catch (error) {
          if (!String(error).toLowerCase().includes('duplicate column name')) throw error;
        }
      }
      const outboxColumns = db.prepare('PRAGMA table_info(notification_outbox)').all() as Array<Record<string, unknown>>;
      if (!outboxColumns.some((column) => column['name'] === 'next_attempt_at')) {
        try {
          db.exec('ALTER TABLE notification_outbox ADD COLUMN next_attempt_at TEXT');
        } catch (error) {
          if (!String(error).toLowerCase().includes('duplicate column name')) throw error;
        }
      }
      const auditColumns = db.prepare('PRAGMA table_info(mcp_audit)').all() as Array<Record<string, unknown>>;
      if (!auditColumns.some((column) => column['name'] === 'target')) {
        try {
          db.exec('ALTER TABLE mcp_audit ADD COLUMN target TEXT');
        } catch (error) {
          if (!String(error).toLowerCase().includes('duplicate column name')) throw error;
        }
      }
      const actionColumns = db.prepare('PRAGMA table_info(mail_actions)').all() as Array<Record<string, unknown>>;
      if (!actionColumns.some((column) => column['name'] === 'client')) {
        try {
          db.exec('ALTER TABLE mail_actions ADD COLUMN client TEXT');
        } catch (error) {
          if (!String(error).toLowerCase().includes('duplicate column name')) throw error;
        }
      }
      // The ledger's hash chain (agents/ledger.ts): each row seals the one
      // before it, so a rewritten or deleted history stops verifying. Rows from
      // before the chain carry no hash and are the chain's genesis.
      // The plaintext size of a proposal's (sealed) arguments, for the waiting
      // budget: sealed text is base64 and would overstate every letter by a third.
      const proposalColumns = db.prepare('PRAGMA table_info(proposals)').all() as Array<Record<string, unknown>>;
      if (!proposalColumns.some((column) => column['name'] === 'args_bytes')) {
        try {
          db.exec('ALTER TABLE proposals ADD COLUMN args_bytes INTEGER NOT NULL DEFAULT 0');
        } catch (error) {
          if (!String(error).toLowerCase().includes('duplicate column name')) throw error;
        }
      }
      const ledgerColumns = db.prepare('PRAGMA table_info(ledger)').all() as Array<Record<string, unknown>>;
      for (const name of ['prev_hash', 'hash']) {
        if (ledgerColumns.some((column) => column['name'] === name)) continue;
        try {
          db.exec(`ALTER TABLE ledger ADD COLUMN ${name} TEXT`);
        } catch (error) {
          if (!String(error).toLowerCase().includes('duplicate column name')) throw error;
        }
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_outbox_retry ON notification_outbox (delivered_at, next_attempt_at, created_at)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_seen_thread ON seen (thread_key, created_at)');
      // Only the few rows with a reminder are in it, which is what the waker
      // and the list of what is put off look for.
      db.exec('CREATE INDEX IF NOT EXISTS idx_seen_snoozed ON seen (snoozed_until) WHERE snoozed_until IS NOT NULL');
      // A reply found in Sent names the message it answers by Message-ID, and
      // a record is looked up by one; without this each lookup reads every row.
      db.exec('CREATE INDEX IF NOT EXISTS idx_seen_message_id ON seen (message_id)');
      // The rules read feedback by label on every poll.
      db.exec('CREATE INDEX IF NOT EXISTS idx_feedback_label ON feedback (label, dedup_key)');
      // A message listed live is matched to the record stored at its very place.
      db.exec('CREATE INDEX IF NOT EXISTS idx_seen_place ON seen (account, folder, uid, uid_validity)');
      // The few rows somebody is waiting to be told of, an agent has, or an agent handed over: what the
      // clock looks for every few seconds, and what the queue adds to mail that was notified.
      db.exec('CREATE INDEX IF NOT EXISTS idx_seen_notify ON seen (notify_at) WHERE notify_at IS NOT NULL');
      db.exec('CREATE INDEX IF NOT EXISTS idx_seen_taken ON seen (taken_until) WHERE taken_by IS NOT NULL');
      db.exec('CREATE INDEX IF NOT EXISTS idx_seen_handed ON seen (handed_at) WHERE handed_at IS NOT NULL');
      // Whether a feedback vote counts toward a sender rule: the owner's do, and an agent's only while it may change rules.
      const feedbackColumns = db.prepare('PRAGMA table_info(feedback)').all() as Array<Record<string, unknown>>;
      if (!feedbackColumns.some((column) => column['name'] === 'counts')) {
        try {
          db.exec('ALTER TABLE feedback ADD COLUMN counts INTEGER NOT NULL DEFAULT 1');
        } catch (error) {
          if (!String(error).toLowerCase().includes('duplicate column name')) throw error;
        }
      }
      // When an agent last asked for work: what makes it one the first look is held for (added after the agents table).
      const agentColumns = db.prepare('PRAGMA table_info(agents)').all() as Array<Record<string, unknown>>;
      if (!agentColumns.some((column) => column['name'] === 'last_work_at')) {
        try {
          db.exec('ALTER TABLE agents ADD COLUMN last_work_at TEXT');
        } catch (error) {
          if (!String(error).toLowerCase().includes('duplicate column name')) throw error;
        }
      if (!agentColumns.some((column) => column['name'] === 'expires_at')) {
        try {
          db.exec('ALTER TABLE agents ADD COLUMN expires_at TEXT');
        } catch (error) {
          if (!String(error).toLowerCase().includes('duplicate column name')) throw error;
        }
      }
      }
      // Before 0.1.98, code mail mailsift handled itself was labelled
      // 'fallback', which reads as a failed model and made it a candidate for
      // re-triage after an LLM outage, where its stored code was lost. It was
      // judged locally; say so, once.
      if (meta.getMeta(LOCAL_LABEL_MIGRATION_KEY) === undefined) {
        db.prepare(`UPDATE seen SET decided_by = 'local' WHERE decided_by = 'fallback' AND summary LIKE ?`)
          .run(`${VERIFICATION_SUMMARY_PREFIX}%`);
        meta.setMeta(LOCAL_LABEL_MIGRATION_KEY, new Date().toISOString());
      }
      // Stamped the first time a release with the queue opens the database, so
      // the queue starts at the upgrade rather than at the first visit after it.
      // Read first: a write that changes nothing would still queue behind the
      // poller's lock, and this runs once per process anyway.
      // The owner's decisions about a message from before kept_at existed are in
      // the audit: read once, so a reply in Sent dated before one of them (the
      // first look back reads a month) never overrides it.
      if (meta.getMeta(KEPT_BACKFILL_KEY) === undefined && meta.casMeta(KEPT_BACKFILL_KEY, undefined, now())) {
        hooks.backfillKeptAt();
      }
      // Letters stored twice by 0.1.122 to 0.1.126, once as they left and once from Sent under the id the
      // provider gave them: made one, once.
      if (meta.getMeta(SENT_TWINS_KEY) === undefined && meta.casMeta(SENT_TWINS_KEY, undefined, now())) {
        hooks.mergeStoredTwins();
      }
      if (meta.getMeta(ATTENTION_SINCE_KEY) === undefined) {
        db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)').run(ATTENTION_SINCE_KEY, now());
      }
}
