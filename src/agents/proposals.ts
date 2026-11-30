/**
 * Proposals: what an agent wanted to do and may not do alone.
 *
 * An agent whose grant stands on `ask` does not act. The operation it called,
 * with the arguments it gave and its reason, is kept here, and the owner sees
 * it in the page as something waiting for their word: one tap carries it out
 * exactly as it was asked, another turns it down. Until then nothing has
 * changed anywhere.
 *
 * A proposal is carried out by the gate, as the agent, with the arguments
 * kept: every check the operation makes runs then, against the mailbox as it
 * is at that moment. So a proposal about a message that has since moved fails
 * as the call would have, and says why.
 *
 * What is kept is what was asked, which for a letter is the letter. It is the
 * owner's own unsent mail and is stored like the rest of it, for as long as
 * the proposal is.
 */
import type { StateStore } from '../services/state.js';

export type ProposalStatus = 'pending' | 'approved' | 'rejected' | 'withdrawn' | 'expired' | 'failed';

export interface Proposal {
  id: number;
  createdAt: string;
  /** The agent's name (not `agent:<name>`). */
  agent: string;
  op: string;
  args: Record<string, unknown>;
  /** The stored message it is about, when it is about one. */
  key: string | null;
  account: string | null;
  /** What it would do, in a phrase the page can show. */
  title: string;
  reason: string;
  status: ProposalStatus;
  decidedAt: string | null;
  decidedBy: string | null;
  decisionNote: string | null;
  /** What carrying it out answered, or the error it failed with. */
  result: unknown;
  expiresAt: string;
}

/** A proposal nobody decided is dropped after a week: by then the mail it was about has moved on. */
export const PROPOSAL_DAYS = 7;
/** What one agent may have waiting. More than this is not a queue the owner will read. */
export const MAX_PENDING_PER_AGENT = 200;
/** A proposal carries its arguments whole; a letter with files of its own stays under this. */
export const MAX_PROPOSAL_BYTES = 3 * 1024 * 1024;

const now = (): string => new Date().toISOString();

function toProposal(raw: Record<string, unknown>): Proposal {
  const parse = (value: unknown): unknown => {
    if (typeof value !== 'string' || !value) return null;
    try { return JSON.parse(value) as unknown; } catch { return null; }
  };
  return {
    id: Number(raw['id']),
    createdAt: String(raw['created_at']),
    agent: String(raw['agent']),
    op: String(raw['op']),
    args: (parse(raw['args']) as Record<string, unknown> | null) ?? {},
    key: (raw['dedup_key'] as string) ?? null,
    account: (raw['account'] as string) ?? null,
    title: String(raw['title'] ?? ''),
    reason: String(raw['reason'] ?? ''),
    status: String(raw['status']) as ProposalStatus,
    decidedAt: (raw['decided_at'] as string) ?? null,
    decidedBy: (raw['decided_by'] as string) ?? null,
    decisionNote: (raw['decision_note'] as string) ?? null,
    result: parse(raw['result']),
    expiresAt: String(raw['expires_at']),
  };
}

const COLUMNS =
  'id, created_at, agent, op, args, dedup_key, account, title, reason, status, decided_at, decided_by, decision_note, result, expires_at';

export class ProposalError extends Error {
  override readonly name = 'ProposalError';
  constructor(readonly code: 'too_many' | 'too_large' | 'no_proposal' | 'decided' | 'not_yours', message: string) {
    super(message);
  }
}

/**
 * Keep what an agent asked for. The same call asked again while the first
 * still waits is the same proposal, not a second one: a model that repeats
 * itself must not fill the owner's queue.
 */
export function fileProposal(
  store: StateStore,
  input: { agent: string; op: string; args: Record<string, unknown>; key?: string | null; account?: string | null; title: string; reason?: string },
): { proposal: Proposal; again: boolean } {
  const args = JSON.stringify(input.args);
  if (Buffer.byteLength(args, 'utf8') > MAX_PROPOSAL_BYTES) {
    throw new ProposalError('too_large', 'what was asked is too large to keep as a proposal');
  }
  const same = store.sql.prepare(
    `SELECT ${COLUMNS} FROM proposals WHERE agent = ? AND op = ? AND status = 'pending' AND args = ? LIMIT 1`,
  ).get(input.agent, input.op, args) as Record<string, unknown> | undefined;
  if (same) return { proposal: toProposal(same), again: true };
  const waiting = store.sql.prepare(`SELECT COUNT(*) AS n FROM proposals WHERE agent = ? AND status = 'pending'`)
    .get(input.agent) as Record<string, unknown>;
  if (Number(waiting['n'] ?? 0) >= MAX_PENDING_PER_AGENT) {
    throw new ProposalError('too_many', `${input.agent} already has ${MAX_PENDING_PER_AGENT} proposals waiting for the owner`);
  }
  const at = now();
  const result = store.sql.prepare(
    `INSERT INTO proposals (created_at, agent, op, args, dedup_key, account, title, reason, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    at, input.agent, input.op, args, input.key ?? null, input.account ?? null, input.title.slice(0, 300),
    (input.reason ?? '').slice(0, 500), new Date(Date.parse(at) + PROPOSAL_DAYS * 86_400_000).toISOString(),
  );
  store.touch();
  return { proposal: getProposal(store, Number(result.lastInsertRowid))!, again: false };
}

export function getProposal(store: StateStore, id: number): Proposal | undefined {
  const raw = store.sql.prepare(`SELECT ${COLUMNS} FROM proposals WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
  return raw ? toProposal(raw) : undefined;
}

export interface ProposalQuery {
  /** `pending` (the default), one status, or `all`. */
  status?: ProposalStatus | 'all' | undefined;
  agent?: string | undefined;
  key?: string | undefined;
  before?: number | undefined;
  limit?: number | undefined;
}

/** Proposals, newest first; those still waiting unless said otherwise. */
export function listProposals(store: StateStore, query: ProposalQuery = {}): Proposal[] {
  const where: string[] = [];
  const params: Array<string | number> = [];
  const status = query.status ?? 'pending';
  if (status !== 'all') { where.push('status = ?'); params.push(status); }
  if (query.agent) { where.push('agent = ?'); params.push(query.agent); }
  if (query.key) { where.push('dedup_key = ?'); params.push(query.key); }
  if (query.before !== undefined) { where.push('id < ?'); params.push(query.before); }
  return (
    store.sql.prepare(
      `SELECT ${COLUMNS} FROM proposals ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`,
    ).all(...params, Math.max(1, Math.min(Math.floor(query.limit ?? 50), 200))) as Array<Record<string, unknown>>
  ).map(toProposal);
}

export function pendingCount(store: StateStore, agent?: string): number {
  const row = (agent
    ? store.sql.prepare(`SELECT COUNT(*) AS n FROM proposals WHERE status = 'pending' AND agent = ?`).get(agent)
    : store.sql.prepare(`SELECT COUNT(*) AS n FROM proposals WHERE status = 'pending'`).get()) as Record<string, unknown> | undefined;
  return Number(row?.['n'] ?? 0);
}

/**
 * Write down what became of a proposal. Only one that still waits can be
 * decided, or one that was tried and failed, which the owner may try again
 * or turn down after all.
 */
export function settleProposal(
  store: StateStore, id: number,
  outcome: { status: Exclude<ProposalStatus, 'pending'>; by: string; note?: string | undefined; result?: unknown },
): Proposal {
  const before = getProposal(store, id);
  if (!before) throw new ProposalError('no_proposal', `there is no proposal ${id}`);
  if (before.status !== 'pending' && before.status !== 'failed') {
    throw new ProposalError('decided', `proposal ${id} was already ${before.status}`);
  }
  store.sql.prepare(
    `UPDATE proposals SET status = ?, decided_at = ?, decided_by = ?, decision_note = ?, result = ?, told_agent = 0 WHERE id = ?`,
  ).run(
    outcome.status, now(), outcome.by, outcome.note ? outcome.note.slice(0, 500) : null,
    outcome.result === undefined ? null : JSON.stringify(outcome.result).slice(0, 20_000), id,
  );
  store.touch();
  return getProposal(store, id)!;
}

/** The agent takes back what it asked for, while nobody has decided it. */
export function withdrawProposal(store: StateStore, id: number, agent: string): Proposal {
  const before = getProposal(store, id);
  if (!before) throw new ProposalError('no_proposal', `there is no proposal ${id}`);
  if (before.agent !== agent) throw new ProposalError('not_yours', `proposal ${id} is another agent's`);
  if (before.status !== 'pending') throw new ProposalError('decided', `proposal ${id} was already ${before.status}`);
  return settleProposal(store, id, { status: 'withdrawn', by: `agent:${agent}` });
}

/** Drop the proposals nobody decided in their week. Returns how many. */
export function expireProposals(store: StateStore, at: string = now()): number {
  const result = store.sql.prepare(
    `UPDATE proposals SET status = 'expired', decided_at = ?, decided_by = 'mailsift' WHERE status = 'pending' AND expires_at <= ?`,
  ).run(at, at);
  const changed = Number(result.changes);
  if (changed > 0) store.touch();
  return changed;
}

/**
 * What became of an agent's proposals since it last asked: each is given to
 * it once. This is how an agent learns what the owner said yes and no to,
 * and in which words.
 */
export function decisionsFor(store: StateStore, agent: string, limit = 50): Proposal[] {
  const rows = (
    store.sql.prepare(
      `SELECT ${COLUMNS} FROM proposals WHERE agent = ? AND status NOT IN ('pending', 'withdrawn') AND told_agent = 0
       ORDER BY decided_at ASC, id ASC LIMIT ?`,
    ).all(agent, limit) as Array<Record<string, unknown>>
  ).map(toProposal);
  if (rows.length) {
    const mark = store.sql.prepare('UPDATE proposals SET told_agent = 1 WHERE id = ?');
    for (const row of rows) mark.run(row.id);
  }
  return rows;
}

/** Whether an agent has decisions it has not been given yet: what makes a waiting list_work answer. */
export function hasUntoldDecisions(store: StateStore, agent: string): boolean {
  return store.sql.prepare(
    `SELECT 1 FROM proposals WHERE agent = ? AND status NOT IN ('pending', 'withdrawn') AND told_agent = 0 LIMIT 1`,
  ).get(agent) !== undefined;
}
