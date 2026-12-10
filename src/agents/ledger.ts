/**
 * The ledger: who did what, in which name, and why.
 *
 * Every change made through an operation leaves a row here, whoever made it:
 * the owner in the page, an agent through MCP or the API, or mailsift itself
 * when it tells the owner of a message or gives back one an agent held too
 * long. An agent's act is not the owner's, and the ledger keeps them apart: it
 * is how the owner sees what was done in their name, and the story the reader
 * shows under a message.
 *
 * `outcome` says what came of it:
 * - `done`: it stands.
 * - `asked`: the agent may not do it alone; it waits as a proposal.
 * - `refused`: the agent is not granted it.
 * - `failed`: it was tried and did not work.
 *
 * A row names the message it is about by its key, and carries a few plain
 * fields of what was done (`detail`): which action, to which folder, until
 * when. Never the text of a message, and never who a letter went to; the
 * letter itself is kept with the conversation, where the owner's own mail is.
 * The access audit (every call, reads included) is a different table and
 * stays what it was.
 *
 * The rows are sealed into a chain: each carries the previous row's hash and
 * its own, over its plain fields. Rewriting a row, or deleting one from the
 * middle, breaks verification (`ledgerChainStatus`, shown by `health`);
 * prune() moves the anchor to the newest row it removes and logs that hash,
 * so the removed stretch is witnessed outside the database too. This is
 * tamper-evidence against casual edits and stray scripts, not against a
 * writer who holds the whole database and recomputes the chain: against that
 * only an outside witness helps, and the log line is the start of one.
 */
import { createHash } from 'node:crypto';
import { LEDGER_ANCHOR_KEY, type StateStore } from '../services/state.js';
import { getLogger } from '../logger.js';

const log = getLogger('ledger');

export type Outcome = 'done' | 'asked' | 'refused' | 'failed';

export interface LedgerInput {
  actor: string;
  op: string;
  outcome: Outcome;
  key?: string | null | undefined;
  account?: string | null | undefined;
  /** What it was about when that is not a stored message: a folder, a setting's name, an agent. */
  target?: string | null | undefined;
  detail?: Record<string, unknown> | null | undefined;
  /** The actor's own words for why. */
  reason?: string | null | undefined;
  proposalId?: number | null | undefined;
  via?: string | null | undefined;
  at?: string | undefined;
}

export interface LedgerEntry {
  id: number;
  at: string;
  actor: string;
  op: string;
  outcome: Outcome;
  key: string | null;
  account: string | null;
  target: string | null;
  detail: Record<string, unknown> | null;
  reason: string | null;
  proposalId: number | null;
  via: string | null;
  /** The message it is about, as the lists show one, when it is still stored. */
  mail?: { subject: string | null; sender: string | null; senderName: string | null; importance: string | null };
}

const cut = (value: string | null | undefined, max: number): string | null =>
  value === null || value === undefined || value === '' ? null : value.slice(0, max);

/** The stored form of a row's plain fields: what is hashed is exactly what is kept. */
interface LedgerFields {
  at: string; actor: string; op: string; outcome: string;
  key: string | null; account: string | null; target: string | null;
  detail: string | null; reason: string | null; proposalId: number | null; via: string | null;
}

function ledgerHash(prev: string | null, f: LedgerFields): string {
  const parts = [prev ?? '', f.at, f.actor, f.op, f.outcome, f.key ?? '', f.account ?? '', f.target ?? '',
    f.detail ?? '', f.reason ?? '', f.proposalId === null ? '' : String(f.proposalId), f.via ?? ''];
  return createHash('sha256').update(parts.join('\x1f'), 'utf8').digest('hex');
}

/** Write one row, sealed to the row before it. Failing to write it must never undo what it records: the caller has already done the thing. */
export function record(store: StateStore, entry: LedgerInput): number | undefined {
  const fields: LedgerFields = {
    at: entry.at ?? new Date().toISOString(), actor: entry.actor.slice(0, 80), op: entry.op.slice(0, 80),
    outcome: entry.outcome,
    key: cut(entry.key, 1400), account: cut(entry.account, 320), target: cut(entry.target, 500),
    detail: entry.detail && Object.keys(entry.detail).length ? JSON.stringify(entry.detail).slice(0, 2000) : null,
    reason: cut(entry.reason, 500), proposalId: entry.proposalId ?? null, via: cut(entry.via, 20),
  };
  try {
    // Reading the previous seal and writing this row are one transaction, so
    // two writers in this process (and, via BEGIN IMMEDIATE, across them)
    // cannot both seal onto the same predecessor and fork the chain.
    const id = store.transaction(() => {
      const last = store.sql.prepare('SELECT hash FROM ledger WHERE hash IS NOT NULL ORDER BY id DESC LIMIT 1').get() as
        | Record<string, unknown> | undefined;
      const prev = typeof last?.['hash'] === 'string' ? last['hash'] : null;
      const hash = ledgerHash(prev, fields);
      const result = store.sql.prepare(
        `INSERT INTO ledger (at, actor, op, outcome, dedup_key, account, target, detail, reason, proposal_id, via, prev_hash, hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        fields.at, fields.actor, fields.op, fields.outcome, fields.key, fields.account, fields.target,
        fields.detail, fields.reason, fields.proposalId, fields.via, prev, hash,
      );
      return Number(result.lastInsertRowid);
    });
    store.touch();
    return id;
  } catch (error) {
    log.error(`The ledger row for ${entry.op} could not be written: ${String(error).slice(0, 160)}`);
    return undefined;
  }
}

/**
 * Whether the sealed rows still verify, oldest first. Rows from before the
 * chain existed carry no hash and are passed over; verification resumes from
 * prune()'s anchor when one is stored. `brokenId` names the first row that
 * does not verify: rewritten, or with a predecessor rewritten or removed.
 */
export function ledgerChainStatus(store: StateStore): { ok: boolean; rows: number; sealed: number; brokenId?: number } {
  const rows = store.sql.prepare(
    `SELECT id, at, actor, op, outcome, dedup_key, account, target, detail, reason, proposal_id, via, prev_hash, hash
     FROM ledger ORDER BY id ASC`,
  ).all() as Array<Record<string, unknown>>;
  let expected: string | null = store.getMeta(LEDGER_ANCHOR_KEY) ?? null;
  let sealed = 0;
  for (const raw of rows) {
    const hash = typeof raw['hash'] === 'string' ? raw['hash'] : null;
    if (!hash) continue;
    sealed += 1;
    const prev = typeof raw['prev_hash'] === 'string' ? raw['prev_hash'] : null;
    const id = Number(raw['id']);
    if (expected !== null && prev !== expected) return { ok: false, rows: rows.length, sealed, brokenId: id };
    const recomputed = ledgerHash(prev, {
      at: String(raw['at'] ?? ''), actor: String(raw['actor'] ?? ''), op: String(raw['op'] ?? ''),
      outcome: String(raw['outcome'] ?? ''),
      key: (raw['dedup_key'] as string) ?? null, account: (raw['account'] as string) ?? null,
      target: (raw['target'] as string) ?? null, detail: (raw['detail'] as string) ?? null,
      reason: (raw['reason'] as string) ?? null,
      proposalId: raw['proposal_id'] === null || raw['proposal_id'] === undefined ? null : Number(raw['proposal_id']),
      via: (raw['via'] as string) ?? null,
    });
    if (recomputed !== hash) return { ok: false, rows: rows.length, sealed, brokenId: id };
    expected = hash;
  }
  return { ok: true, rows: rows.length, sealed };
}

function toEntry(raw: Record<string, unknown>): LedgerEntry {
  let detail: Record<string, unknown> | null = null;
  if (typeof raw['detail'] === 'string') {
    try {
      detail = JSON.parse(raw['detail']) as Record<string, unknown>;
    } catch {
      detail = null;
    }
  }
  const entry: LedgerEntry = {
    id: Number(raw['id']),
    at: String(raw['at']),
    actor: String(raw['actor']),
    op: String(raw['op']),
    outcome: String(raw['outcome']) as Outcome,
    key: (raw['dedup_key'] as string) ?? null,
    account: (raw['account'] as string) ?? null,
    target: (raw['target'] as string) ?? null,
    detail,
    reason: (raw['reason'] as string) ?? null,
    proposalId: raw['proposal_id'] === null || raw['proposal_id'] === undefined ? null : Number(raw['proposal_id']),
    via: (raw['via'] as string) ?? null,
  };
  if (raw['m_known']) {
    entry.mail = {
      subject: (raw['m_subject'] as string) ?? null,
      sender: (raw['m_sender'] as string) ?? null,
      senderName: (raw['m_sender_name'] as string) ?? null,
      importance: (raw['m_importance'] as string) ?? null,
    };
  }
  return entry;
}

const JOINED =
  `l.id, l.at, l.actor, l.op, l.outcome, l.dedup_key, l.account, l.target, l.detail, l.reason, l.proposal_id, l.via,
   (s.dedup_key IS NOT NULL) AS m_known, s.subject AS m_subject, s.sender AS m_sender, s.sender_name AS m_sender_name,
   s.importance AS m_importance`;

export interface ActivityQuery {
  /** Rows before this id, for the next page. */
  before?: number | undefined;
  limit?: number | undefined;
  /** One actor (`owner`, `agent:<name>`, `mailsift`), or `agents` for every agent. */
  actor?: string | undefined;
  /** One message's rows. */
  key?: string | undefined;
  outcome?: Outcome | undefined;
}

/** What was done, newest first. */
export function activity(store: StateStore, query: ActivityQuery = {}): LedgerEntry[] {
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (query.before !== undefined) { where.push('l.id < ?'); params.push(query.before); }
  if (query.actor === 'agents') where.push(`l.actor LIKE 'agent:%'`);
  else if (query.actor) { where.push('l.actor = ?'); params.push(query.actor); }
  if (query.key) { where.push('l.dedup_key = ?'); params.push(query.key); }
  if (query.outcome) { where.push('l.outcome = ?'); params.push(query.outcome); }
  const limit = Math.max(1, Math.min(Math.floor(query.limit ?? 50), 200));
  return (
    store.sql.prepare(
      `SELECT ${JOINED} FROM ledger l LEFT JOIN seen s ON s.dedup_key = l.dedup_key
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY l.id DESC LIMIT ?`,
    ).all(...params, limit) as Array<Record<string, unknown>>
  ).map(toEntry);
}

/** What happened to one message, oldest first: the story under it in the reader. */
export function storyOf(store: StateStore, key: string, limit = 60): LedgerEntry[] {
  return (
    store.sql.prepare(
      `SELECT ${JOINED} FROM ledger l LEFT JOIN seen s ON s.dedup_key = l.dedup_key
       WHERE l.dedup_key = ? ORDER BY l.id ASC LIMIT ?`,
    ).all(key, Math.max(1, Math.min(limit, 200))) as Array<Record<string, unknown>>
  ).map(toEntry);
}

/** What one actor did since a time, by outcome: the line beside an agent in the page. */
export function tally(store: StateStore, actor: string, since: string): Record<Outcome, number> & { handed: number } {
  const out = { done: 0, asked: 0, refused: 0, failed: 0, handed: 0 };
  const rows = store.sql.prepare(
    'SELECT outcome, COUNT(*) AS n FROM ledger WHERE actor = ? AND at >= ? GROUP BY outcome',
  ).all(actor, since) as Array<Record<string, unknown>>;
  for (const row of rows) {
    const outcome = String(row['outcome']) as Outcome;
    if (outcome in out) out[outcome] = Number(row['n']);
  }
  const handed = store.sql.prepare(
    `SELECT COUNT(*) AS n FROM ledger WHERE actor = ? AND at >= ? AND op = 'hand_to_owner' AND outcome = 'done'`,
  ).get(actor, since) as Record<string, unknown> | undefined;
  out.handed = Number(handed?.['n'] ?? 0);
  return out;
}
