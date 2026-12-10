/**
 * The request budgets and the health probe, shared by the one port's doors.
 *
 * Split out of listen.ts so the MCP door (mcp.ts) does not import the HTTP
 * server that imports it: this module holds everything both doors need —
 * the per-client and per-agent budgets, the token-name cache behind them,
 * the client address, and what /healthz answers — and imports no door.
 * Starting the server stays in listen.ts, which is the one place that builds
 * MCP servers per request.
 */
import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { agentByToken, tokenDigest } from './agents/registry.js';
import { StateStore } from './services/state.js';
import { HEARTBEAT_KEY } from './services/watcher.js';
import { bootId, serverMode, startedAt } from './services/runtime-control.js';
import { APP_VERSION } from './version.js';
import { intEnv, trustedProxy } from './env.js';
import { rateWindow } from './web-http.js';

function rateLimit(): number {
  return intEnv('MCP_RATE_LIMIT_PER_MINUTE', 120, 1);
}

/**
 * How many clients a budget table remembers. It is checked before any
 * token, so every address that knocks would otherwise stay in it for the
 * life of the process; past this, the ones whose minute is over go first,
 * then the oldest.
 */
export const RATE_TABLE_MAX = 10_000;

/**
 * A per-client budget over a one-minute window, in a table that does not grow
 * without end: the one limiter (web-http's rateWindow), sized to RATE_TABLE_MAX.
 */
function rateLimiter(limit: () => number): { allow: (client: string, now?: number) => boolean; size: () => number; clear: () => void } {
  const window = rateWindow(limit, RATE_TABLE_MAX);
  return {
    allow: (client, now) => window(client, now),
    size: () => window.size(),
    clear: () => window.clear(),
  };
}

/** One agent's budget, wherever it calls from: what MCP_RATE_LIMIT_PER_MINUTE says, counted by its name. */
const agentRate = rateLimiter(rateLimit);
/**
 * What one address may send with tokens, whosever they are: a ceiling over
 * all the agents behind it, ten times one agent's, counted before any token
 * is looked up, so that a flood beyond it costs no lookups.
 */
const addressRate = rateLimiter(() => rateLimit() * 10);
/**
 * What one address may send with tokens that name no agent: few a minute.
 * Each is looked up first (a token is 192 random bits: this is not what makes
 * guessing one hopeless), so that what strangers send never shuts out an
 * agent at work behind the same address.
 */
const strangerRate = rateLimiter(() => STRANGER_PER_MINUTE);
export const STRANGER_PER_MINUTE = 30;
/**
 * The page's own budget, ten times an agent's. A page reading quickly makes
 * a request or two a message, and an agent on the same machine is the same
 * address: sharing one budget locked the owner's browser out.
 */
const pageRate = rateLimiter(() => rateLimit() * 10);
/**
 * The health probe's own generous budget, counted before the report is made:
 * the probe reads the database, so an unauthenticated flood of /healthz must
 * not become a flood of database opens. A container probe once a minute and
 * the page's watcher are nowhere near it.
 */
const healthRate = rateLimiter(() => 120);

/** Whether a health probe from this client is within its budget (see healthRate). */
export function allowHealthRequest(client: string, now = Date.now()): boolean {
  return healthRate.allow(client, now);
}

/** The budget of one agent, by the key it is counted under (`agent:<name>`), on /mcp or under /v1. */
export function allowMcpRequest(key: string, now = Date.now()): boolean {
  return agentRate.allow(key, now);
}

/** The ceiling of one address over every token it presents. */
export function allowAddressRequest(client: string, now = Date.now()): boolean {
  return addressRate.allow(client, now);
}

/** The budget of one address for tokens that name nobody, or none at all on /mcp. */
export function allowStrangerRequest(client: string, now = Date.now()): boolean {
  return strangerRate.allow(client, now);
}

export function allowWebRequest(client: string, now = Date.now()): boolean {
  return pageRate.allow(client, now);
}

/** How many clients the budget tables hold between them. */
export function rateTableSize(): number {
  return agentRate.size() + addressRate.size() + strangerRate.size() + pageRate.size();
}

/** Every budget whole again, and no token remembered: for a server started anew in the same process (the tests). */
export function forgetBudgets(): void {
  for (const table of [agentRate, addressRate, strangerRate, pageRate]) table.clear();
  knownTokens.clear();
  missedTokens.clear();
}

/**
 * The agents tokens named lately, by digest, for their budgets: so that
 * counting a request costs no lookup each time. A name is looked up again
 * after a minute, so a token taken away stops counting against its agent.
 * Tokens that named nobody are remembered apart and briefly, so that one
 * guessed again and again costs one lookup, and a flood of them cannot push a
 * known agent out.
 */
const knownTokens = new Map<string, { name: string; at: number }>();
const missedTokens = new Map<string, number>();
const KNOWN_FOR_MS = 60_000;
const MISSED_FOR_MS = 10_000;
const KNOWN_MAX = 1_000;
const STRANGER = 'too many attempts with a token that names no agent; wait a minute';

function lookupName(token: string): string | undefined {
  const store = new StateStore();
  try {
    return agentByToken(store, token)?.name;
  } finally {
    store.close();
  }
}

/** Keep at most `max` entries, the newest. */
function bounded<V>(map: Map<string, V>, key: string, value: V, max: number): void {
  map.delete(key);
  if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/**
 * The agent a token names, for its budget, or the refusal of an address that
 * spent its tries with tokens that name nobody. A token is looked up (each
 * lookup is within the address's ceiling, counted before); only one that
 * names nobody is charged to the small budget, so a stranger's guesses never
 * cost an agent at work its way in. Whether the request is let in is still
 * the route's to say, by its own lookup.
 */
function agentOfToken(client: string, token: string, now: number): { name?: string; refused?: string } {
  if (!token || token.length > 512) return allowStrangerRequest(client, now) ? {} : { refused: STRANGER };
  const digest = tokenDigest(token);
  const known = knownTokens.get(digest);
  if (known && now - known.at < KNOWN_FOR_MS) return { name: known.name };
  const missed = missedTokens.get(digest);
  const name = missed !== undefined && now - missed < MISSED_FOR_MS ? undefined : lookupName(token);
  if (name) {
    missedTokens.delete(digest);
    bounded(knownTokens, digest, { name, at: now }, KNOWN_MAX);
    return { name };
  }
  knownTokens.delete(digest);
  if (missed === undefined || now - missed >= MISSED_FOR_MS) bounded(missedTokens, digest, now, KNOWN_MAX);
  return allowStrangerRequest(client, now) ? {} : { refused: STRANGER };
}

/**
 * Whether a request is within its budget, and if not, which one it ran out
 * of. With a token, an address has a ceiling over all its tokens; then the
 * agent its token names has its own budget, wherever it calls from; a token
 * that names nobody shares a small one per address. Without, it is the page.
 */
export function overBudget(client: string, token: string, mcp: boolean, asset: boolean, now = Date.now()): string | undefined {
  if (!mcp && !token) return asset || allowWebRequest(client, now) ? undefined : 'too many requests from this address; wait a moment';
  if (!allowAddressRequest(client, now)) return 'too many requests from this address; wait a moment';
  const who = agentOfToken(client, token, now);
  if (who.refused) return who.refused;
  if (who.name) return allowMcpRequest(`agent:${who.name}`, now) ? undefined : `too many requests from ${who.name} this minute; wait a moment`;
  return undefined;
}

export function clientFingerprint(value: string): string {
  return createHash('sha256').update(value || 'unknown').digest('hex').slice(0, 16);
}

/**
 * The address to rate limit and audit against.
 *
 * Behind a reverse proxy every request arrives from the proxy, so the socket
 * address is identical for everyone and a per-client limit collapses into one
 * shared bucket: a single noisy caller then denies service to every other
 * client, including this operator's own browser. The forwarded headers carry
 * the real address, but anyone can send them, so they are believed only when
 * the deployment states that a proxy is in front.
 */
export function clientAddress(req: IncomingMessage): string {
  if (!trustedProxy()) {
    return req.socket.remoteAddress ?? 'unknown';
  }
  const header = (name: string): string => String(req.headers[name] ?? '').split(',')[0]?.trim() ?? '';
  return header('cf-connecting-ip') || header('x-real-ip') || header('x-forwarded-for')
    || req.socket.remoteAddress || 'unknown';
}

/**
 * What /healthz answers: the container's health check and the page, which
 * watches the boot id to see a restart through. Unhealthy only when
 * mailboxes are being checked and no check has finished for three intervals;
 * waiting for setup is a healthy state.
 */
export function healthReport(): { status: 'ok' | 'stale'; mode: string; version: string; boot: string; lastPollAt?: string } {
  const base = { mode: serverMode(), version: APP_VERSION, boot: bootId() };
  if (serverMode() !== 'running') return { status: 'ok', ...base };
  let last = '';
  const db = new StateStore();
  try {
    last = db.getMeta(HEARTBEAT_KEY) ?? '';
  } catch {
    return { status: 'stale', ...base };
  } finally {
    db.close();
  }
  const interval = intEnv('POLL_INTERVAL_SECONDS', 300, 1);
  const deadline = (interval * 3 + 120) * 1000;
  const age = last ? Date.now() - Date.parse(last) : Number.POSITIVE_INFINITY;
  // Before the first check of this boot has finished (a large backfill can take a while), still fine.
  const lastOfThisBoot = last && Date.parse(last) >= startedAt();
  const warmingUp = !lastOfThisBoot && Date.now() - startedAt() < 15 * 60_000;
  return { status: warmingUp || age <= deadline ? 'ok' : 'stale', ...base, ...(last ? { lastPollAt: last } : {}) };
}
