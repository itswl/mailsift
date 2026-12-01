/**
 * The one port: the page, the HTTP API and the MCP endpoint, behind the same
 * checks.
 *
 * Every request is first held to what holds for all of them: a credential
 * crosses only HTTPS or a loopback address, and a client has a budget of
 * requests a minute. Then it goes to its door: /mcp to the MCP server, made
 * for that request and that agent; everything else to the site (site.ts),
 * which serves the page and, under /v1, the operations.
 *
 * Nothing here decides what a caller may do. It finds out who is calling, on
 * /mcp from the token alone, and hands that on; the gate decides.
 */
import './env.js'; // Must run first for DNS defaults.
import { createHash } from 'node:crypto';
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { toNodeHandler, type NodeIncomingMessageLike } from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { agentPrincipal } from './agents/principal.js';
import { adoptLegacyTokens, agentByToken, sawAgent, tokenDigest } from './agents/registry.js';
import { createServer } from './mcp.js';
import { skillCatalogOrNone, SKILL_URI } from './mcp-skills.js';
import { MCP_MAX_REQUEST_BODY_BYTES, type InFlight } from './ops/catalogue.js';
import { PushDispatcher, type PushDispatcherOptions } from './services/push-dispatcher.js';
import { bootId, serverMode, startedAt } from './services/runtime-control.js';
import { StateStore } from './services/state.js';
import { HEARTBEAT_KEY, type PollStats } from './services/watcher.js';
import { publicAsset, routeSite, type SiteOptions } from './site.js';
import { APP_VERSION } from './version.js';
import { insecureChannelResponse, requestChannel } from './web-access.js';
import { requestTimeoutMs, webPushEnabled, type WebBackend } from './web-actions.js';
import { bearerToken } from './web-http.js';
import { warmSession } from './imap/connection.js';

function rateLimit(): number {
  const value = Number(process.env.MCP_RATE_LIMIT_PER_MINUTE ?? 120);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 120;
}

/**
 * How many clients a budget table remembers. It is checked before any
 * token, so every address that knocks would otherwise stay in it for the
 * life of the process; past this, the ones whose minute is over go first,
 * then the oldest.
 */
export const RATE_TABLE_MAX = 10_000;

/** A per-client budget over a one-minute window, in a table that does not grow without end. */
function rateLimiter(limit: () => number): { allow: (client: string, now?: number) => boolean; size: () => number; clear: () => void } {
  // In the order each client's minute began, which is the order they run out in.
  const windows = new Map<string, { startedAt: number; count: number }>();
  return {
    allow: (client, now = Date.now()) => {
      const key = client || 'unknown';
      const current = windows.get(key);
      if (!current || now - current.startedAt >= 60_000) {
        windows.delete(key);
        if (windows.size >= RATE_TABLE_MAX) {
          for (const [other, window] of windows) {
            if (now - window.startedAt < 60_000 && windows.size < RATE_TABLE_MAX) break;
            windows.delete(other);
          }
        }
        windows.set(key, { startedAt: now, count: 1 });
        return true;
      }
      if (current.count >= limit()) return false;
      current.count += 1;
      return true;
    },
    size: () => windows.size,
    clear: () => windows.clear(),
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

function clientFingerprint(value: string): string {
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
  if ((process.env.TRUSTED_PROXY ?? 'false').toLowerCase() !== 'true') {
    return req.socket.remoteAddress ?? 'unknown';
  }
  const header = (name: string): string => String(req.headers[name] ?? '').split(',')[0]?.trim() ?? '';
  return header('cf-connecting-ip') || header('x-real-ip') || header('x-forwarded-for')
    || req.socket.remoteAddress || 'unknown';
}

/**
 * What a body over the MCP endpoint's size is told, in the SDK's words: its
 * entry answers them for a body it finds too long as it reads one, so a
 * caller reads the same thing whether the size was declared up front or came
 * as it was read.
 */
const REQUEST_BODY_TOO_LARGE = `Payload Too Large: Request body must not exceed ${MCP_MAX_REQUEST_BODY_BYTES} bytes`;

/**
 * Answers a request whose body is declared longer than the endpoint reads,
 * without reading it into anything. What is still coming is dropped to its
 * end first, so that the caller then reads the answer: answered at once and
 * closed, as the SDK's adapter does when it finds this itself, the close comes
 * while the remainder is still arriving, and what the caller reads is a reset
 * connection in place of the answer. A caller takes as long to finish as any
 * other does: a request not all in by the server's own request timeout is
 * ended there.
 */
function refuseOversizedBody(req: IncomingMessage, res: ServerResponse): Promise<void> {
  return new Promise<void>((resolve) => {
    req.once('end', resolve);
    req.once('close', resolve);
    req.once('error', resolve);
    req.resume();
  }).then(() => {
    // The line may have gone meanwhile: the caller gave up, or the request timeout answered for it.
    if (res.headersSent || res.destroyed) return;
    res.writeHead(413, { 'content-type': 'application/json', connection: 'close' })
      .end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: REQUEST_BODY_TOO_LARGE }, id: null }));
  });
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
  const interval = Number(process.env.POLL_INTERVAL_SECONDS ?? 300);
  const deadline = ((Number.isFinite(interval) && interval > 0 ? interval : 300) * 3 + 120) * 1000;
  const age = last ? Date.now() - Date.parse(last) : Number.POSITIVE_INFINITY;
  // Before the first check of this boot has finished (a large backfill can take a while), still fine.
  const lastOfThisBoot = last && Date.parse(last) >= startedAt();
  const warmingUp = !lastOfThisBoot && Date.now() - startedAt() < 15 * 60_000;
  return { status: warmingUp || age <= deadline ? 'ok' : 'stale', ...base, ...(last ? { lastPollAt: last } : {}) };
}

export interface ListenOptions {
  onRefresh?: () => Promise<PollStats>;
  /** First-run setup: agents are told to wait, and the page serves the setup. */
  setupMode?: boolean;
  /**
   * The server, with its settings store: the owner signs in with the
   * administrator password, and the tokens of 0.3 are carried over as agents.
   * Without it (the preview, a test), the owner is whoever asks at a
   * localhost name.
   */
  adminAuth?: boolean;
  /** Stands in for the mailbox, the mail server and the model, in the preview and in tests. */
  backend?: Partial<WebBackend>;
  /** Stands in for the push services, in the preview: what a device would be told is said somewhere else. */
  pushSend?: PushDispatcherOptions['send'];
  port?: number;
  host?: string;
}

/**
 * The tokens of 0.3, carried over once as agents of their own, so that a
 * client connected before the upgrade goes on working with exactly what it
 * had. The stored settings keep them: nothing reads them there any more, and
 * a server rolled back to 0.3 finds the tokens its clients hold instead of
 * making new ones.
 */
function carryOverTokens(): void {
  const tokens = {
    read: process.env.MCP_TOKEN, write: process.env.MCP_WRITE_TOKEN, admin: process.env.MCP_ADMIN_TOKEN,
  };
  if (!tokens.read?.trim() && !tokens.write?.trim() && !tokens.admin?.trim()) return;
  const store = new StateStore();
  try {
    const adopted = adoptLegacyTokens(store, tokens);
    if (adopted.length) {
      console.error(`mailsift: the API tokens of 0.3 are now agents of their own (${adopted.join(', ')}); see Agents in the page.`);
    }
  } finally {
    store.close();
  }
}

/**
 * Start the server: one port for the page, the HTTP API and MCP.
 *
 * MCP is stateless Streamable HTTP (each request gets a server and a
 * transport of its own, then they are released): the tools are short
 * questions and triggers, and need nothing carried from one to the next.
 */
export async function startHttp(options: ListenOptions = {}): Promise<Server> {
  const port = options.port ?? Number(process.env.MCP_PORT ?? 8410);
  const host = options.host ?? process.env.MCP_BIND ?? '127.0.0.1';
  const site: SiteOptions = {
    owner: options.adminAuth ? 'password' : 'open',
    setupMode: options.setupMode,
    onRefresh: options.onRefresh,
    backend: options.backend,
  };
  carryOverTokens();
  // Read once, here: every server made below is given what this read found (mcp-skills.ts).
  const skills = await skillCatalogOrNone();

  const httpServer = createHttpServer((req, res) => {
    void (async () => {
      const client = clientFingerprint(clientAddress(req));
      const path = (req.url ?? '/').split('?')[0] ?? '/';
      const forMcp = path === '/mcp';
      if (path === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) {
        const report = healthReport();
        res.writeHead(report.status === 'ok' ? 200 : 503, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          .end(req.method === 'HEAD' ? undefined : JSON.stringify(report));
        return;
      }
      // Credentials cross only HTTPS or a loopback address (an SSH tunnel counts); see web-access.ts.
      if (requestChannel(req) === 'insecure') {
        const refused = insecureChannelResponse(req);
        res.writeHead(refused.status, { 'content-type': refused.contentType, 'cache-control': 'no-store' }).end(refused.body);
        return;
      }
      // A caller with a token is an agent, wherever it calls: held to its own budget, by its name. The
      // shell, its files, the icons and the worker come from memory and cost nothing: outside the page's
      // budget, so the page still opens when the budget is spent and says so in its own words.
      const over = overBudget(client, bearerToken(req), forMcp, publicAsset(path));
      if (over) {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '60', 'cache-control': 'no-store' })
          .end(JSON.stringify({ ok: false, error: { code: 'ACTION_REFUSED', message: over } }));
        return;
      }
      try {
        const url = new URL(req.url ?? '/', `http://${host}:${port}`);
        if (!forMcp) {
          const store = new StateStore();
          try {
            const answer = await routeSite(req, url, store, { ...site, origin: client });
            // Someone is at the page: by the time they tap a message, the connection it is read over should be made.
            if (options.adminAuth && path === '/v1/overview' && answer.status === 200) warmMailboxes();
            const headers: Record<string, string | string[]> = { 'content-type': answer.contentType };
            const cookies = [...(answer.cookie ? [answer.cookie] : []), ...(answer.extraCookies ?? [])];
            if (cookies.length) headers['set-cookie'] = cookies.length === 1 ? cookies[0]! : cookies;
            if (answer.cacheControl) headers['cache-control'] = answer.cacheControl;
            Object.assign(headers, answer.headers);
            if (answer.status === 303) headers['location'] ??= '/';
            if (answer.stream) {
              // A response that stays open: the live line. It reads through the hub's own database
              // handle, so the one opened for this request is released as usual.
              res.writeHead(answer.status, headers);
              res.flushHeaders();
              answer.stream({
                write: (chunk) => {
                  if (res.writableEnded || res.destroyed) throw new Error('stream closed');
                  res.write(chunk);
                },
                onClose: (listener) => { res.once('close', listener); },
                close: () => { if (!res.writableEnded) res.end(); },
              });
              return;
            }
            res.writeHead(answer.status, headers).end(req.method === 'HEAD' ? undefined : answer.body);
          } finally {
            store.close();
          }
          return;
        }

        if (options.setupMode) {
          res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' })
            .end('{"error":"setup_required","message":"The owner finishes setup in the page before agents can work."}');
          return;
        }
        // Who is calling is the token's to say, and nothing else's. One that names no agent at work is
        // refused, and the attempt recorded; the value presented is never stored.
        const state = new StateStore();
        const agent = agentByToken(state, bearerToken(req));
        if (!agent) {
          try {
            state.recordMcpAudit('unauthorized', client, false);
          } finally {
            state.close();
          }
          res.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer' }).end('{"error":"unauthorized"}');
          return;
        }
        sawAgent(state, agent);
        if (Number(req.headers['content-length']) > MCP_MAX_REQUEST_BODY_BYTES) {
          state.close();
          await refuseOversizedBody(req, res);
          return;
        }
        const inFlight: InFlight = { count: 0 };
        let cleaned = false;
        const cleanup = (): void => {
          if (cleaned) return;
          cleaned = true;
          // A call the client walked away from runs to its end all the same: a message it is sending
          // still leaves, and that has to be written down. The handle is closed when the last such
          // call is done.
          if (inFlight.count === 0) state.close();
          else inFlight.idle = () => state.close();
        };
        res.once('close', cleanup);
        res.once('finish', cleanup);
        const onError = (error: Error): void => console.error('MCP request failed:', error);
        const handler = createMcpHandler(
          () => createServer({
            state, client, principal: agentPrincipal(agent.name, agent.grants, 'mcp'), inFlight,
            // The settings operations read from them where the server was reached, for a mailbox's OAuth sign-in.
            headers: req.headers,
            ...(options.backend ? { backend: options.backend } : {}),
            ...(options.onRefresh ? { onRefresh: options.onRefresh } : {}),
            ...(skills ? { skills } : {}),
          }),
          { legacy: 'stateless', maxRequestBodySize: MCP_MAX_REQUEST_BODY_BYTES, onerror: onError },
        );
        // The adapter's parameter leaves out the undefined Node's own request type carries on method and
        // url (it is the response's type too), which exactOptionalPropertyTypes insists on. A request has both.
        await toNodeHandler(handler, { maxRequestBodySize: MCP_MAX_REQUEST_BODY_BYTES, onerror: onError })(req as NodeIncomingMessageLike, res);
      } catch (error) {
        console.error('Request failed:', error);
        if (!res.headersSent) res.writeHead(500).end();
      }
    })();
  });

  // A letter from the page is one request of up to about 28 MB, which over a slow uplink takes longer
  // than the five minutes Node allows by default. Cut off, it would be answered 408 before mailsift saw it.
  httpServer.requestTimeout = requestTimeoutMs();

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      httpServer.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      httpServer.off('error', onError);
      console.error(
        `mailsift http://${host}:${port}/ · the page, the API under /v1 and MCP at /mcp · `
        + `the owner signs in ${options.adminAuth ? 'with the administrator password' : 'at a localhost name (no settings store)'}; `
        + 'an agent presents its own token'
        // Said at every start, so that a deploy where the skill went missing can be seen for one in the logs.
        + ` · skill: ${skills ? `served at ${SKILL_URI}` : 'none'}`,
      );
      resolve();
    };
    httpServer.once('error', onError);
    httpServer.once('listening', onListening);
    httpServer.listen(port, host);
  });

  // Notifications to installed copies of the page, and the minute on which what was put off comes
  // back. The dispatcher watches the database rather than the poller, so it runs wherever the page is
  // served and can neither delay triage nor fail it. With notifications switched off it still keeps
  // the time for reminders, so that open pages bring them back on the minute.
  const dispatcher = new PushDispatcher({ notify: webPushEnabled(), ...(options.pushSend ? { send: options.pushSend } : {}) });
  dispatcher.start();
  httpServer.once('close', () => dispatcher.stop());
  return httpServer;
}

/** Have each mailbox's connection ready for the reader. A courtesy: it never fails a request. */
function warmMailboxes(): void {
  void import('./web-actions.js').then(({ configuredAccounts }) => {
    for (const account of configuredAccounts()) {
      try { warmSession(account); } catch { /* warming is a courtesy */ }
    }
  }).catch(() => undefined);
}
