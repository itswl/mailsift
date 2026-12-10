/**
 * The command line door, and the leash at the server's own keyboard.
 *
 * Two kinds of command live here.
 *
 * `call` and `operations` are the catalogue seen through a terminal: they ask
 * the running service over its HTTP API, as any agent would, with the token
 * in MAILSIFT_TOKEN. They take the same arguments as the MCP tool and the
 * HTTP address of the same name, and print the same answer.
 *
 *     mailsift call list_work
 *     mailsift call mark_handled messageId='<id@x>' reason='a receipt; nothing to do'
 *
 * `agent` and `agents` are the leash, for whoever can run a command on the
 * machine mailsift runs on, which is the owner: they need no token and no
 * password, and write to the database beside the mail. This is how the first
 * agent is made on a server nobody has opened in a browser, and how one is
 * stopped when the page cannot be reached.
 *
 *     mailsift agent hermes --note "works the queue at night"
 *     mailsift agent hermes --revoke
 */
import { parseArgs } from 'node:util';
import { envRaw, envTextOpt } from './env.js';
import { DEFAULT_ROLE, everyGrant, isRole, ROLE_NAMES, type Role } from './agents/grants.js';
import { record } from './agents/ledger.js';
import { OWNER_ACTOR } from './agents/principal.js';
import { AgentError, forgetAgent, listAgents, makeAgent, revokeAgent } from './agents/registry.js';
import { StateStore } from './services/state.js';

const out = (line = ''): void => { process.stdout.write(`${line}\n`); };
const err = (line: string): void => { process.stderr.write(`${line}\n`); };

export const CLI_COMMANDS = new Set(['agent', 'agents', 'call', 'operations']);

function grantsLine(grants: Record<string, string>): string {
  const standing = Object.entries(grants).filter(([, mode]) => mode !== 'off').map(([grant, mode]) => `${grant}: ${mode}`);
  return standing.length ? standing.join(', ') : 'none (it reads, and nothing more)';
}

/** Make an agent or give it a new token, revoke it, or forget it. */
function agentCommand(argv: string[]): number {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        role: { type: 'string' },
        note: { type: 'string' },
        revoke: { type: 'boolean', default: false },
        forget: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
  } catch (error) {
    err(`mailsift agent: ${error instanceof Error ? error.message : error}`);
    return 2;
  }
  const name = parsed.positionals[0];
  if (!name || parsed.positionals.length > 1) {
    err(`usage: mailsift agent <name> [--role ${ROLE_NAMES.join('|')}] [--note "..."] | --revoke | --forget`);
    return 2;
  }
  const role = parsed.values.role;
  if (role !== undefined && !isRole(role)) {
    err(`mailsift agent: there is no role "${role}". The roles are ${ROLE_NAMES.join(', ')}.`);
    return 2;
  }
  const store = new StateStore();
  try {
    if (parsed.values.revoke) {
      const revoked = revokeAgent(store, name);
      record(store, {
        actor: OWNER_ACTOR, op: 'revoke_agent', outcome: 'done', target: name, via: 'cli',
        detail: { released: revoked.released.length, withdrawn: revoked.withdrawn },
      });
      out(`agent ${name} revoked: its token no longer works.`);
      if (revoked.released.length) out(`${revoked.released.length} message(s) it had taken were given back; you are told of any it had kept from you.`);
      if (revoked.withdrawn) out(`${revoked.withdrawn} proposal(s) it was waiting on were withdrawn.`);
      return 0;
    }
    if (parsed.values.forget) {
      if (!forgetAgent(store, name)) {
        err(`mailsift agent: there is no agent named ${name}.`);
        return 1;
      }
      out(`agent ${name} forgotten. What it did stays in the ledger.`);
      return 0;
    }
    const made = makeAgent(store, { name, note: parsed.values.note, role: role as Role | undefined });
    record(store, {
      actor: OWNER_ACTOR, op: 'make_agent', outcome: 'done', target: name, via: 'cli', detail: { made: made.made, role: made.agent.role },
    });
    // The token alone on the first line, so a script can take it; the rest is for a person.
    out(made.token);
    err('');
    err(made.made === 'made'
      ? `agent ${name} made${role ? '' : ` as an ${DEFAULT_ROLE}`}. The token above is shown once.`
      : `agent ${name} has a new token; the old one no longer works. Its grants are as they were.`);
    err(`granted: ${grantsLine(everyGrant(made.agent.grants))}`);
    err('Move each grant in the page under Agents: off, ask (it waits for your word) or on.');
    err(`Connect it:  claude mcp add --transport http mailsift http://127.0.0.1:${envRaw('MCP_PORT', '8410')}/mcp --header "Authorization: Bearer <token>"`);
    return 0;
  } catch (error) {
    if (error instanceof AgentError) {
      err(`mailsift agent: ${error.message}`);
      return 1;
    }
    throw error;
  } finally {
    store.close();
  }
}

function agentsCommand(): number {
  const store = new StateStore();
  try {
    const agents = listAgents(store);
    if (!agents.length) {
      out('No agents. Make one with:  mailsift agent <name>');
      return 0;
    }
    for (const agent of agents) {
      out(`${agent.name}${agent.active ? '' : ' (revoked)'}  ·  ${agent.role}  ·  last seen ${agent.lastSeenAt ?? 'never'}`);
      out(`  ${grantsLine(everyGrant(agent.grants))}`);
      if (agent.note) out(`  ${agent.note}`);
    }
    return 0;
  } finally {
    store.close();
  }
}

/** `key=value` arguments: a value that reads as JSON is taken as that, anything else is the text it is. */
export function callArguments(pairs: string[]): Record<string, unknown> | string {
  const args: Record<string, unknown> = {};
  for (const pair of pairs) {
    const at = pair.indexOf('=');
    if (at <= 0) return `"${pair}" is not key=value`;
    const key = pair.slice(0, at);
    const raw = pair.slice(at + 1);
    try {
      args[key] = /^(?:-?\d+(?:\.\d+)?|true|false|null|\[.*\]|\{.*\})$/s.test(raw) ? JSON.parse(raw) as unknown : raw;
    } catch {
      args[key] = raw;
    }
  }
  return args;
}

function serviceAddress(): string {
  return (envTextOpt('MAILSIFT_URL') || `http://127.0.0.1:${envRaw('MCP_PORT', '8410')}`).replace(/\/+$/, '');
}

async function callCommand(argv: string[]): Promise<number> {
  const [operation, ...pairs] = argv;
  if (!operation) {
    err('usage: mailsift call <operation> [key=value ...]     (mailsift operations lists them)');
    return 2;
  }
  const args = callArguments(pairs);
  if (typeof args === 'string') {
    err(`mailsift call: ${args}`);
    return 2;
  }
  const token = envTextOpt('MAILSIFT_TOKEN');
  if (!token) {
    err('mailsift call: set MAILSIFT_TOKEN to an agent\'s token (make one with: mailsift agent <name>).');
    return 2;
  }
  let response: Response;
  try {
    response = await fetch(`${serviceAddress()}/v1/${encodeURIComponent(operation)}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(args),
      redirect: 'manual',
      signal: AbortSignal.timeout(120_000),
    });
  } catch (error) {
    err(`mailsift call: ${serviceAddress()} does not answer (${error instanceof Error ? error.message : error}). Set MAILSIFT_URL to where mailsift runs.`);
    return 1;
  }
  let body: { ok?: boolean; result?: unknown; error?: { code?: string; message?: string; hint?: string } } = {};
  try {
    body = await response.json() as typeof body;
  } catch {
    err(`mailsift call: ${serviceAddress()} answered ${response.status} without a body this command reads.`);
    return 1;
  }
  if (body.ok) {
    out(JSON.stringify(body.result, null, 2));
    return 0;
  }
  err(`${body.error?.code ?? response.status}: ${body.error?.message ?? 'the call failed'}`);
  if (body.error?.hint) err(body.error.hint);
  return 1;
}

/** Run one of the commands above. Returns the exit code. */
export async function runCli(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === 'agent') return agentCommand(rest);
  if (command === 'agents') return agentsCommand();
  if (command === 'operations') return callCommand(['list_operations', ...rest]);
  if (command === 'call') return callCommand(rest);
  return 2;
}
