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
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { toNodeHandler, type NodeIncomingMessageLike } from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { agentPrincipal } from './agents/principal.js';
import { adoptLegacyTokens, agentByToken, sawAgent } from './agents/registry.js';
import { createServer } from './mcp.js';
import { skillCatalogOrNone, SKILL_URI } from './mcp-skills.js';
import { MCP_MAX_REQUEST_BODY_BYTES, type InFlight } from './ops/catalogue.js';
import { PushDispatcher, type PushDispatcherOptions } from './services/push-dispatcher.js';
import { StateStore } from './services/state.js';
import type { PollStats } from './services/watcher.js';
import { publicAsset, routeSite, type SiteOptions } from './site.js';
import { insecureChannelResponse, requestChannel } from './web-access.js';
import { requestTimeoutMs, webPushEnabled, type WebBackend } from './web-actions.js';
import { bearerToken } from './web-http.js';
import { warmSession } from './imap/connection.js';
import { envRaw, envTextOpt, intEnv } from './env.js';
import { allowHealthRequest, clientAddress, clientFingerprint, healthReport, overBudget } from './http-support.js';
export {
  allowMcpRequest, allowWebRequest, clientAddress, forgetBudgets, healthReport, overBudget,
  RATE_TABLE_MAX, rateTableSize, STRANGER_PER_MINUTE,
} from './http-support.js';
import { getLogger } from './logger.js';

const log = getLogger('http');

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
    read: envTextOpt('MCP_TOKEN'), write: envTextOpt('MCP_WRITE_TOKEN'), admin: envTextOpt('MCP_ADMIN_TOKEN'),
  };
  if (!tokens.read?.trim() && !tokens.write?.trim() && !tokens.admin?.trim()) return;
  const store = new StateStore();
  try {
    const adopted = adoptLegacyTokens(store, tokens);
    if (adopted.length) {
      log.error(`mailsift: the API tokens of 0.3 are now agents of their own (${adopted.join(', ')}); see Agents in the page.`);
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
  const port = options.port ?? intEnv('MCP_PORT', 8410, 0, 65_535);
  const host = options.host ?? envRaw('MCP_BIND', '127.0.0.1');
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
        if (!allowHealthRequest(client)) {
          res.writeHead(429, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'retry-after': '60' }).end();
          return;
        }
        const report = healthReport();
        res.writeHead(report.status === 'ok' ? 200 : 503, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
          .end(req.method === 'HEAD' ? undefined : JSON.stringify(report));
        return;
      }
      // Credentials cross only HTTPS or a loopback address (an SSH tunnel counts); see web-access.ts.
      const channel = requestChannel(req);
      if (channel === 'insecure') {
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
            headers['x-content-type-options'] ??= 'nosniff';
            if (channel === 'https') headers['strict-transport-security'] ??= 'max-age=31536000; includeSubDomains';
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
        const onError = (error: Error): void => log.error('MCP request failed:', error);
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
        // Through the logger, never console: this catch-all is where a provider's
        // error object is least predictable, and the logger is what blanks the
        // credential shapes such errors echo (logger.ts).
        log.error('Request failed:', error);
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
      // Said at every start, so that a deploy where the skill went missing can
      // be seen for one in the logs. Written plainly, not through the logger:
      // it must show at every log level, and it carries nothing secret.
      process.stderr.write(
        `mailsift http://${host}:${port}/ · the page, the API under /v1 and MCP at /mcp · `
        + `the owner signs in ${options.adminAuth ? 'with the administrator password' : 'at a localhost name (no settings store)'}; `
        + 'an agent presents its own token'
        + ` · skill: ${skills ? `served at ${SKILL_URI}` : 'none'}\n`,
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
