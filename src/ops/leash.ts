/**
 * The leash: who the agents are, and how far each may go.
 *
 * These operations are the owner's alone. No grant names them, an agent is
 * refused them whatever it holds, and they are not MCP tools: the owner is a
 * person at the page, or at the server's own command line. Everything else in
 * the catalogue can be granted because this cannot: an owner corrects an
 * agent by moving a grant down a rung or taking its token away, and an agent
 * that could undo that would not have been corrected.
 */
import {  z  } from 'zod';
import {  McpToolError  } from '../mcp-errors.js';
import {  GRANTS, MODES, ROLE_NAMES, ROLES, everyGrant, type Grant, type Mode  } from '../agents/grants.js';
import {  record, tally  } from '../agents/ledger.js';
import {  pendingCount  } from '../agents/proposals.js';
import {  actorOfAgent, SERVICE_ACTOR  } from '../agents/principal.js';
import { 
  AgentError, forgetAgent, getAgent, listAgents, makeAgent, revokeAgent, setGrants, updateAgent, type Agent,
 } from '../agents/registry.js';
import {  requestWake, sendWakes  } from '../agents/wake.js';
import {  holdSeconds, listeningAgents, takenMinutes  } from '../agents/work.js';
import type {  MailRow  } from '../services/state.js';
import type {  Builder  } from './catalogue.js';
import {  ownerInstructions  } from './work.js';

const NAME = z.string().min(1).max(32);

function refusal(error: unknown): never {
  if (error instanceof AgentError) {
    throw new McpToolError(error.code === 'no_agent' ? 'NOT_FOUND' : error.code === 'revoked' ? 'ACTION_REFUSED' : 'INVALID_ARGUMENT', error.message,
      error.code === 'no_agent' ? 'list_agents names the agents there are.' : 'Nothing was changed.');
  }
  throw error;
}

export function defineLeash(b: Builder): void {
  const { store, define } = b;

  /** An agent as the owner's page shows it: what it is granted, what it has, what it did this week. */
  const agentOut = (agent: Agent, listening: ReadonlySet<string>): Record<string, unknown> => {
    const actor = actorOfAgent(agent.name);
    const week = new Date(Date.now() - 7 * 86_400_000).toISOString();
    return {
      ...agent,
      grants: everyGrant(agent.grants),
      listening: listening.has(agent.name),
      taken: store.takenMail(actor).length,
      proposals: pendingCount(store, agent.name),
      week: tally(store, actor, week),
    };
  };

  /** Say in the ledger that messages an agent had were given back, and why. */
  const noteReleased = (rows: MailRow[], agent: string, why: 'revoked' | 'grant'): void => {
    for (const row of rows) {
      record(store, {
        actor: SERVICE_ACTOR, op: 'release_mail', outcome: 'done', key: row.dedupKey, account: row.account,
        detail: { why, from: actorOfAgent(agent) }, via: 'service',
      });
    }
  };

  define(
    'list_agents',
    {
      description:
        'The agents that work this mailbox: what each is granted and on which rung, whether it is at work, what it ' +
        'has taken, what it is asking for, and what it did in the last seven days. With the first look as it is set.',
      inputSchema: {},
    },
    async () => {
      const listening = new Set(listeningAgents(store).map((agent) => agent.name));
      return {
        agents: listAgents(store).map((agent) => agentOut(agent, listening)),
        firstLook: { holdSeconds: holdSeconds(), takenForMinutes: takenMinutes(), held: listening.size > 0 },
        instructions: ownerInstructions(),
        roles: Object.fromEntries(ROLE_NAMES.map((role) => [role, everyGrant(ROLES[role])])),
        grants: GRANTS,
      };
    },
  );

  define(
    'make_agent',
    {
      description:
        'Make an agent, or give one that exists a new token. The token is in the answer and is shown nowhere again. ' +
        'A new agent is made an assistant unless a role says otherwise: it works the queue and tidies, and asks before ' +
        'it sends, bins or changes a rule. One that exists keeps what it is granted.',
      inputSchema: {
        name: NAME,
        role: z.enum(ROLE_NAMES as [string, ...string[]]).optional(),
        note: z.string().max(300).optional(),
      },
    },
    async (args) => {
      try {
        const made = makeAgent(store, { name: args.name, note: args.note, role: args.role as keyof typeof ROLES | undefined });
        b.touch({ target: made.agent.name, detail: { made: made.made, role: made.agent.role } });
        return { made: made.made, token: made.token, agent: agentOut(made.agent, new Set()) };
      } catch (error) {
        return refusal(error);
      }
    },
  );

  define(
    'revoke_agent',
    {
      description:
        'Take an agent\'s token away. It is refused from its next call. What it had taken is given back, and you are ' +
        'told now of anything that its taking had kept from you; what it was still asking for is withdrawn. What it ' +
        'did stays on the record.',
      inputSchema: { name: NAME },
    },
    async (args) => {
      try {
        const revoked = revokeAgent(store, args.name);
        noteReleased(revoked.released, args.name, 'revoked');
        b.touch({ target: args.name, detail: { released: revoked.released.length, withdrawn: revoked.withdrawn } });
        return { revoked: true, released: revoked.released.length, withdrawn: revoked.withdrawn, agent: agentOut(revoked.agent, new Set()) };
      } catch (error) {
        return refusal(error);
      }
    },
  );

  define(
    'forget_agent',
    {
      description: 'Remove a revoked agent from the list. What it did stays in the ledger, under its name.',
      inputSchema: { name: NAME },
    },
    async (args) => {
      try {
        const gone = forgetAgent(store, args.name);
        if (!gone) throw new McpToolError('NOT_FOUND', `there is no agent named ${args.name}`);
        b.touch({ target: args.name });
        return { forgotten: true };
      } catch (error) {
        return refusal(error);
      }
    },
  );

  define(
    'set_grants',
    {
      description:
        'Move an agent\'s grants: each one named goes to the rung given (off, ask or on), the rest stay; or name a ' +
        'role to write all of them at once. It holds from the agent\'s next call. When triage leaves on, what the ' +
        'agent had taken is given back.',
      inputSchema: {
        name: NAME,
        // Only the grants being moved: a record keyed by an enum is exhaustive in Zod 4, partialRecord is not.
        grants: z.partialRecord(z.enum(GRANTS), z.enum(MODES)).optional(),
        role: z.enum(ROLE_NAMES as [string, ...string[]]).optional(),
      },
    },
    async (args) => {
      if (!args.grants && !args.role) throw new McpToolError('INVALID_ARGUMENT', 'give grants, or a role');
      try {
        const patch: Partial<Record<Grant, Mode>> = args.role
          ? { ...everyGrant(ROLES[args.role as keyof typeof ROLES]), ...(args.grants ?? {}) }
          : (args.grants ?? {});
        const changed = setGrants(store, args.name, patch);
        noteReleased(changed.released, args.name, 'grant');
        const after = everyGrant(changed.agent.grants);
        const moved = Object.fromEntries(GRANTS.filter((grant) => changed.before[grant] !== after[grant])
          .map((grant) => [grant, `${changed.before[grant]} → ${after[grant]}`]));
        b.touch({ target: args.name, detail: { moved } });
        return { agent: agentOut(changed.agent, new Set(listeningAgents(store).map((agent) => agent.name))), moved, released: changed.released.length };
      } catch (error) {
        return refusal(error);
      }
    },
  );

  define(
    'update_agent',
    {
      description:
        'Change what is written about an agent, and where it is told that there is work. wakeUrl is an address ' +
        'mailsift posts to when work appears that the agent may do; the post says only that there is work, never a ' +
        'word of any message. wakeToken goes with it as a bearer credential ("" keeps the one stored, null removes it). ' +
        'expiresAt is when the token stops working (an ISO date; null removes the expiry): a new token clears it.',
      inputSchema: {
        name: NAME,
        note: z.string().max(300).optional(),
        wakeUrl: z.string().max(2000).optional(),
        wakeToken: z.string().max(500).nullable().optional(),
        expiresAt: z.string().max(40).nullable().optional(),
      },
    },
    async (args) => {
      try {
        const agent = updateAgent(store, args.name, { note: args.note, wakeUrl: args.wakeUrl, wakeToken: args.wakeToken, expiresAt: args.expiresAt });
        b.touch({ target: args.name, detail: { ...(args.wakeUrl !== undefined ? { wake: args.wakeUrl ? 'set' : 'removed' } : {}) } });
        return { agent: agentOut(agent, new Set(listeningAgents(store).map((entry) => entry.name))) };
      } catch (error) {
        return refusal(error);
      }
    },
  );

  define(
    'test_wake',
    {
      description: 'Send one wake to an agent\'s address now, and say what it answered. It says only that there is work.',
      inputSchema: { name: NAME },
    },
    async (args) => {
      const agent = getAgent(store, args.name);
      if (!agent) throw new McpToolError('NOT_FOUND', `there is no agent named ${args.name}`);
      if (!agent.wakeUrl) throw new McpToolError('ACTION_REFUSED', `${args.name} has no wake address`, 'Give it one with update_agent.');
      requestWake('first_look', agent.name);
      // Not held back by the gap between wakes: the owner asked for this one.
      await sendWakes(store, { force: true });
      const after = getAgent(store, args.name)!;
      b.touch({ target: args.name, detail: { ok: after.lastWakeOk === true } });
      return { delivered: after.lastWakeOk === true, ...(after.lastWakeError ? { error: after.lastWakeError } : {}), at: after.lastWakeAt };
    },
  );
}
