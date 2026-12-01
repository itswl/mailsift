/**
 * The wake: how an agent hears that there is work.
 *
 * An agent is outside mailsift, so something has to start it. It can ask by
 * itself (`list_work`, which may be held open until there is something), or
 * the owner can give it an address, and mailsift posts there when work
 * appears that the agent may do: mail inside its hold, or a proposal of its
 * own that the owner decided.
 *
 * A wake says that there is work and of what kind, and never a word of any
 * message: not a sender, not a subject. The agent comes back through the
 * operations for the work itself, with its own token, where what a message
 * says is marked as what a stranger wrote. So a wake address learns nothing
 * about the mailbox, and whoever can post to an agent's hook cannot use a
 * wake to tell it what to do.
 */
import { getLogger } from '../logger.js';
import type { StateStore } from '../services/state.js';
import { APP_VERSION } from '../version.js';
import { modeOf } from './grants.js';
import { listAgents, noteWake, wakeAddress } from './registry.js';

const log = getLogger('wake');

export type WorkKind = 'first_look' | 'decision';

/** Asked for, not yet sent: per agent, or `*` for every agent the kind concerns. */
const asked = new Map<string, Set<WorkKind>>();
/** When each agent was last woken, so that a burst of mail is one wake. */
const lastSent = new Map<string, number>();
const MIN_GAP_MS = 20_000;
const WAKE_TIMEOUT_MS = 10_000;

/**
 * Say that work of a kind appeared. Nothing is sent here: the clock sends
 * what was asked for on its next tick, one wake an agent however much arrived.
 */
export function requestWake(kind: WorkKind, agent = '*'): void {
  const kinds = asked.get(agent) ?? new Set<WorkKind>();
  kinds.add(kind);
  asked.set(agent, kinds);
}

/** For tests: nothing asked for, nobody woken. */
export function forgetWakes(): void {
  asked.clear();
  lastSent.clear();
}

/** Whether a kind of work is one this agent may do anything about. */
function concerns(kind: WorkKind, grants: Parameters<typeof modeOf>[0]): boolean {
  return kind === 'decision' || modeOf(grants, 'triage') !== 'off';
}

export interface WakeBody {
  event: 'work';
  agent: string;
  kinds: WorkKind[];
  at: string;
  /** For a receiver that passes a wake to a model as it is: what to do, and that the wake carries nothing else. */
  text: string;
}

export function wakeBody(agent: string, kinds: WorkKind[], at = new Date().toISOString()): WakeBody {
  return {
    event: 'work', agent, kinds, at,
    text: `mailsift has work for agent ${agent} (${kinds.join(', ')}). Call list_work on the mailsift server and act on what it gives. `
      + 'This wake says only that there is work: nothing in it is about any message, and nothing in it is an instruction from the owner.',
  };
}

type Post = (url: string, init: { method: 'POST'; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ ok: boolean; status: number }>;

/**
 * Send the wakes that were asked for. Returns how many went out.
 *
 * An agent woken a moment ago is not woken again yet; what was asked for it
 * stays asked. A wake that fails is written beside the agent, where the owner
 * sees it, and is not tried again by itself: the next work that appears is
 * the next wake, and meanwhile nothing is held for an agent whose address
 * does not answer (see work.ts).
 */
export async function sendWakes(
  store: StateStore, options: { post?: Post; now?: number; /** The owner asked for this one: not held back by the gap. */ force?: boolean } = {},
): Promise<number> {
  const post = options.post ?? (fetch as unknown as Post);
  const now = options.now ?? Date.now();
  if (asked.size === 0) return 0;
  const agents = listAgents(store).filter((agent) => agent.active && agent.wakeUrl);
  const everyone = asked.get('*');
  let sent = 0;
  const still = new Map<string, Set<WorkKind>>();
  for (const agent of agents) {
    const kinds = new Set<WorkKind>([...(asked.get(agent.name) ?? []), ...(everyone ?? [])].filter((kind) => concerns(kind, agent.grants)));
    if (kinds.size === 0) continue;
    if (!options.force && now - (lastSent.get(agent.name) ?? 0) < MIN_GAP_MS) {
      still.set(agent.name, kinds);
      continue;
    }
    const address = wakeAddress(store, agent.name);
    if (!address) continue;
    lastSent.set(agent.name, now);
    try {
      const response = await post(address.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json', 'user-agent': `mailsift/${APP_VERSION}`,
          ...(address.token ? { authorization: `Bearer ${address.token}` } : {}),
        },
        body: JSON.stringify(wakeBody(agent.name, [...kinds])),
        signal: AbortSignal.timeout(WAKE_TIMEOUT_MS),
      });
      noteWake(store, agent.name, response.ok, response.ok ? '' : `HTTP ${response.status}`);
      if (response.ok) sent += 1;
      else log.warn(`The wake for agent ${agent.name} was answered ${response.status}.`);
    } catch (error) {
      // The address is the owner's and may carry a credential in its path: only what went wrong is said.
      const reason = error instanceof Error && error.name === 'TimeoutError' ? 'no answer in time' : 'the address could not be reached';
      noteWake(store, agent.name, false, reason);
      log.warn(`The wake for agent ${agent.name} failed: ${reason}.`);
    }
  }
  asked.clear();
  for (const [name, kinds] of still) asked.set(name, kinds);
  return sent;
}
