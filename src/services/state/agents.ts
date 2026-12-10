/** The access audit (mcp_audit) and observability reads over the store.
 *
 * One group's slice of the old StateStore (services/state.ts); the facade
 * there delegates to this class, and sibling groups are reached through
 * `this.store.<group>`.
 */
import { now, auditTargetValue } from './shared.js';
import type { DatabaseSync } from './shared.js';
import type { McpAuditEvent } from './types.js';
import type { StateStore } from '../state.js';

export class AgentsStore {
  constructor(private readonly db: DatabaseSync, private readonly store: StateStore) {}

  observability(): Record<string, unknown> {
    const totals = this.db.prepare(
      `SELECT COUNT(*) AS total, COALESCE(SUM(pushed), 0) AS pushed,
              COALESCE(SUM(CASE WHEN importance IS NULL THEN 1 ELSE 0 END), 0) AS undecided
       FROM seen`,
    ).get() as Record<string, unknown>;
    return {
      seenTotal: Number(totals['total']),
      pushedTotal: Number(totals['pushed']),
      undecidedTotal: Number(totals['undecided']),
      deadLetterTotal: this.store.outbox.listDeadLetters(200).length,
      notificationOutboxPending: this.store.outbox.notificationOutboxPending(),
      notificationOutboxDelayed: this.store.outbox.notificationOutboxDelayed(),
      notificationOutboxHeld: this.store.outbox.notificationOutboxHeld(),
      feedback: this.store.mail.feedbackSummary(),
      mailActionTotal: Number((this.db.prepare('SELECT COUNT(*) AS n FROM mail_actions').get() as Record<string, unknown>)['n'] ?? 0),
      mailActionFailures: Number((this.db.prepare('SELECT COUNT(*) AS n FROM mail_actions WHERE success = 0').get() as Record<string, unknown>)['n'] ?? 0),
      mcpAuditEvents: Number((this.db.prepare('SELECT COUNT(*) AS n FROM mcp_audit').get() as Record<string, unknown>)['n'] ?? 0),
      mcpAuditByAction: this.mcpAuditByAction(),
    };
  }

  /**
   * Audit rows grouped by the tool that ran.
   *
   * Without this the table is write-only: it can say how many calls arrived
   * but not whether a state-changing tool was ever among them, which is the
   * one question worth asking of it.
   */
  mcpAuditByAction(): Array<{ action: string; calls: number; failures: number; lastAt: string; clients: number }> {
    return (
      this.db
        .prepare(
          `SELECT action, COUNT(*) AS calls,
                  COALESCE(SUM(CASE WHEN success = 0 THEN 1 ELSE 0 END), 0) AS failures,
                  MAX(created_at) AS last_at, COUNT(DISTINCT client) AS clients
           FROM mcp_audit GROUP BY action ORDER BY calls DESC, action ASC`,
        )
        .all() as Array<Record<string, unknown>>
    ).map((row) => ({
      action: String(row['action']),
      calls: Number(row['calls']),
      failures: Number(row['failures']),
      lastAt: String(row['last_at'] ?? ''),
      clients: Number(row['clients']),
    }));
  }

  recordMcpAudit(action: string, client: string, success: boolean, target?: string): void {
    this.db.prepare(
      'INSERT INTO mcp_audit (action, client, target, success, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      action.slice(0, 100), client.slice(0, 100), auditTargetValue(target), success ? 1 : 0, now(),
    );
  }

  listMcpAudit(limit = 50): McpAuditEvent[] {
    const rows = this.db.prepare(
      `SELECT action, client, target, success, created_at
       FROM mcp_audit ORDER BY created_at DESC, id DESC LIMIT ?`,
    ).all(Math.max(1, Math.min(limit, 200))) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      action: String(row['action']),
      client: (row['client'] as string) ?? null,
      target: (row['target'] as string) ?? null,
      success: Boolean(row['success']),
      createdAt: String(row['created_at']),
    }));
  }

  // ---- The agents table (typed access for agents/registry.ts) ----

  private static readonly AGENT_COLUMNS =
    'name, token_hash, note, grants, wake_url, wake_token, created_at, rotated_at, revoked_at, expires_at, last_seen_at, last_work_at, last_wake_at, last_wake_ok, last_wake_error';

  agentRow(name: string): Record<string, unknown> | undefined {
    return this.db.prepare(`SELECT ${AgentsStore.AGENT_COLUMNS} FROM agents WHERE name = ?`).get(name) as Record<string, unknown> | undefined;
  }

  agentRows(): Array<Record<string, unknown>> {
    return this.db.prepare(
      `SELECT ${AgentsStore.AGENT_COLUMNS} FROM agents ORDER BY (token_hash = '') ASC, name ASC`,
    ).all() as Array<Record<string, unknown>>;
  }

  anyAgentWithToken(): boolean {
    return this.db.prepare(`SELECT 1 FROM agents WHERE token_hash != '' LIMIT 1`).get() !== undefined;
  }

  agentTokenHash(name: string): string {
    const row = this.db.prepare('SELECT token_hash FROM agents WHERE name = ?').get(name) as Record<string, unknown> | undefined;
    return String(row?.['token_hash'] ?? '');
  }

  agentRowByTokenDigest(digest: string): Record<string, unknown> | undefined {
    return this.db.prepare(`SELECT ${AgentsStore.AGENT_COLUMNS} FROM agents WHERE token_hash = ?`).get(digest) as Record<string, unknown> | undefined;
  }

  renewAgentToken(name: string, digest: string, at: string, grantsJson: string, note: string): void {
    this.db.prepare(
      `UPDATE agents SET token_hash = ?, rotated_at = ?, revoked_at = NULL, expires_at = NULL, grants = ?, note = ? WHERE name = ?`,
    ).run(digest, at, grantsJson, note, name);
  }

  insertAgent(name: string, digest: string, note: string, grantsJson: string, at: string): void {
    this.db.prepare(
      `INSERT INTO agents (name, token_hash, note, grants, created_at) VALUES (?, ?, ?, ?, ?)`,
    ).run(name, digest, note, grantsJson, at);
  }

  revokeAgentToken(name: string, at: string): void {
    this.db.prepare(`UPDATE agents SET token_hash = '', revoked_at = ? WHERE name = ?`).run(at, name);
  }

  deleteAgent(name: string): void {
    this.db.prepare('DELETE FROM agents WHERE name = ?').run(name);
  }

  setAgentGrants(name: string, grantsJson: string): void {
    this.db.prepare('UPDATE agents SET grants = ? WHERE name = ?').run(grantsJson, name);
  }

  setAgentExpiry(name: string, expiresAt: string | null): void {
    if (expiresAt === null) this.db.prepare('UPDATE agents SET expires_at = NULL WHERE name = ?').run(name);
    else this.db.prepare('UPDATE agents SET expires_at = ? WHERE name = ?').run(expiresAt, name);
  }

  setAgentWakeUrl(name: string, url: string): void {
    // A new address has not been tried: what the last one answered says nothing about it.
    this.db.prepare('UPDATE agents SET wake_url = ?, last_wake_at = NULL, last_wake_ok = NULL, last_wake_error = NULL WHERE name = ?')
      .run(url, name);
  }

  setAgentNote(name: string, note: string): void {
    this.db.prepare('UPDATE agents SET note = ? WHERE name = ?').run(note, name);
  }

  setAgentWakeToken(name: string, sealed: string | null): void {
    if (sealed === null) this.db.prepare('UPDATE agents SET wake_token = NULL WHERE name = ?').run(name);
    else this.db.prepare('UPDATE agents SET wake_token = ? WHERE name = ?').run(sealed, name);
  }

  noteAgentSeen(name: string, at: string): void {
    this.db.prepare('UPDATE agents SET last_seen_at = ? WHERE name = ?').run(at, name);
  }

  agentLastWorkAt(name: string): string | undefined {
    const known = this.db.prepare('SELECT last_work_at FROM agents WHERE name = ?').get(name) as Record<string, unknown> | undefined;
    return typeof known?.['last_work_at'] === 'string' ? known['last_work_at'] : undefined;
  }

  noteAgentWork(name: string, at: string): void {
    this.db.prepare('UPDATE agents SET last_work_at = ? WHERE name = ?').run(at, name);
  }

  noteAgentWake(name: string, at: string, ok: boolean, error: string): void {
    this.db.prepare('UPDATE agents SET last_wake_at = ?, last_wake_ok = ?, last_wake_error = ? WHERE name = ?')
      .run(at, ok ? 1 : 0, ok ? null : error, name);
  }

  wakeAddressRow(name: string): Record<string, unknown> | undefined {
    return this.db.prepare('SELECT wake_url, wake_token FROM agents WHERE name = ? AND token_hash != \'\'').get(name) as Record<string, unknown> | undefined;
  }

  // ---- The proposals table (typed access for agents/proposals.ts) ----

  private static readonly PROPOSAL_COLUMNS =
    'id, created_at, agent, op, args, dedup_key, account, title, reason, status, decided_at, decided_by, decision_note, result, expires_at';

  pendingProposalRows(agent: string, op: string): Array<Record<string, unknown>> {
    return this.db.prepare(
      `SELECT ${AgentsStore.PROPOSAL_COLUMNS} FROM proposals WHERE agent = ? AND op = ? AND status = 'pending'`,
    ).all(agent, op) as Array<Record<string, unknown>>;
  }

  proposalWaitingTotals(agent: string): { n: number; bytes: number } {
    // The budget is counted in plaintext bytes (args_bytes): the sealed text
    // in the row is base64 and a third larger than what was asked. Rows from
    // before the column count at their stored length, which for them was plain.
    const row = this.db.prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN args_bytes > 0 THEN args_bytes ELSE length(CAST(args AS BLOB)) END), 0) AS bytes
       FROM proposals WHERE agent = ? AND status = 'pending'`,
    ).get(agent) as Record<string, unknown>;
    return { n: Number(row['n'] ?? 0), bytes: Number(row['bytes'] ?? 0) };
  }

  proposalsFiledSince(agent: string, sinceIso: string): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM proposals WHERE agent = ? AND created_at > ?')
      .get(agent, sinceIso) as Record<string, unknown>;
    return Number(row['n'] ?? 0);
  }

  insertProposalRow(row: {
    at: string; agent: string; op: string; args: string; key: string | null; account: string | null;
    title: string; reason: string; expiresAt: string; argsBytes: number;
  }): number {
    const result = this.db.prepare(
      `INSERT INTO proposals (created_at, agent, op, args, dedup_key, account, title, reason, expires_at, args_bytes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(row.at, row.agent, row.op, row.args, row.key, row.account, row.title, row.reason, row.expiresAt, row.argsBytes);
    return Number(result.lastInsertRowid);
  }

  proposalRow(id: number): Record<string, unknown> | undefined {
    return this.db.prepare(`SELECT ${AgentsStore.PROPOSAL_COLUMNS} FROM proposals WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
  }

  proposalListRows(query: { status?: string | undefined; agent?: string | undefined; key?: string | undefined; before?: number | undefined }, limit: number): Array<Record<string, unknown>> {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (query.status !== 'all') { where.push('status = ?'); params.push(query.status ?? 'pending'); }
    if (query.agent) { where.push('agent = ?'); params.push(query.agent); }
    if (query.key) { where.push('dedup_key = ?'); params.push(query.key); }
    if (query.before !== undefined) { where.push('id < ?'); params.push(query.before); }
    return this.db.prepare(
      `SELECT ${AgentsStore.PROPOSAL_COLUMNS} FROM proposals ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`,
    ).all(...params, limit) as Array<Record<string, unknown>>;
  }

  settleProposalRow(id: number, status: string, decidedAt: string, by: string, note: string | null, sealedResult: string | null): void {
    this.db.prepare(
      `UPDATE proposals SET status = ?, decided_at = ?, decided_by = ?, decision_note = ?, result = ?, told_agent = 0 WHERE id = ?`,
    ).run(status, decidedAt, by, note, sealedResult, id);
  }

  pendingProposalCount(agent?: string): number {
    const row = (agent
      ? this.db.prepare(`SELECT COUNT(*) AS n FROM proposals WHERE status = 'pending' AND agent = ?`).get(agent)
      : this.db.prepare(`SELECT COUNT(*) AS n FROM proposals WHERE status = 'pending'`).get()) as Record<string, unknown> | undefined;
    return Number(row?.['n'] ?? 0);
  }

  proposalArgs(id: number): string | undefined {
    const row = this.db.prepare('SELECT args FROM proposals WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return typeof row?.['args'] === 'string' ? row['args'] : undefined;
  }

  setProposalArgs(id: number, sealed: string): void {
    this.db.prepare('UPDATE proposals SET args = ? WHERE id = ?').run(sealed, id);
  }

  openProposalIdsOfAgent(agent: string): number[] {
    return (this.db.prepare(`SELECT id FROM proposals WHERE agent = ? AND status IN ('pending', 'failed')`).all(agent) as Array<Record<string, unknown>>)
      .map((row) => Number(row['id']));
  }

  withdrawAgentProposals(agent: string, at: string, note: string): void {
    this.db.prepare(
      `UPDATE proposals SET status = 'withdrawn', decided_at = ?, decided_by = 'mailsift', decision_note = ?
       WHERE agent = ? AND status IN ('pending', 'failed')`,
    ).run(at, note, agent);
  }

  expiredProposalIds(at: string): number[] {
    return (this.db.prepare(`SELECT id FROM proposals WHERE status = 'pending' AND expires_at <= ?`).all(at) as Array<Record<string, unknown>>)
      .map((row) => Number(row['id']));
  }

  markProposalsExpired(at: string): void {
    this.db.prepare(
      `UPDATE proposals SET status = 'expired', decided_at = ?, decided_by = 'mailsift' WHERE status = 'pending' AND expires_at <= ?`,
    ).run(at, at);
  }

  untoldDecisionRows(agent: string, limit: number): Array<Record<string, unknown>> {
    return this.db.prepare(
      `SELECT ${AgentsStore.PROPOSAL_COLUMNS} FROM proposals WHERE agent = ? AND status NOT IN ('pending', 'withdrawn') AND told_agent = 0
       ORDER BY decided_at ASC, id ASC LIMIT ?`,
    ).all(agent, limit) as Array<Record<string, unknown>>;
  }

  markProposalTold(id: number): void {
    this.db.prepare('UPDATE proposals SET told_agent = 1 WHERE id = ?').run(id);
  }

  hasUntoldDecision(agent: string): boolean {
    return this.db.prepare(
      `SELECT 1 FROM proposals WHERE agent = ? AND status NOT IN ('pending', 'withdrawn') AND told_agent = 0 LIMIT 1`,
    ).get(agent) !== undefined;
  }

  // ---- The ledger table (typed access for agents/ledger.ts) ----

  private static readonly LEDGER_JOINED =
    `l.id, l.at, l.actor, l.op, l.outcome, l.dedup_key, l.account, l.target, l.detail, l.reason, l.proposal_id, l.via,
     (s.dedup_key IS NOT NULL) AS m_known, s.subject AS m_subject, s.sender AS m_sender, s.sender_name AS m_sender_name,
     s.importance AS m_importance`;

  ledgerLastSeal(): string | null {
    const last = this.db.prepare('SELECT hash FROM ledger WHERE hash IS NOT NULL ORDER BY id DESC LIMIT 1').get() as
      | Record<string, unknown> | undefined;
    return typeof last?.['hash'] === 'string' ? last['hash'] : null;
  }

  insertLedgerRow(row: {
    at: string; actor: string; op: string; outcome: string; key: string | null; account: string | null;
    target: string | null; detail: string | null; reason: string | null; proposalId: number | null;
    via: string | null; prevHash: string | null; hash: string;
  }): number {
    const result = this.db.prepare(
      `INSERT INTO ledger (at, actor, op, outcome, dedup_key, account, target, detail, reason, proposal_id, via, prev_hash, hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.at, row.actor, row.op, row.outcome, row.key, row.account, row.target,
      row.detail, row.reason, row.proposalId, row.via, row.prevHash, row.hash,
    );
    return Number(result.lastInsertRowid);
  }

  ledgerAllRows(): Array<Record<string, unknown>> {
    return this.db.prepare(
      `SELECT id, at, actor, op, outcome, dedup_key, account, target, detail, reason, proposal_id, via, prev_hash, hash
       FROM ledger ORDER BY id ASC`,
    ).all() as Array<Record<string, unknown>>;
  }

  ledgerActivityRows(query: { before?: number | undefined; actor?: string | undefined; key?: string | undefined; outcome?: string | undefined }, limit: number): Array<Record<string, unknown>> {
    const where: string[] = [`l.outcome != 'intent'`];
    const params: Array<string | number> = [];
    if (query.before !== undefined) { where.push('l.id < ?'); params.push(query.before); }
    if (query.actor === 'agents') where.push(`l.actor LIKE 'agent:%'`);
    else if (query.actor) { where.push('l.actor = ?'); params.push(query.actor); }
    if (query.key) { where.push('l.dedup_key = ?'); params.push(query.key); }
    if (query.outcome) { where.push('l.outcome = ?'); params.push(query.outcome); }
    return this.db.prepare(
      `SELECT ${AgentsStore.LEDGER_JOINED} FROM ledger l LEFT JOIN seen s ON s.dedup_key = l.dedup_key
       WHERE ${where.join(' AND ')} ORDER BY l.id DESC LIMIT ?`,
    ).all(...params, limit) as Array<Record<string, unknown>>;
  }

  ledgerStoryRows(key: string, limit: number): Array<Record<string, unknown>> {
    return this.db.prepare(
      `SELECT ${AgentsStore.LEDGER_JOINED} FROM ledger l LEFT JOIN seen s ON s.dedup_key = l.dedup_key
       WHERE l.dedup_key = ? AND l.outcome != 'intent' ORDER BY l.id ASC LIMIT ?`,
    ).all(key, limit) as Array<Record<string, unknown>>;
  }

  ledgerTally(actor: string, since: string): { counts: Record<string, number>; handed: number } {
    const counts: Record<string, number> = {};
    const rows = this.db.prepare(
      `SELECT outcome, COUNT(*) AS n FROM ledger WHERE actor = ? AND at >= ? AND outcome != 'intent' GROUP BY outcome`,
    ).all(actor, since) as Array<Record<string, unknown>>;
    for (const row of rows) counts[String(row['outcome'])] = Number(row['n']);
    const handed = this.db.prepare(
      `SELECT COUNT(*) AS n FROM ledger WHERE actor = ? AND at >= ? AND op = 'hand_to_owner' AND outcome = 'done'`,
    ).get(actor, since) as Record<string, unknown> | undefined;
    return { counts, handed: Number(handed?.['n'] ?? 0) };
  }

  ledgerHasDoneRow(proposalId: number, op: string): boolean {
    return this.db.prepare("SELECT 1 FROM ledger WHERE proposal_id = ? AND op = ? AND outcome = 'done' LIMIT 1").get(proposalId, op) !== undefined;
  }
}
