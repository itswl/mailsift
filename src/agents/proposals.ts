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
 * the proposal is — but sealed: arguments can carry a mailbox password or a
 * fresh API key, and the state database is not the encrypted settings store,
 * so a database-only leak must not hand those over. Once nothing will be
 * carried out of a proposal (turned down, taken back, lapsed), its arguments
 * are also slimmed and their secrets scrubbed: what nothing will run again
 * needs only its shape.
 */
import type { StateStore } from '../services/state.js';
import { openText, sealText } from '../services/settings-store.js';

/** The purposes these values are sealed under (bound into the authentication tag). */
const ARGS_PURPOSE = 'proposal-args';
const RESULT_PURPOSE = 'proposal-result';

/** Seal a JSON text. Legacy rows written before sealing are read as they stand. */
function sealJsonText(purpose: string, json: string): string {
  return sealText(purpose, json);
}

/** Open a sealed JSON text, or a legacy plaintext one from before sealing existed. */
function openJsonText(purpose: string, stored: string): string {
  return stored.startsWith('v1.') ? openText(purpose, stored) : stored;
}

function parseSealedJson(purpose: string, value: unknown): unknown {
  if (typeof value !== 'string' || !value) return null;
  try { return JSON.parse(openJsonText(purpose, value)) as unknown; } catch { return null; }
}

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
/** What all of one agent's waiting proposals may come to: a few letters with files, not a disk's worth. */
export const MAX_PENDING_BYTES_PER_AGENT = 32 * 1024 * 1024;
/** How many proposals one agent may file in a day, whatever became of them. */
export const MAX_FILED_PER_DAY = 500;
/** A value of a decided proposal's arguments longer than this is cut: what it was is kept, not what it carried. */
const KEPT_VALUE_CHARS = 2_000;

const now = (): string => new Date().toISOString();

function toProposal(raw: Record<string, unknown>): Proposal {
  return {
    id: Number(raw['id']),
    createdAt: String(raw['created_at']),
    agent: String(raw['agent']),
    op: String(raw['op']),
    args: (parseSealedJson(ARGS_PURPOSE, raw['args']) as Record<string, unknown> | null) ?? {},
    key: (raw['dedup_key'] as string) ?? null,
    account: (raw['account'] as string) ?? null,
    title: String(raw['title'] ?? ''),
    reason: String(raw['reason'] ?? ''),
    status: String(raw['status']) as ProposalStatus,
    decidedAt: (raw['decided_at'] as string) ?? null,
    decidedBy: (raw['decided_by'] as string) ?? null,
    decisionNote: (raw['decision_note'] as string) ?? null,
    result: parseSealedJson(RESULT_PURPOSE, raw['result']),
    expiresAt: String(raw['expires_at']),
  };
}

const COLUMNS =
  'id, created_at, agent, op, args, dedup_key, account, title, reason, status, decided_at, decided_by, decision_note, result, expires_at';

export class ProposalError extends Error {
  override readonly name = 'ProposalError';
  constructor(readonly code: 'too_many' | 'too_often' | 'too_large' | 'no_proposal' | 'decided' | 'not_yours', message: string) {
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
  // Sealed arguments never compare equal as text (each sealing has its own
  // nonce), so the duplicate check opens this agent's waiting rows for this
  // operation — at most MAX_PENDING_PER_AGENT of them — and compares the
  // arguments as asked.
  const waitingSameOp = store.sql.prepare(
    `SELECT ${COLUMNS} FROM proposals WHERE agent = ? AND op = ? AND status = 'pending'`,
  ).all(input.agent, input.op) as Array<Record<string, unknown>>;
  for (const row of waitingSameOp) {
    const stored = typeof row['args'] === 'string' ? row['args'] : '';
    let plain: string;
    try { plain = openJsonText(ARGS_PURPOSE, stored); } catch { continue; }
    if (plain === args) return { proposal: toProposal(row), again: true };
  }
  // The budget is counted in plaintext bytes (args_bytes): the sealed text
  // in the row is base64 and a third larger than what was asked. Rows from
  // before the column count at their stored length, which for them was plain.
  const waiting = store.sql.prepare(
    `SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN args_bytes > 0 THEN args_bytes ELSE length(CAST(args AS BLOB)) END), 0) AS bytes
     FROM proposals WHERE agent = ? AND status = 'pending'`,
  ).get(input.agent) as Record<string, unknown>;
  if (Number(waiting['n'] ?? 0) >= MAX_PENDING_PER_AGENT) {
    throw new ProposalError('too_many', `${input.agent} already has ${MAX_PENDING_PER_AGENT} proposals waiting for the owner`);
  }
  if (Number(waiting['bytes'] ?? 0) + Buffer.byteLength(args, 'utf8') > MAX_PENDING_BYTES_PER_AGENT) {
    throw new ProposalError('too_many', `what ${input.agent} has waiting for the owner already comes to more than it may keep waiting`);
  }
  const today = store.sql.prepare('SELECT COUNT(*) AS n FROM proposals WHERE agent = ? AND created_at > ?')
    .get(input.agent, new Date(Date.now() - 86_400_000).toISOString()) as Record<string, unknown>;
  if (Number(today['n'] ?? 0) >= MAX_FILED_PER_DAY) {
    throw new ProposalError('too_often', `${input.agent} has asked for ${MAX_FILED_PER_DAY} things in a day, the most an agent may`);
  }
  const at = now();
  const result = store.sql.prepare(
    `INSERT INTO proposals (created_at, agent, op, args, dedup_key, account, title, reason, expires_at, args_bytes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    at, input.agent, input.op, sealJsonText(ARGS_PURPOSE, args), input.key ?? null, input.account ?? null, input.title.slice(0, 300),
    (input.reason ?? '').slice(0, 500), new Date(Date.parse(at) + PROPOSAL_DAYS * 86_400_000).toISOString(),
    Buffer.byteLength(args, 'utf8'),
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
    outcome.result === undefined ? null : sealJsonText(RESULT_PURPOSE, JSON.stringify(outcome.result).slice(0, 20_000)), id,
  );
  // Nothing runs from a turned-down, taken-back or lapsed proposal's arguments
  // again, so they are slimmed and scrubbed. An approved one's are kept whole
  // (sealed, as at filing): they are the record of what was carried out. A
  // failed one's are kept whole too, because the owner may try it again.
  if (CLOSED.has(outcome.status)) slimArguments(store, [id]);
  store.touch();
  return getProposal(store, id)!;
}

/** What nothing will be carried out of: turned down, taken back, or let lapse. */
const CLOSED = new Set<ProposalStatus>(['rejected', 'withdrawn', 'expired']);

/**
 * What is kept of a proposal's arguments once nothing will be carried out of
 * it: what it was, and not what it carried. A long text is cut, and a file's
 * bytes are dropped with its name and type kept, so that an agent asking for
 * a great deal and taking it back cannot fill the disk.
 */
const SECRET_FIELD = /password|passwd|secret|token|api[_-]?key|apikey|webhook|credential|authorization/i;

/** A secret is scrubbed by name, never by length: a short password is a password whole. */
function scrubbedValue(key: string, value: unknown): unknown {
  if (!SECRET_FIELD.test(key) || typeof value !== 'string' || value === '') return value;
  return { secret: true };
}

export function slimmed(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    const scrubbed = scrubbedValue(key, value);
    if (scrubbed !== value) { out[key] = scrubbed; continue; }
    if (key === 'mailbox' && value && typeof value === 'object' && !Array.isArray(value)) {
      const mailbox = { ...(value as Record<string, unknown>) };
      mailbox['password'] = scrubbedValue('password', mailbox['password']);
      out[key] = mailbox;
      continue;
    }
    if (key === 'values' && value && typeof value === 'object' && !Array.isArray(value)) {
      out[key] = Object.fromEntries(Object.entries(value as Record<string, unknown>)
        .map(([innerKey, inner]) => [innerKey, scrubbedValue(innerKey, inner)]));
      continue;
    }
    if (key === 'attachments' && Array.isArray(value)) {
      out[key] = value.slice(0, 50).map((file) => {
        const named = file && typeof file === 'object' ? file as Record<string, unknown> : {};
        return { name: String(named['name'] ?? ''), ...(named['type'] ? { type: String(named['type']) } : {}) };
      });
      continue;
    }
    const kept = JSON.stringify(value) ?? '';
    if (kept.length <= KEPT_VALUE_CHARS) out[key] = value;
    else if (typeof value === 'string') out[key] = `${value.slice(0, KEPT_VALUE_CHARS)}…`;
    else out[key] = `(${kept.length} characters, not kept)`;
  }
  return out;
}

/** About how many bytes a file given in base64 holds. */
const decodedBytes = (data: unknown): number => (typeof data === 'string' ? Math.floor((data.replace(/=+$/, '').length * 3) / 4) : 0);

/**
 * A proposal's arguments as they are shown, to the owner deciding it and to
 * the agent that asked: every one that says what would be done, with a file
 * given as its name, type and size rather than its bytes, and a secret or a
 * password as only that one was given.
 */
export function argsInView(op: string, args: Record<string, unknown>, secret: (key: string) => boolean): Record<string, unknown> {
  const out: Record<string, unknown> = { ...args };
  if (Array.isArray(args['attachments'])) {
    out['attachments'] = args['attachments'].map((file, index) => {
      const named = file && typeof file === 'object' ? file as Record<string, unknown> : {};
      return {
        index, name: String(named['name'] ?? ''), ...(named['type'] ? { type: String(named['type']) } : {}),
        ...(typeof named['data'] === 'string' ? { size: decodedBytes(named['data']) } : {}),
      };
    });
  }
  if ((op === 'update_settings' || op === 'test_model' || op === 'test_notifications') && args['values'] && typeof args['values'] === 'object') {
    out['values'] = Object.fromEntries(Object.entries(args['values'] as Record<string, unknown>).map(([key, value]) => [
      key, secret(key) && typeof value === 'string' && value !== '' ? { secret: true } : value,
    ]));
  }
  if (op === 'manage_mailbox' && args['mailbox'] && typeof args['mailbox'] === 'object') {
    const mailbox = { ...(args['mailbox'] as Record<string, unknown>) };
    if (typeof mailbox['password'] === 'string' && mailbox['password']) mailbox['password'] = { secret: true };
    out['mailbox'] = mailbox;
  }
  // The address a provider's sign-in came back to carries its one-time code: said to be there, not shown.
  if (op === 'manage_mailbox' && typeof args['url'] === 'string' && args['url']) out['url'] = { secret: true };
  return out;
}

/**
 * The files of an owner's changed letter, where it keeps some of those the
 * agent attached: each `{ fromProposal: n }` stands for the agent's file n,
 * which the page never held, being shown it only by name.
 */
export function withAskedFiles(changes: Record<string, unknown>, asked: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(changes['attachments'])) return changes;
  const theirs = Array.isArray(asked['attachments']) ? asked['attachments'] : [];
  const files = changes['attachments'].map((file) => {
    const index = file && typeof file === 'object' ? (file as Record<string, unknown>)['fromProposal'] : undefined;
    return typeof index === 'number' ? theirs[index] : file;
  }).filter((file) => file !== undefined);
  return { ...changes, attachments: files };
}

function slimArguments(store: StateStore, ids: number[]): void {
  const read = store.sql.prepare('SELECT args FROM proposals WHERE id = ?');
  const write = store.sql.prepare('UPDATE proposals SET args = ? WHERE id = ?');
  for (const id of ids) {
    const row = read.get(id) as Record<string, unknown> | undefined;
    if (!row || typeof row['args'] !== 'string') continue;
    let args: Record<string, unknown>;
    try {
      args = JSON.parse(openJsonText(ARGS_PURPOSE, row['args'])) as Record<string, unknown>;
    } catch {
      continue; // unreadable (a lost key): leave it sealed rather than replace it with nothing
    }
    write.run(sealJsonText(ARGS_PURPOSE, JSON.stringify(slimmed(args))), id);
  }
}

/** Close an agent's proposals that wait or failed, as a revoked agent's are: taken back, and slimmed. Returns how many. */
export function withdrawAllOf(store: StateStore, agent: string, note: string): number {
  const ids = (store.sql.prepare(`SELECT id FROM proposals WHERE agent = ? AND status IN ('pending', 'failed')`).all(agent) as Array<Record<string, unknown>>)
    .map((row) => Number(row['id']));
  if (!ids.length) return 0;
  store.sql.prepare(
    `UPDATE proposals SET status = 'withdrawn', decided_at = ?, decided_by = 'mailsift', decision_note = ?
     WHERE agent = ? AND status IN ('pending', 'failed')`,
  ).run(now(), note, agent);
  slimArguments(store, ids);
  return ids.length;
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
  const ids = (store.sql.prepare(`SELECT id FROM proposals WHERE status = 'pending' AND expires_at <= ?`).all(at) as Array<Record<string, unknown>>)
    .map((row) => Number(row['id']));
  if (!ids.length) return 0;
  store.sql.prepare(
    `UPDATE proposals SET status = 'expired', decided_at = ?, decided_by = 'mailsift' WHERE status = 'pending' AND expires_at <= ?`,
  ).run(at, at);
  slimArguments(store, ids);
  store.touch();
  return ids.length;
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
