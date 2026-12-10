/**
 * The first look: what an agent is given before the owner is told, and the
 * three things it can do with it.
 *
 * mailsift judges each message and tells the owner of the ones that matter.
 * With an agent at work there is a short hold between the judgement and the
 * telling. Inside it the agent can:
 *
 * - **settle** the message (`mark_handled`, with what it did): the owner is
 *   never interrupted, and reads of it in the activity;
 * - **take** it (`take_mail`): it is the agent's for a bounded time, and the
 *   owner is told only if that time runs out with the message still open;
 * - **hand it over** (`hand_to_owner`, with its reason): the owner is told at
 *   once, in the agent's words, without waiting for the hold to end;
 * - or do nothing, and the owner is told when the hold ends, exactly as if
 *   there were no agent.
 *
 * Two things keep the hold from costing the owner anything. Nothing is held
 * unless an agent that may take mail is listening: one that asked for work
 * (list_work) in the last few minutes, or that is woken at an address which
 * last answered. An agent that only reads mail now and then is not one.
 * And a verification code is never held: it is gone in minutes.
 *
 * Whatever an agent keeps from the owner, it keeps only while it has the
 * message. Its time runs out, its token is revoked, its grant is moved down:
 * the message is given back and the owner is told then.
 */
import type { MailMessage } from '../imap/message.js';
import { envText, envTextOpt } from '../env.js';
import type { MailRow, StateStore } from '../services/state.js';
import type { TriageResult } from '../services/triage.js';
import { listAgents, type Agent } from './registry.js';
import { record } from './ledger.js';
import { decisionsFor, hasUntoldDecisions, pendingCount, type Proposal } from './proposals.js';
import { actorOfAgent, agentOfActor, SERVICE_ACTOR, type Principal } from './principal.js';
import { modeOf } from './grants.js';

const DEFAULT_HOLD_SECONDS = 120;
const MAX_HOLD_SECONDS = 900;
const DEFAULT_TAKEN_MINUTES = 30;
/** An agent that asked for work this recently is at work. */
const LISTENING_MS = 10 * 60_000;

function boundedSetting(name: string, fallback: number, min: number, max: number): number {
  const raw = envTextOpt(name);
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? Math.max(min, Math.min(max, Math.floor(value))) : fallback;
}

/** How long agents have before the owner is told (Settings → Agents → First look). 0 turns the hold off. */
export function holdSeconds(): number {
  return boundedSetting('AGENT_HOLD_SECONDS', DEFAULT_HOLD_SECONDS, 0, MAX_HOLD_SECONDS);
}

/** How long an agent that took a message may keep it. */
export function takenMinutes(): number {
  return boundedSetting('AGENT_TAKEN_MINUTES', DEFAULT_TAKEN_MINUTES, 5, 240);
}

/** Whether this agent could be the one a message is held for: it may take mail, and it is working the queue. */
function listens(agent: Agent, now: number): boolean {
  if (!agent.active || modeOf(agent.grants, 'triage') !== 'on') return false;
  if (agent.lastWorkAt && now - Date.parse(agent.lastWorkAt) <= LISTENING_MS) return true;
  // Woken at an address: there unless the last wake said otherwise.
  return Boolean(agent.wakeUrl) && agent.lastWakeOk !== false;
}

/** The agents a message would be held for now. */
export function listeningAgents(store: StateStore, now = Date.now()): Agent[] {
  return listAgents(store).filter((agent) => listens(agent, now));
}

/**
 * Until when the owner's notification for a message judged now is held, or
 * undefined when it goes out at once: the hold is off, or no agent is there
 * to use it.
 */
export function holdUntil(store: StateStore, now = Date.now()): string | undefined {
  const seconds = holdSeconds();
  if (seconds <= 0) return undefined;
  return listeningAgents(store, now).length ? new Date(now + seconds * 1000).toISOString() : undefined;
}

// ---- What the owner is told when an agent hands a message over ----

const language = (): 'zh' | 'en' => (envText('LLM_OUTPUT_LANGUAGE', 'en').toLowerCase().startsWith('zh') ? 'zh' : 'en');

/** The line a handed-over message leads with, in the language the summaries are written in. */
export function handedLine(agent: string, reason: string): string {
  return language() === 'zh' ? `智能体 ${agent} 转交给你：${reason}` : `Handed to you by ${agent}: ${reason}`;
}

/**
 * The notification for a message an agent handed over, made from the stored
 * record: the outputs are given what they are given for any mail, with the
 * agent's reason first. It is told at least as a warning, whatever it was
 * judged: the agent says it needs a person.
 */
export function handedNotice(row: MailRow, agent: string, reason: string): { message: MailMessage; result: TriageResult } {
  const importance = row.importance === 'critical' ? 'critical' : 'warning';
  const message: MailMessage = {
    account: row.account,
    accountLabel: row.accountLabel ?? row.account,
    provider: '',
    folder: row.folder ?? '',
    inSpam: row.inSpam,
    uid: 0,
    messageId: row.messageId ?? `<${row.dedupKey}>`,
    ...(row.threadKey ? { threadKey: row.threadKey } : {}),
    subject: row.subject ?? '',
    fromAddr: row.sender ?? '',
    fromName: row.senderName ?? '',
    toAddrs: [],
    date: row.mailDate ?? row.createdAt,
    body: row.snippet ?? '',
    hasAttachments: Boolean(row.attachmentManifest?.items.length),
    listUnsubscribe: false,
  };
  const result: TriageResult = {
    importance,
    score: importance === 'critical' ? 100 : 60,
    summary: [handedLine(agent, reason), row.summary ?? ''].filter(Boolean).join('\n'),
    reason: row.reason ?? '',
    deadline: row.deadline ?? '',
    category: row.category ?? 'Other',
    actionRequired: true,
    decidedBy: 'agent',
  };
  return { message, result };
}

// ---- The three moves ----

export type TakeRefusal = 'gone' | 'settled' | 'handed' | 'taken';

/** An agent takes a message for a bounded time. */
export function takeMail(store: StateStore, key: string, principal: Principal, reason?: string): { row: MailRow } | { refused: TakeRefusal; row?: MailRow } {
  const until = new Date(Date.now() + takenMinutes() * 60_000).toISOString();
  const taken = store.takeMail(key, principal.actor, until);
  if ('refused' in taken) return taken;
  record(store, {
    actor: principal.actor, op: 'take_mail', outcome: 'done', key: taken.row.dedupKey, account: taken.row.account,
    detail: { until }, reason, via: principal.via,
  });
  return taken;
}

/** Give a message back: by the agent that has it, or by mailsift when its time ran out or the owner pulled the leash. */
export function releaseMail(
  store: StateStore, key: string, by: { actor: string; via?: string | undefined; why: 'let_go' | 'timeout' | 'revoked' | 'grant' | 'owner'; from?: string | undefined; reason?: string | undefined },
): MailRow | undefined {
  const before = store.getMail(key);
  const holder = before?.takenBy ?? undefined;
  const row = store.releaseMail(key, by.from, by.why === 'owner');
  if (!row) return undefined;
  record(store, {
    actor: by.actor, op: 'release_mail', outcome: 'done', key: row.dedupKey, account: row.account,
    detail: { why: by.why, ...(holder ? { from: holder } : {}) }, reason: by.reason, via: by.via ?? 'service',
  });
  return row;
}

/**
 * Hand a message to the owner. `tell` false leaves it in the queue without a
 * notification: it needs a person, and not now.
 */
export function handToOwner(store: StateStore, key: string, principal: Principal, reason: string, tell = true): MailRow | undefined {
  const row = store.handOver(key, principal.actor, reason, tell);
  if (!row) return undefined;
  if (tell) {
    const notice = handedNotice(row, principal.name, reason);
    store.rearmNotification(row.dedupKey, notice.message, notice.result);
  }
  record(store, {
    actor: principal.actor, op: 'hand_to_owner', outcome: 'done', key: row.dedupKey, account: row.account,
    detail: { told: tell }, reason, via: principal.via,
  });
  return row;
}

/** Give back what agents have kept past their time. Returns the rows given back. */
export function releaseOverdue(store: StateStore, at = new Date().toISOString()): MailRow[] {
  const released: MailRow[] = [];
  for (const row of store.overdueTakes(at)) {
    const after = releaseMail(store, row.dedupKey, { actor: SERVICE_ACTOR, why: 'timeout' });
    if (after) released.push(after);
  }
  return released;
}

// ---- What waits for an operator ----

/** A message as the queue gives it to an agent: enough to decide in the first minute, and no code. */
function brief(row: MailRow): Record<string, unknown> {
  return {
    messageId: row.dedupKey,
    account: row.account,
    from: row.senderName ? `${row.senderName} <${row.sender ?? ''}>` : row.sender,
    subject: row.subject,
    importance: row.importance,
    category: row.category,
    summary: row.summary,
    why: row.reason,
    ...(row.deadline ? { deadline: row.deadline } : {}),
    receivedAt: row.mailDate ?? row.createdAt,
    inSpam: row.inSpam,
  };
}

export interface Work {
  now: string;
  you: string;
  /** Inside the hold: the owner is told at tellsOwnerAt unless you settle it, take it or hand it over first. */
  firstLook: Array<Record<string, unknown>>;
  /** What you took, with the time by which to settle it or hand it over. */
  taken: Array<Record<string, unknown>>;
  /** What the owner decided about your proposals since you last asked. Given once. */
  decisions: Array<Record<string, unknown>>;
  /** Counts, to decide what else to look at: needs_you has the open queue, list_proposals yours. */
  waiting: { needsOwner: number; handedToOwner: number; yourProposals: number; takenByOthers: number };
  /** The hold in force, and whether a message would be held now. */
  hold: { seconds: number; takenForMinutes: number; held: boolean };
  /** True when there is nothing here to act on. */
  idle: boolean;
}

function decisionOf(proposal: Proposal): Record<string, unknown> {
  return {
    proposal: proposal.id, op: proposal.op, title: proposal.title, status: proposal.status,
    ...(proposal.key ? { messageId: proposal.key } : {}),
    decidedAt: proposal.decidedAt, decidedBy: proposal.decidedBy,
    ...(proposal.decisionNote ? { note: proposal.decisionNote } : {}),
    ...(proposal.status === 'failed' && proposal.result ? { error: proposal.result } : {}),
  };
}

/** Whether there is anything with a clock on it for this caller: what a waiting list_work comes back for. */
export function hasWork(store: StateStore, principal: Principal): boolean {
  if (principal.kind !== 'agent') return store.firstLooks(1).length > 0;
  const mayTake = modeOf(principal.grants, 'triage') !== 'off';
  return (mayTake && store.firstLooks(1).length > 0) || hasUntoldDecisions(store, principal.name);
}

/**
 * The queue as one caller sees it. Asking is what marks decisions as given,
 * so only `settle` true does that: a look that is not going to act (the
 * page's, or a peek) leaves them for the agent.
 */
export function listWork(store: StateStore, principal: Principal, settle = true): Work {
  const mine = principal.actor;
  const mayTake = principal.kind === 'owner' || modeOf(principal.grants, 'triage') !== 'off';
  const firstLook = mayTake
    ? store.firstLooks(50).map((row) => ({ ...brief(row), tellsOwnerAt: row.notifyAt }))
    : [];
  const taken = store.takenMail(principal.kind === 'agent' ? mine : undefined)
    .map((row) => ({ ...brief(row), until: row.takenUntil, ...(principal.kind === 'owner' ? { by: row.takenBy } : {}) }));
  const decisions = principal.kind === 'agent' && settle ? decisionsFor(store, principal.name).map(decisionOf) : [];
  const counts = store.agentCounts();
  const othersTaken = principal.kind === 'agent' ? store.takenMail().filter((row) => row.takenBy !== mine).length : 0;
  return {
    now: new Date().toISOString(),
    you: mine,
    firstLook,
    taken,
    decisions,
    waiting: {
      needsOwner: store.attentionCount(),
      handedToOwner: counts.handed,
      yourProposals: principal.kind === 'agent' ? pendingCount(store, principal.name) : pendingCount(store),
      takenByOthers: othersTaken,
    },
    hold: { seconds: holdSeconds(), takenForMinutes: takenMinutes(), held: holdUntil(store) !== undefined },
    idle: firstLook.length === 0 && taken.length === 0 && decisions.length === 0,
  };
}

/** Who has a message, for a caller that is not that agent: its name, never anything else about it. */
export function holderName(row: MailRow): string | undefined {
  return row.takenBy && row.takenUntil && Date.parse(row.takenUntil) > Date.now() ? agentOfActor(row.takenBy) : undefined;
}

export { actorOfAgent };
