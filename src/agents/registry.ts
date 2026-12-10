/**
 * The agents: who operates this mailbox besides its owner.
 *
 * An agent is a name, a token of its own and what it is granted. The token is
 * kept only as its SHA-256, so it is shown once, when it is made, and cannot
 * be read back by anyone. Making an agent, giving one a new token, taking the
 * token away and changing a grant are the leash: every function here that
 * changes something is called for the owner alone (see ops/leash.ts and the
 * `agent` command), and no operation an agent can reach leads to one.
 *
 * Kept in the state database beside the mail rather than in the settings: a
 * grant moved down a rung has to hold from the agent's very next call, and
 * settings take a restart.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { StateStore, MailRow } from '../services/state.js';
import {
  DEFAULT_ROLE, everyGrant, normalizeGrants, roleOf, ROLES, type Grant, type Grants, type Mode, type Role,
} from './grants.js';
import { actorOfAgent } from './principal.js';
import { withdrawAllOf } from './proposals.js';
import { getLogger } from '../logger.js';
import { openTextOrLegacy, readSettings, sealText, updateSettings } from '../services/settings-store.js';
import { ACCESS_TOKEN_KEYS } from '../settings-catalog.js';

const log = getLogger('agents');

export interface Agent {
  name: string;
  /** What the owner wrote down about it. */
  note: string;
  grants: Grants;
  /** The role its grants add up to, or `custom`. */
  role: Role | 'custom';
  /** Whether it holds a token that works. */
  active: boolean;
  /** Where it is told that there is work; '' when it asks by itself. */
  wakeUrl: string;
  /** Whether a credential goes with the wake. Never the credential itself. */
  wakeTokenSet: boolean;
  createdAt: string;
  rotatedAt: string | null;
  revokedAt: string | null;
  /** When the token stops working, or null when it does not expire. Expiry is not revocation: the agent stays on the record. */
  expiresAt: string | null;
  lastSeenAt: string | null;
  /** When it last asked what waits (list_work): an agent at work, as opposed to one that only reads. */
  lastWorkAt: string | null;
  lastWakeAt: string | null;
  lastWakeOk: boolean | null;
  lastWakeError: string | null;
}

/** Lower case, digits, `-` and `_`, starting with a letter or a digit: it is written into the ledger and into commands. */
const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/** Names the ledger uses for somebody else. */
const RESERVED = new Set(['owner', 'mailsift', 'person', 'admin-password', 'you', 'me', 'all', 'none']);

export class AgentError extends Error {
  override readonly name = 'AgentError';
  constructor(readonly code: 'bad_name' | 'reserved' | 'no_agent' | 'revoked' | 'bad_wake' | 'bad_grant' | 'bad_expiry', message: string) {
    super(message);
  }
}

export function agentNameProblem(name: string): string | undefined {
  if (!NAME.test(name)) {
    return 'an agent\'s name is 1 to 32 characters: lower-case letters, digits, - and _, starting with a letter or a digit';
  }
  if (RESERVED.has(name)) return `"${name}" is not a name an agent can have`;
  return undefined;
}

/** A token as it is kept: its SHA-256, which is enough for 192 random bits and tells nobody the token. */
export function tokenDigest(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** A new agent token. The prefix says what it is to whoever finds one in a log or a config file. */
export function newAgentToken(): string {
  return `ms_${randomBytes(24).toString('base64url')}`;
}

const now = (): string => new Date().toISOString();

function toAgent(raw: Record<string, unknown>): Agent {
  let grants: Grants = {};
  try {
    grants = normalizeGrants(JSON.parse(String(raw['grants'] ?? '{}')));
  } catch {
    // Unreadable grants are no grants: the agent reads, and nothing more.
  }
  const wakeOk = raw['last_wake_ok'];
  const expiresAt = (raw['expires_at'] as string) ?? null;
  const expired = expiresAt !== null && Date.parse(expiresAt) <= Date.now();
  return {
    name: String(raw['name']),
    note: String(raw['note'] ?? ''),
    grants,
    role: roleOf(grants),
    active: Boolean(raw['token_hash']) && !expired,
    wakeUrl: String(raw['wake_url'] ?? ''),
    wakeTokenSet: Boolean(raw['wake_token']),
    createdAt: String(raw['created_at'] ?? ''),
    rotatedAt: (raw['rotated_at'] as string) ?? null,
    revokedAt: (raw['revoked_at'] as string) ?? null,
    expiresAt,
    lastSeenAt: (raw['last_seen_at'] as string) ?? null,
    lastWorkAt: (raw['last_work_at'] as string) ?? null,
    lastWakeAt: (raw['last_wake_at'] as string) ?? null,
    lastWakeOk: wakeOk === null || wakeOk === undefined ? null : Boolean(wakeOk),
    lastWakeError: (raw['last_wake_error'] as string) ?? null,
  };
}

const COLUMNS =
  'name, token_hash, note, grants, wake_url, wake_token, created_at, rotated_at, revoked_at, expires_at, last_seen_at, last_work_at, last_wake_at, last_wake_ok, last_wake_error';

export function getAgent(store: StateStore, name: string): Agent | undefined {
  const raw = store.sql.prepare(`SELECT ${COLUMNS} FROM agents WHERE name = ?`).get(name) as Record<string, unknown> | undefined;
  return raw ? toAgent(raw) : undefined;
}

/** Every agent, the ones at work first and then by name. */
export function listAgents(store: StateStore): Agent[] {
  return (
    store.sql.prepare(`SELECT ${COLUMNS} FROM agents ORDER BY (token_hash = '') ASC, name ASC`).all() as Array<Record<string, unknown>>
  ).map(toAgent);
}

/** Whether any agent holds a token: the page shows its agent parts from the first one on. */
export function anyAgent(store: StateStore): boolean {
  return store.sql.prepare(`SELECT 1 FROM agents WHERE token_hash != '' LIMIT 1`).get() !== undefined;
}

/** A wake address as it is kept: an http or https URL, or nothing. */
export function wakeUrlProblem(raw: string): string | undefined {
  if (!raw) return undefined;
  if (raw.length > 2000) return 'the wake address is too long';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'the wake address must start with http:// or https://';
    if (url.username || url.password) return 'put the credential in the wake token, not in the address';
  } catch {
    return 'the wake address is not a URL';
  }
  return undefined;
}

export interface MadeAgent {
  agent: Agent;
  /** Shown once, here, and nowhere again. */
  token: string;
  /** `made` for a new agent; `renewed` when the name existed and was given a new token. */
  made: 'made' | 'renewed';
}

/**
 * Make an agent, or give one that exists a new token.
 *
 * A new agent is given the grants of a role (the assistant's, unless said
 * otherwise). One that exists keeps what it is granted: asking again is how
 * its token is replaced, and how a revoked one is put back to work, and
 * neither should quietly widen what it may do. Say a role, or grants, to
 * change them with the same call.
 */
export function makeAgent(
  store: StateStore,
  input: { name: string; note?: string | undefined; role?: Role | undefined; grants?: Grants | undefined; token?: string | undefined },
): MadeAgent {
  const name = input.name.trim();
  const problem = agentNameProblem(name);
  if (problem) throw new AgentError(RESERVED.has(name) ? 'reserved' : 'bad_name', problem);
  const existing = getAgent(store, name);
  const token = input.token ?? newAgentToken();
  const at = now();
  const asked = input.grants ? normalizeGrants(input.grants) : input.role ? normalizeGrants(ROLES[input.role]) : undefined;
  if (existing) {
    const before = storedDigest(store, name);
    // A renewed token starts clean: an expiry set for the old one does not
    // silently kill its replacement a moment after the owner renewed it.
    store.sql.prepare(
      `UPDATE agents SET token_hash = ?, rotated_at = ?, revoked_at = NULL, expires_at = NULL, grants = ?, note = ? WHERE name = ?`,
    ).run(tokenDigest(token), at, JSON.stringify(asked ?? existing.grants), (input.note ?? existing.note).slice(0, 300), name);
    if (before !== tokenDigest(token)) dropLegacyToken(before);
    store.touch();
    return { agent: getAgent(store, name)!, token, made: 'renewed' };
  }
  store.sql.prepare(
    `INSERT INTO agents (name, token_hash, note, grants, created_at) VALUES (?, ?, ?, ?, ?)`,
  ).run(name, tokenDigest(token), (input.note ?? '').slice(0, 300), JSON.stringify(asked ?? normalizeGrants(ROLES[DEFAULT_ROLE])), at);
  store.touch();
  return { agent: getAgent(store, name)!, token, made: 'made' };
}

/**
 * Take an agent's token away. From its next call it is refused. What it had
 * taken is given back (the caller tells the owner of anything that was kept
 * from them), and what it was still asking for is withdrawn: a proposal from
 * an agent the owner no longer trusts is not left waiting for a tap, and nor
 * is one that failed and could be tried again.
 * What it did stays on the record.
 */
export function revokeAgent(store: StateStore, name: string): { agent: Agent; released: MailRow[]; withdrawn: number } {
  const agent = getAgent(store, name);
  if (!agent) throw new AgentError('no_agent', `there is no agent named ${name}`);
  const before = storedDigest(store, name);
  store.sql.prepare(`UPDATE agents SET token_hash = '', revoked_at = ? WHERE name = ?`).run(now(), name);
  dropLegacyToken(before);
  const released = releaseAllOf(store, name);
  const withdrawn = withdrawAllOf(store, name, 'the agent was revoked');
  store.touch();
  return { agent: getAgent(store, name)!, released, withdrawn };
}

/** The digest of the token an agent holds now, or '' for none. */
function storedDigest(store: StateStore, name: string): string {
  const row = store.sql.prepare('SELECT token_hash FROM agents WHERE name = ?').get(name) as Record<string, unknown> | undefined;
  return String(row?.['token_hash'] ?? '');
}

/**
 * A token of 0.3 that the stored settings keep for a rollback goes with the
 * agent it became, when the owner revokes that agent or gives it a new token:
 * a server rolled back to 0.3 would otherwise take it again. One the
 * environment gives (MCP_TOKEN and the others set where the server is
 * started) is the environment's, and is taken out there.
 */
function dropLegacyToken(digest: string): void {
  if (!digest) return;
  try {
    const values = readSettings().values;
    const keys = ACCESS_TOKEN_KEYS.filter((key) => {
      const value = values[key]?.trim();
      return Boolean(value) && tokenDigest(value!) === digest;
    });
    if (!keys.length) return;
    updateSettings((doc) => { for (const key of keys) delete doc.values[key]; });
    log.info(`The stored 0.3 token ${keys.join(', ')} was removed with the agent it had become.`);
  } catch (error) {
    // The agent's token is gone whatever happens here; only a rollback would still find the old one.
    log.warn(`A stored 0.3 token could not be removed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Forget an agent that was revoked: its line in the list. What it did stays in the ledger, under its name. */
export function forgetAgent(store: StateStore, name: string): boolean {
  const agent = getAgent(store, name);
  if (!agent) return false;
  if (agent.active) throw new AgentError('revoked', `${name} still holds a token; revoke it first`);
  store.sql.prepare('DELETE FROM agents WHERE name = ?').run(name);
  store.touch();
  return true;
}

/** Everything an agent has taken, given back. */
function releaseAllOf(store: StateStore, name: string): MailRow[] {
  const released: MailRow[] = [];
  for (const row of store.takenMail(actorOfAgent(name))) {
    const after = store.releaseMail(row.dedupKey, actorOfAgent(name));
    if (after) released.push(after);
  }
  return released;
}

/**
 * Move grants: each one named goes to the rung given, the rest stay.
 *
 * An agent has a message only while it may take one: when `triage` leaves
 * `on`, what it had taken is given back, as when its token is revoked.
 */
export function setGrants(
  store: StateStore, name: string, patch: Partial<Record<Grant, Mode>>,
): { agent: Agent; released: MailRow[]; before: Record<Grant, Mode> } {
  const agent = getAgent(store, name);
  if (!agent) throw new AgentError('no_agent', `there is no agent named ${name}`);
  const before = everyGrant(agent.grants);
  const next = normalizeGrants({ ...before, ...patch });
  store.sql.prepare('UPDATE agents SET grants = ? WHERE name = ?').run(JSON.stringify(next), name);
  const released = before.triage === 'on' && (next.triage ?? 'off') !== 'on' ? releaseAllOf(store, name) : [];
  store.touch();
  return { agent: getAgent(store, name)!, released, before };
}

/** The note, and where the agent is woken. A wake token of '' keeps the one stored; null removes it. */
export function updateAgent(
  store: StateStore, name: string, change: {
    note?: string | undefined; wakeUrl?: string | undefined; wakeToken?: string | null | undefined;
    /** ISO time the token stops working; null removes the expiry. */
    expiresAt?: string | null | undefined;
  },
): Agent {
  const agent = getAgent(store, name);
  if (!agent) throw new AgentError('no_agent', `there is no agent named ${name}`);
  if (change.expiresAt !== undefined) {
    if (change.expiresAt === null) {
      store.sql.prepare('UPDATE agents SET expires_at = NULL WHERE name = ?').run(name);
    } else {
      if (!Number.isFinite(Date.parse(change.expiresAt))) throw new AgentError('bad_expiry', 'expiresAt is not a date');
      store.sql.prepare('UPDATE agents SET expires_at = ? WHERE name = ?').run(new Date(change.expiresAt).toISOString(), name);
    }
  }
  if (change.wakeUrl !== undefined) {
    const problem = wakeUrlProblem(change.wakeUrl.trim());
    if (problem) throw new AgentError('bad_wake', problem);
    // A new address has not been tried: what the last one answered says nothing about it.
    store.sql.prepare('UPDATE agents SET wake_url = ?, last_wake_at = NULL, last_wake_ok = NULL, last_wake_error = NULL WHERE name = ?')
      .run(change.wakeUrl.trim(), name);
  }
  if (change.note !== undefined) store.sql.prepare('UPDATE agents SET note = ? WHERE name = ?').run(change.note.slice(0, 300), name);
  if (change.wakeToken === null) store.sql.prepare('UPDATE agents SET wake_token = NULL WHERE name = ?').run(name);
  // Sealed at rest like the settings it arms: the wake token is a bearer credential in a plain-text table otherwise.
  else if (change.wakeToken) store.sql.prepare('UPDATE agents SET wake_token = ? WHERE name = ?').run(sealText('agent-wake-token', change.wakeToken.slice(0, 500)), name);
  store.touch();
  return getAgent(store, name)!;
}

/** The agent a token belongs to, when it is one that works. */
export function agentByToken(store: StateStore, token: string): Agent | undefined {
  if (!token || token.length > 512) return undefined;
  const raw = store.sql.prepare(`SELECT ${COLUMNS} FROM agents WHERE token_hash = ?`).get(tokenDigest(token)) as
    | Record<string, unknown> | undefined;
  if (!raw) return undefined;
  const agent = toAgent(raw);
  // An expired token is no token: from its moment the agent is refused, though
  // it stays listed (inactive) until the owner renews or revokes it.
  return agent.expiresAt !== null && Date.parse(agent.expiresAt) <= Date.now() ? undefined : agent;
}

/** How often an agent's last call is written down: enough to say whether it is at work. */
const SEEN_EVERY_MS = 30_000;

/** Note that an agent called. Not on every call: the page says "a minute ago", not the second. */
export function sawAgent(store: StateStore, agent: Agent, at = Date.now()): void {
  if (agent.lastSeenAt && at - Date.parse(agent.lastSeenAt) < SEEN_EVERY_MS) return;
  store.sql.prepare('UPDATE agents SET last_seen_at = ? WHERE name = ?').run(new Date(at).toISOString(), agent.name);
}

/**
 * Note that an agent asked what waits for it. This, and not any call, is what
 * makes it one the first look is held for: a client that only reads the mail
 * now and then is not working the queue, and holding the owner's
 * notifications for it would delay them for nothing.
 */
export function workedAgent(store: StateStore, name: string, at = Date.now()): void {
  const known = store.sql.prepare('SELECT last_work_at FROM agents WHERE name = ?').get(name) as Record<string, unknown> | undefined;
  const last = typeof known?.['last_work_at'] === 'string' ? Date.parse(known['last_work_at']) : 0;
  if (at - last < SEEN_EVERY_MS) return;
  store.sql.prepare('UPDATE agents SET last_work_at = ? WHERE name = ?').run(new Date(at).toISOString(), name);
}

/** What the last wake came to, for the owner to read beside the agent. */
export function noteWake(store: StateStore, name: string, ok: boolean, error = ''): void {
  store.sql.prepare('UPDATE agents SET last_wake_at = ?, last_wake_ok = ?, last_wake_error = ? WHERE name = ?')
    .run(now(), ok ? 1 : 0, ok ? null : error.slice(0, 300), name);
}

/** Where an agent is woken, with the credential that goes with it: for the waker alone. */
export function wakeAddress(store: StateStore, name: string): { url: string; token: string } | undefined {
  const raw = store.sql.prepare('SELECT wake_url, wake_token FROM agents WHERE name = ? AND token_hash != \'\'').get(name) as
    | Record<string, unknown> | undefined;
  const url = String(raw?.['wake_url'] ?? '');
  return url ? { url, token: openTextOrLegacy('agent-wake-token', String(raw?.['wake_token'] ?? '')) } : undefined;
}

/**
 * The three tokens of 0.3 (read, write, admin) carried over as agents, so
 * that a client connected before the upgrade goes on working with exactly
 * what it had: `reader` reads, `operator` has the mailbox, `admin` has the
 * settings besides. Each is made once, from the token's digest; a token whose
 * agent the owner has since revoked, renamed or replaced is not made again.
 */
export function adoptLegacyTokens(
  store: StateStore, tokens: { read?: string | undefined; write?: string | undefined; admin?: string | undefined },
): string[] {
  const adopted: string[] = [];
  const known = (store.getMeta(LEGACY_KEY) ?? '').split(',').filter(Boolean);
  const plan: Array<[string, string | undefined, Grants, string]> = [
    ['reader', tokens.read, ROLES.observer, 'The read token of mailsift 0.3: reads, and nothing else.'],
    ['operator', tokens.write, ROLES.operator, 'The write token of mailsift 0.3: everything about mail.'],
    ['admin', tokens.admin, { ...ROLES.operator, settings: 'on' }, 'The admin token of mailsift 0.3: mail, and the settings.'],
  ];
  for (const [name, token, grants, note] of plan) {
    const value = token?.trim();
    if (!value) continue;
    const digest = tokenDigest(value);
    // Once per token, whatever became of its agent since.
    if (known.includes(digest.slice(0, 16))) continue;
    known.push(digest.slice(0, 16));
    if (agentByToken(store, value)) continue;
    let free = name;
    for (let n = 2; getAgent(store, free); n += 1) free = `${name}-${n}`;
    makeAgent(store, { name: free, note, grants, token: value });
    adopted.push(free);
  }
  if (adopted.length || known.length) store.setMeta(LEGACY_KEY, known.join(','));
  return adopted;
}

const LEGACY_KEY = 'agents_legacy_tokens';
