/**
 * The gate: every operation passes through here, whoever asks and by which
 * door.
 *
 * Before an operation runs, the gate asks what the caller stands on for the
 * grant it needs:
 *
 * - the owner, or an agent whose grant is `on`: it runs, and it stands;
 * - an agent whose grant is `ask`: it does not run. What was asked is kept as
 *   a proposal, and the agent is told so. The owner carries it out, or not;
 * - an agent whose grant is `off`: it is refused, with `NOT_GRANTED`.
 *
 * Reading runs for anyone whose token is good, except a read that itself
 * stands on a grant: on `ask` it is refused rather than run, there being no
 * proposal for a read to wait in. What is the owner's alone is refused to an
 * agent whatever it is granted (`OWNER_ONLY`).
 *
 * Whatever came of it is written down: every change in the ledger, under the
 * caller's own name and with its reason, and every call, reads included, in
 * the access audit. Because this is the one place a call is let through, no
 * door can do more than another, and none can forget to write it down.
 */
import {  McpToolError  } from '../mcp-errors.js';
import {  agentPrincipal, may, owner, standing, type Principal  } from '../agents/principal.js';
import {  record, type Outcome  } from '../agents/ledger.js';
import {  fileProposal, getProposal, ProposalError, settleProposal, withAskedFiles, type Proposal  } from '../agents/proposals.js';
import {  getAgent  } from '../agents/registry.js';
import {  requestWake  } from '../agents/wake.js';
import type {  Catalogue, Env  } from './catalogue.js';
import {  auditTarget  } from './target.js';
import {  grantFor, standingOf, type Standing  } from './standing.js';
import {  sayingWithoutSecrets, subjectCarriesSecret, subjectWithoutSecrets  } from '../imap/message.js';
import type {  MailRow  } from '../services/state.js';
import {  resolveTarget, withLink  } from '../web-actions.js';
import {  handleShaped, useHandleKey  } from '../imap/mailbox.js';

/** What a caller may say of a call, in its own words: kept in the ledger, and on a message the call settles. */
const REASON_MAX = 500;

/** The plain facts of a call that the ledger keeps when the operation named no message of its own. */
const DETAIL_KEYS = ['action', 'destination', 'handled', 'until', 'label', 'kind', 'name', 'role', 'decision', 'tell'] as const;

function detailOf(args: Record<string, unknown>): Record<string, unknown> {
  const detail: Record<string, unknown> = {};
  for (const key of DETAIL_KEYS) {
    const value = args[key];
    if (typeof value === 'string' && value) detail[key] = value.slice(0, 200);
    else if (typeof value === 'boolean') detail[key] = value;
  }
  if (Array.isArray(args['messageIds'])) detail['messages'] = (args['messageIds'] as unknown[]).length;
  if (args['replyTo']) detail['kind'] = 'reply';
  else if (args['forward']) detail['kind'] = 'forward';
  return detail;
}

/** What an answer shows of a proposal: enough to find it again and say what it stands for. */
function proposalView(proposal: Proposal): Record<string, unknown> {
  return {
    id: proposal.id, op: proposal.op, title: proposal.title, status: proposal.status,
    ...(proposal.key ? { messageId: proposal.key } : {}), expiresAt: proposal.expiresAt,
  };
}

export interface InvokeOptions {
  /** A catalogue already built for this caller, when a door has one in hand. */
  catalogue?: Catalogue;
  /**
   * The owner said yes to a proposal: the operation runs as the agent that
   * asked, whatever rung its grant stands on now, and the ledger says who
   * allowed it.
   */
  approved?: { proposalId: number; by: string };
}

function ledger(
  env: Env, name: string, outcome: Outcome, args: Record<string, unknown>, catalogue: Catalogue | undefined,
  extra: { proposalId?: number | undefined; detail?: Record<string, unknown> } = {},
): void {
  const base = {
    actor: env.principal.actor, op: name, reason: env.reason, via: env.principal.via,
    ...(extra.proposalId !== undefined ? { proposalId: extra.proposalId } : {}),
  };
  const touched = catalogue?.touched.splice(0) ?? [];
  if (outcome === 'done' && touched.length) {
    for (const entry of touched) {
      record(env.store, {
        ...base, outcome: entry.ok === false ? 'failed' : 'done', key: entry.key, account: entry.account, target: entry.target,
        detail: { ...detailOf(args), ...(entry.detail ?? {}), ...(extra.detail ?? {}) },
      });
    }
    return;
  }
  const about = standingOf(name)?.about?.(args);
  record(env.store, {
    ...base, outcome, key: about?.messageId ? keyOf(env, about.messageId, about.account) : undefined, account: about?.account,
    target: about?.messageId ? undefined : auditTarget(args),
    detail: { ...detailOf(args), ...(extra.detail ?? {}) },
  });
}

/** The key of the stored record an id names, or undefined: for the ledger, which never fails a call. */
function keyOf(env: Env, messageId: string, account?: string): string | undefined {
  try {
    // A live handle names the stored record of that very message, when mailsift stored it.
    if (handleShaped(messageId)) {
      useHandleKey(env.store);
      const resolved = resolveTarget(env.store, messageId.trim());
      return 'target' in resolved ? resolved.target.row?.dedupKey : undefined;
    }
    const records = env.store.recordsFor(messageId);
    const mine = account ? records.find((entry) => entry.account === account) : records[0];
    return mine?.dedupKey;
  } catch {
    return undefined;
  }
}

/**
 * Run one operation for one caller. Answers with the operation's value, or
 * with what became of the call when it did not run (a proposal was filed);
 * throws a typed error for everything else.
 */
export async function invoke(env: Env, name: string, rawArgs: unknown, options: InvokeOptions = {}): Promise<unknown> {
  // Built lazily, and only here: a static import of buildCatalogue would
  // close the cycle catalogue → work → gate → catalogue. Doors that already
  // hold a catalogue (MCP) pass it in and never pay the import.
  const catalogue = options.catalogue ?? (await import('./catalogue.js')).buildCatalogue(env);
  const op = catalogue.operations.get(name);
  const rule = standingOf(name);
  const principal = env.principal;
  // An operation the owner alone has is, to an agent, an operation that does not exist: it is not listed either.
  if (!op || !rule || (rule.audience === 'owner' && principal.kind !== 'owner' && !options.approved)) {
    if (op && rule) {
      catalogue.audited(name, false, undefined);
      throw new McpToolError('OWNER_ONLY', `${name} is the owner's alone`);
    }
    throw new McpToolError('INVALID_ARGUMENT', `there is no operation named ${name.slice(0, 100)}`,
      'list_operations names every operation, with whether you may run it and on which rung.');
  }

  // The caller's own words for why, kept apart from what the operation takes, unless the operation takes a reason itself.
  let args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? { ...(rawArgs as Record<string, unknown>) } : {};
  env.reason = undefined;
  if (!Object.hasOwn(op.shape, 'reason')) {
    if (typeof args['reason'] === 'string' && args['reason'].trim()) env.reason = args['reason'].trim().slice(0, REASON_MAX);
    delete args['reason'];
  } else if (typeof args['reason'] === 'string') {
    env.reason = args['reason'].trim().slice(0, REASON_MAX) || undefined;
  }

  const parsed = await op.schema.safeParseAsync(args);
  if (!parsed.success) {
    catalogue.audited(name, false, auditTarget(args));
    const said = parsed.error.issues.slice(0, 5)
      .map((issue) => `${issue.path.length ? `${issue.path.join('.')}: ` : ''}${issue.message}`).join('; ');
    throw new McpToolError('INVALID_ARGUMENT', `invalid arguments for ${name}: ${said}`,
      `Check the argument against what ${name} takes (list_operations, or tools/list) and call it again.`);
  }
  args = parsed.data as Record<string, unknown>;

  // Where the mailbox decides it (a move into the bin is binning), the catalogue says; otherwise the table.
  const grant = (options.approved ? undefined : await catalogue.needs?.(name, args)) ?? grantFor(rule, args);
  const mode = options.approved || !grant ? 'on' : standing(principal, grant);
  if (mode === 'off') {
    catalogue.audited(name, false, auditTarget(args));
    if (rule.effect === 'write') ledger(env, name, 'refused', args, catalogue);
    throw new McpToolError('NOT_GRANTED', `${name} needs the grant "${grant}", which you are not given`);
  }
  if (mode === 'ask' && rule.effect === 'write') return propose(env, name, rule, args, catalogue);
  // A read that stands on a grant does not run on `ask` either: there is no
  // proposal a read could wait for, and running it would make ask mean on.
  // Reads that need no grant (`grant` null) are unaffected.
  if (mode === 'ask' && grant) {
    catalogue.audited(name, false, auditTarget(args));
    throw new McpToolError('NOT_GRANTED', `${name} needs the grant "${grant}", which for you stands on "ask": asking covers writes, and a read on ask is not read at all`);
  }

  // Fail-closed accounting for writes: the intent row is written (and sealed)
  // before anything runs. If it cannot be written — the database is locked, a
  // disk is full — the write is refused rather than carried out unrecorded.
  // The outcome row follows under the same name; intent rows are filtered
  // from every view (agents/ledger.ts).
  if (rule.effect === 'write') {
    const intentId = record(env.store, {
      actor: principal.actor, op: name, outcome: 'intent', reason: env.reason, via: principal.via,
      ...(options.approved ? { proposalId: options.approved.proposalId } : {}),
      target: auditTarget(args),
      detail: detailOf(args),
    });
    if (intentId === undefined) {
      catalogue.audited(name, false, auditTarget(args));
      throw new McpToolError('PROVIDER_ERROR', `${name} could not be recorded, so it was not carried out`);
    }
  }

  let value: unknown;
  catalogue.ledgered = false;
  try {
    value = await catalogue.tracked(() => op.run(args as never));
  } catch (error) {
    catalogue.audited(name, false, auditTarget(args));
    if (rule.effect === 'write') {
      ledger(env, name, 'failed', args, catalogue, {
        proposalId: options.approved?.proposalId,
        detail: error instanceof McpToolError ? { code: error.code } : {},
      });
    }
    throw error;
  }
  catalogue.audited(name, true, auditTarget(args));
  if (rule.effect === 'write' && !catalogue.ledgered) {
    ledger(env, name, 'done', args, catalogue, {
      proposalId: options.approved?.proposalId,
      ...(options.approved ? { detail: { approvedBy: options.approved.by } } : {}),
    });
  }
  return principal.kind === 'owner' ? forOwner(value) : value;
}

/**
 * An answer as the owner is given it: every stored message in it with its
 * provider and its link out to the provider's own page, wherever in the
 * answer it stands. An agent is given the record as it is stored; a link to
 * a web mailbox is of use to a person at a browser.
 */
function forOwner(value: unknown, depth = 0): unknown {
  if (depth > 6 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => forOwner(item, depth + 1));
  const object = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(object)) out[key] = forOwner(inner, depth + 1);
  const isRow = typeof object['dedupKey'] === 'string' && typeof object['account'] === 'string'
    && 'importance' in object && 'createdAt' in object && !('link' in object);
  return isRow ? withLink(out as unknown as MailRow) : out;
}

/** Keep what an agent asked for, and tell it so. Nothing has changed anywhere. */
function propose(env: Env, name: string, rule: Standing, args: Record<string, unknown>, catalogue: Catalogue): Record<string, unknown> {
  const about = rule.about?.(args);
  const key = about?.messageId ? keyOf(env, about.messageId, about.account) : undefined;
  let filed: { proposal: Proposal; again: boolean };
  try {
    filed = fileProposal(env.store, {
      agent: env.principal.name, op: name, args, key: key ?? null, account: about?.account ?? null,
      title: rule.title?.(args) ?? name, ...(env.reason ? { reason: env.reason } : {}),
    });
  } catch (error) {
    catalogue.audited(name, false, auditTarget(args));
    if (error instanceof ProposalError) {
      throw new McpToolError('ACTION_REFUSED', error.message, error.code === 'too_many'
        ? 'Wait for the owner to decide what already waits, or take back what is no longer wanted with withdraw_proposal.'
        : error.code === 'too_often'
          ? 'Ask for nothing more today: the owner decides what already waits, and tomorrow you may ask again.'
          : 'Ask for less in one call: fewer or smaller files.');
    }
    throw error;
  }
  catalogue.audited(name, true, auditTarget(args));
  if (!filed.again) {
    record(env.store, {
      actor: env.principal.actor, op: name, outcome: 'asked', key, account: about?.account, reason: env.reason,
      via: env.principal.via, proposalId: filed.proposal.id,
      target: key ? undefined : auditTarget(args),
    });
  }
  return {
    applied: false,
    mode: 'ask',
    proposal: proposalView(filed.proposal),
    note: (filed.again ? 'This was already asked and still waits for the owner. ' : '')
      + 'Nothing was done: your grant for this stands on "ask", so it waits for the owner, who carries it out exactly as asked '
      + 'or turns it down. list_work tells you what they decided. Do not ask again, and do not try another way round.',
  };
}

/**
 * The owner decided a proposal.
 *
 * Approved, it is carried out now, as the agent that asked, with the
 * arguments it gave: every check the operation makes runs against the mailbox
 * as it is at this moment. With `changes`, the owner altered what was asked
 * (a word in a letter, a different folder): it is then the owner's own act,
 * run in the owner's name, and the proposal is recorded as approved with
 * changes. Rejected, nothing runs. Either way the agent is told, in the
 * owner's words when there are any.
 */
export async function decide(
  env: Env, id: number, decision: 'approve' | 'reject', note?: string, changes?: Record<string, unknown>,
): Promise<{ proposal: Proposal; result?: unknown; error?: { code: string; message: string } }> {
  const store = env.store;
  const before = getProposal(store, id);
  if (!before) throw new McpToolError('NOT_FOUND', `there is no proposal ${id}`, 'list_proposals lists the ones that wait.');
  if (before.status !== 'pending' && before.status !== 'failed') {
    throw new McpToolError('ACTION_REFUSED', `proposal ${id} was already ${before.status}`, 'Nothing was done. list_proposals shows what still waits.');
  }
  const by = env.principal.actor;
  if (decision === 'reject') {
    const proposal = settleProposal(store, id, { status: 'rejected', by, note });
    record(store, {
      actor: by, op: 'decide_proposal', outcome: 'done', key: proposal.key, account: proposal.account, via: env.principal.via,
      proposalId: id, detail: { decision: 'reject', of: proposal.op, agent: proposal.agent }, reason: note,
    });
    requestWake('decision', proposal.agent);
    return { proposal };
  }

  const changed = changes && Object.keys(changes).length > 0;
  // As the agent that asked, unless the owner changed what was asked: then it is the owner's.
  // The act is the agent's, whatever became of it since: the owner's word is what lets it through, and the
  // ledger says so (approvedBy). Only a change of the owner's own makes it the owner's.
  const actor: Principal = changed
    ? owner(env.principal.via)
    : agentPrincipal(before.agent, getAgent(store, before.agent)?.grants ?? {}, env.principal.via);
  const runEnv: Env = { ...env, principal: actor, ...(before.key ? { approvedFor: before.key } : {}) };
  const args = { ...before.args, ...(changed ? withAskedFiles(changes, before.args) : {}), ...(before.reason ? { reason: before.reason } : {}) };
  try {
    const result = await invoke(runEnv, before.op, args, { approved: { proposalId: id, by } });
    const proposal = settleProposal(store, id, {
      status: 'approved', by, note: note ?? (changed ? 'carried out with the owner\'s changes' : undefined), result,
    });
    // An operation that writes its own line in the ledger (taking, handing over) writes it without the
    // owner's yes: that is written beside it, so the ledger says who let it through.
    const noted = store.agents.ledgerHasDoneRow(id, before.op) ? {} : undefined;
    if (!noted) {
      record(store, {
        actor: by, op: 'decide_proposal', outcome: 'done', key: proposal.key, account: proposal.account, via: env.principal.via,
        proposalId: id, detail: { decision: 'approve', of: proposal.op, agent: proposal.agent, ...(changed ? { changed: true } : {}) },
      });
    }
    requestWake('decision', proposal.agent);
    return { proposal, result };
  } catch (error) {
    const body = error instanceof McpToolError ? error.toBody() : { code: 'PROVIDER_ERROR', message: 'it could not be carried out' };
    const proposal = settleProposal(store, id, { status: 'failed', by, note, result: body });
    requestWake('decision', proposal.agent);
    return { proposal, error: { code: body.code, message: body.message } };
  }
}

/**
 * What a caller is shown of an answer. A verification code is the owner's to
 * see, and an agent's only when it is granted them: a model's answers can go
 * anywhere, and a one-time code it was handed goes with them.
 */
export function shown(value: unknown, principal: Principal, space?: number): string {
  const seesCodes = principal.kind === 'owner' || may(principal, 'codes');
  return JSON.stringify(value, seesCodes ? undefined : function hide(this: unknown, key: string, inner: unknown) {
    if (key === 'verificationCode') return undefined;
    // A sender may put the code in the subject itself ("123456 is your code"): the subject is kept, and the code is not.
    if (key === 'subject' && typeof inner === 'string') return subjectWithoutSecrets(inner);
    // And what is said of a message whose subject says it carries one is not given either: its preview, its summary,
    // its text, which say the same code again.
    if (typeof inner === 'string' && SAID_OF_A_MESSAGE.has(key) && this && typeof this === 'object') {
      const subject = (this as Record<string, unknown>)['subject'];
      if (typeof subject === 'string' && subjectCarriesSecret(subject)) return sayingWithoutSecrets(inner, subject);
    }
    return inner;
  }, space);
}

/** The fields of an answer that say what a message says, beside its subject. */
const SAID_OF_A_MESSAGE = new Set(['snippet', 'preview', 'summary', 'reason', 'text', 'quoted', 'html', 'body', 'forwarded']);


