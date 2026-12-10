/**
 * The MCP door: the catalogue of operations as an MCP server.
 *
 * Nothing is defined here. Every tool is an operation of the catalogue
 * (ops/catalogue.ts), offered to the caller that may run it and run through
 * the gate (ops/gate.ts), which is where grants are checked, proposals kept
 * and the ledger written. The same operations answer the HTTP API and the
 * command line; this file is what they look like to an MCP client: tools,
 * the resources a model reads as pages, the prompts that say in which order
 * the tools work, and the skill.
 *
 * A server is made for one request and one caller. Who the caller is comes
 * from its token and from nowhere else (see listen.ts).
 */
import type { IncomingHttpHeaders } from 'node:http';
import { CallToolRequestSchema } from '@modelcontextprotocol/core';
import { McpServer, type CallToolResult } from '@modelcontextprotocol/server';
import type { SkillCatalog } from '@modelcontextprotocol/server/ext/skills';
import { z } from 'zod';
import { ROLES } from './agents/grants.js';
import { agentPrincipal, standing, type Principal } from './agents/principal.js';
import { toResourceError, toToolError } from './mcp-errors.js';
import { registerPrompts } from './mcp-prompts.js';
import { attachSkills, SKILL_INSTRUCTIONS } from './mcp-skills.js';
import { buildCatalogue, INSTRUCTIONS, type Env, type InFlight } from './ops/catalogue.js';
import { invoke, shown } from './ops/gate.js';
import { grantsOf, standingOf } from './ops/standing.js';
import { StateStore } from './services/state.js';
import type { PollStats } from './services/watcher.js';
import { APP_VERSION } from './version.js';
import type { WebBackend } from './web-actions.js';

export { MCP_MAX_REQUEST_BODY_BYTES, MCP_SEND_ATTACHMENT_MAX_BYTES, type InFlight } from './ops/catalogue.js';
export { forgetUnconfirmedSends } from './ops/actions.js';
// The budgets and the health probe live in http-support.ts, not listen.ts:
// this door must not import the server that imports it (that was a cycle).
// Starting the server is listen.ts's, imported from there by main.ts.
export {
  allowMcpRequest, allowWebRequest, clientAddress, healthReport, RATE_TABLE_MAX, rateTableSize,
} from './http-support.js';

/** What a caller may say of a call that changes something: its own reason, which the owner reads in the ledger. */
const REASON = z.string().max(500).optional().describe(
  'Why you are doing this, in a sentence of your own: the owner reads it beside what you did. Not part of what the operation takes.',
);

export interface ServerOptions {
  state?: StateStore;
  /** Who is calling. Without one, an agent is stood in from `writable` and `admin` below, as the tests ask for one. */
  principal?: Principal;
  /** The address the call came from, as a fingerprint. */
  client?: string;
  /** Stand in an agent whose mail grants all stand (the operator). */
  writable?: boolean;
  /** Stand in an agent that has the settings besides. */
  admin?: boolean;
  backend?: Partial<WebBackend>;
  inFlight?: InFlight;
  headers?: IncomingHttpHeaders;
  onRefresh?: () => Promise<PollStats>;
  /**
   * The skill, read once by whoever runs this server (mcp-skills.ts). A bare
   * instance, as in the tests, has none: it declares no extension, lists no
   * skill, and its instructions do not speak of one.
   */
  skills?: SkillCatalog;
}

/** The caller a bare instance is made for: what the three credentials of 0.3 stood for, as agents. */
function standIn(options: ServerOptions): Principal {
  if (options.principal) return options.principal;
  if (options.admin) return agentPrincipal('admin', { ...ROLES.operator, settings: 'on' });
  if (options.writable) return agentPrincipal('operator', ROLES.operator);
  return agentPrincipal('reader', ROLES.observer);
}

export function createServer(options: ServerOptions = {}): McpServer {
  const principal = standIn(options);
  const env: Env = {
    principal,
    store: options.state ?? new StateStore(),
    origin: options.client,
    backend: options.backend,
    inFlight: options.inFlight,
    headers: options.headers,
    onRefresh: options.onRefresh,
  };
  const catalogue = buildCatalogue(env);
  const server = new McpServer(
    { name: 'mailsift', version: APP_VERSION },
    // Only a server that serves the skill points the model at it, and first (see INSTRUCTIONS).
    { instructions: options.skills ? SKILL_INSTRUCTIONS + INSTRUCTIONS : INSTRUCTIONS },
  );

  /**
   * The operations this caller is offered as tools: everything it may run or
   * ask for. One its grant leaves off is not listed, so a model is never
   * shown a tool it would only be refused; the owner's own are never tools.
   */
  for (const op of catalogue.operations.values()) {
    const rule = standingOf(op.name);
    if (!rule || rule.audience !== 'all') continue;
    const needs = grantsOf(op.name);
    if (needs.length && !needs.some((grant) => standing(principal, grant) !== 'off')) continue;
    const takesReason = rule.effect === 'write' && !Object.hasOwn(op.shape, 'reason');
    server.registerTool(
      op.name,
      {
        description: op.description,
        inputSchema: takesReason ? { ...op.shape, reason: REASON } : op.shape,
        annotations: { readOnlyHint: rule.effect === 'read' },
      } as never,
      // Never reached: tools/call is answered below, through the gate.
      (async () => ({ content: [] })) as never,
    );
  }

  /**
   * Every call goes through the gate, which checks the arguments itself and
   * answers a refusal as a typed body a caller can branch on. The SDK would
   * check them first and answer with a line of its own text; these are the
   * commonest mistakes a model makes (a time without its offset, a limit over
   * the maximum), so the SDK's own handler is replaced and only ever lists.
   */
  const callTool = async (request: z.infer<typeof CallToolRequestSchema>): Promise<CallToolResult> => {
    const name = request.params.name;
    try {
      // One named but not offered is the gate's to refuse too: it says why (not granted, the owner's alone, no such operation).
      const value = await invoke(env, name, request.params.arguments ?? {}, { catalogue });
      return { content: [{ type: 'text', text: shown(value, principal, 2) }] };
    } catch (error) {
      return toToolError(error);
    }
  };

  /**
   * The resources: pages a model reads. Each is registered with the same
   * typed failures as the tools; a resource read has no `isError` result to
   * put a body in, so the structured reason travels in the JSON-RPC error's
   * `data` instead. Each handler keeps its own audit row, because only it
   * knows what it was asked for.
   */
  const registerResource: typeof server.registerResource = ((name: string, ...rest: unknown[]) => {
    const read = rest.pop();
    return server.registerResource(
      name as never,
      ...(rest as [never, never]),
      (async (...args: unknown[]) => catalogue.tracked(async () => {
        try {
          return await (read as (...a: unknown[]) => unknown)(...args);
        } catch (error) {
          throw toResourceError(error);
        }
      })) as never,
    );
  }) as typeof server.registerResource;
  for (const [name, uri, meta, read] of catalogue.resources) {
    (registerResource as (...args: unknown[]) => unknown)(name, uri, meta, read);
  }

  registerPrompts(server, { principal });
  // Through this server's own registerResource (above), so that a skill file read leaves an audit row as the others do.
  if (options.skills) {
    attachSkills(server, options.skills, registerResource, (uri, ok) => catalogue.audited('resource:skill', ok, uri));
  }
  // In place of the SDK's own handler for tools/call, now that every tool is registered (see callTool).
  server.server.setRequestHandler('tools/call', (request) => callTool(request));

  return server;
}

// The MCP server has no process of its own: it runs inside the one that
// checks the mail, at /mcp, behind an agent's token. Started as one, which is
// how a client still configured for the stdio transport would start it, it
// says so and stops rather than serving without a token or hanging on an
// empty channel. Imported, as by main and the tests, it prints nothing.
const entry = process.argv[1];
if (entry && (entry.endsWith('mcp.ts') || entry.endsWith('mcp.js'))) {
  process.stderr.write(
    'mailsift: the MCP server is not run as a process of its own. Point the client at the mailsift server instead: '
    + 'its /mcp address over HTTP, with an agent\'s token from the page (Agents → Add agent; see docs/agent-model.md).\n',
  );
  process.exit(1);
}
