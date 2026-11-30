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
 */
import type { StateStore } from '../services/state.js';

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

/** Write one row. Failing to write it must never undo what it records: the caller has already done the thing. */
export function record(store: StateStore, entry: LedgerInput): number | undefined {
  try {
    const result = store.sql.prepare(
      `INSERT INTO ledger (at, actor, op, outcome, dedup_key, account, target, detail, reason, proposal_id, via)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      entry.at ?? new Date().toISOString(), entry.actor.slice(0, 80), entry.op.slice(0, 80), entry.outcome,
      cut(entry.key, 1400), cut(entry.account, 320), cut(entry.target, 500),
      entry.detail && Object.keys(entry.detail).length ? JSON.stringify(entry.detail).slice(0, 2000) : null,
      cut(entry.reason, 500), entry.proposalId ?? null, cut(entry.via, 20),
    );
    store.touch();
    return Number(result.lastInsertRowid);
  } catch (error) {
    console.error(`The ledger row for ${entry.op} could not be written: ${String(error).slice(0, 160)}`);
    return undefined;
  }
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
