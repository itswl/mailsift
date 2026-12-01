/**
 * Who is asking.
 *
 * Two kinds of caller reach mailsift, through the same operations. The owner
 * is a person, signed in to the page with the administrator password, and may
 * do everything. An agent is a program holding a token of its own, which the
 * owner issued and can take away, and may do what it is granted. A third name
 * appears in the ledger and never calls: `mailsift`, for what the service does
 * by itself (judging, notifying, giving back what an agent held too long).
 *
 * The ledger writes them as `owner`, `agent:<name>` and `mailsift`. An agent's
 * name comes from its token and from nowhere else, so nothing a caller says
 * can make one agent's work look like another's, or like the owner's.
 */
import { ALL_ON, modeOf, type Grant, type Grants, type Mode } from './grants.js';

/** Through which door a call came. */
export type Door = 'page' | 'mcp' | 'http' | 'cli';

export interface Principal {
  kind: 'owner' | 'agent';
  /** `owner`, or the agent's name. */
  name: string;
  /** As the ledger writes it. */
  actor: string;
  grants: Grants;
  via: Door;
}

export const OWNER_ACTOR = 'owner';
export const SERVICE_ACTOR = 'mailsift';

export function owner(via: Door = 'page'): Principal {
  return { kind: 'owner', name: 'owner', actor: OWNER_ACTOR, grants: ALL_ON, via };
}

export function agentPrincipal(name: string, grants: Grants, via: Door = 'mcp'): Principal {
  return { kind: 'agent', name, actor: actorOfAgent(name), grants, via };
}

export function actorOfAgent(name: string): string {
  return `agent:${name}`;
}

/** The agent an actor string names, or undefined for the owner and the service. */
export function agentOfActor(actor: string | null | undefined): string | undefined {
  return actor?.startsWith('agent:') ? actor.slice('agent:'.length) : undefined;
}

/** On which rung this caller stands for a grant. The owner stands on `on` for all of them. */
export function standing(principal: Principal, grant: Grant): Mode {
  return principal.kind === 'owner' ? 'on' : modeOf(principal.grants, grant);
}

/** Whether what this caller does under a grant stands. */
export function may(principal: Principal, grant: Grant): boolean {
  return standing(principal, grant) === 'on';
}
