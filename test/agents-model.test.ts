import { describe, expect, it } from 'vitest';
import './setup.js';
import { ROLES } from '../src/agents/grants.js';
import { activity, record, storyOf, tally } from '../src/agents/ledger.js';
import {
  decisionsFor, expireProposals, fileProposal, getProposal, hasUntoldDecisions, listProposals, MAX_FILED_PER_DAY, MAX_PENDING_PER_AGENT,
  pendingCount, ProposalError, settleProposal, withdrawAllOf, withdrawProposal,
} from '../src/agents/proposals.js';
import {
  adoptLegacyTokens, AgentError, agentByToken, agentNameProblem, forgetAgent, getAgent, listAgents, makeAgent, noteWake,
  revokeAgent, sawAgent, setGrants, tokenDigest, updateAgent, wakeAddress,
} from '../src/agents/registry.js';
import { StateStore } from '../src/services/state.js';

/** A store with three judged messages: one critical and notified, one a warning that was not, one quiet. */
function seeded(): StateStore {
  const store = new StateStore(':memory:');
  const rows: Array<[string, string, boolean]> = [['k1', 'critical', true], ['k2', 'warning', false], ['k3', 'info', false]];
  for (const [key, importance, pushed] of rows) {
    store.markSeen(key, 'me@qq.com', `subject ${key}`);
    store.recordOutcome(key, importance, pushed, {
      messageId: `<${key}@x>`, sender: 'billing@vendor.com', senderName: 'Vendor', summary: `summary of ${key}`, folder: 'INBOX',
    });
  }
  return store;
}

const later = (minutes: number): string => new Date(Date.now() + minutes * 60_000).toISOString();
const earlier = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();

describe('the agents', () => {
  it('are made with a token shown once and kept only as its digest, as an assistant unless a role says otherwise', () => {
    const store = new StateStore(':memory:');
    const made = makeAgent(store, { name: 'hermes', note: 'works the queue' });
    expect(made.made).toBe('made');
    expect(made.token).toMatch(/^ms_[A-Za-z0-9_-]{32}$/);
    expect(made.agent).toMatchObject({ name: 'hermes', note: 'works the queue', active: true, role: 'assistant' });
    // Nothing in the table is the token itself.
    const raw = store.testSql.prepare('SELECT token_hash FROM agents WHERE name = ?').get('hermes') as { token_hash: string };
    expect(raw.token_hash).toBe(tokenDigest(made.token));
    expect(JSON.stringify(store.testSql.prepare('SELECT * FROM agents').all())).not.toContain(made.token);
    expect(agentByToken(store, made.token)?.name).toBe('hermes');
    expect(agentByToken(store, `${made.token}x`)).toBeUndefined();
    expect(agentByToken(store, '')).toBeUndefined();

    expect(makeAgent(store, { name: 'scout', role: 'apprentice' }).agent.role).toBe('apprentice');
    expect(makeAgent(store, { name: 'eyes', role: 'observer' }).agent.grants).toEqual({});
  });

  it('keep their grants when given a new token, and the old token stops working at once', () => {
    const store = new StateStore(':memory:');
    const first = makeAgent(store, { name: 'hermes', role: 'operator' });
    setGrants(store, 'hermes', { send: 'ask' });
    const second = makeAgent(store, { name: 'hermes' });
    expect(second.made).toBe('renewed');
    expect(second.agent.grants).toMatchObject({ send: 'ask', triage: 'on' });
    expect(agentByToken(store, first.token)).toBeUndefined();
    expect(agentByToken(store, second.token)?.name).toBe('hermes');
    // A role said with the new token writes the grants again.
    expect(makeAgent(store, { name: 'hermes', role: 'observer' }).agent.grants).toEqual({});
  });

  it('have names the ledger can write, and none that is somebody else’s', () => {
    for (const good of ['hermes', 'night-shift', 'a', 'agent_2', '9lives']) expect(agentNameProblem(good), good).toBeUndefined();
    for (const bad of ['', 'Hermes', '-x', 'a b', 'x'.repeat(33), 'agent:x', 'ü']) expect(agentNameProblem(bad), bad).toBeDefined();
    const store = new StateStore(':memory:');
    for (const taken of ['owner', 'mailsift']) {
      expect(() => makeAgent(store, { name: taken })).toThrow(AgentError);
    }
    expect(listAgents(store)).toEqual([]);
  });

  it('when revoked give back what they had taken and withdraw what they still asked for; what they did stays', () => {
    const store = seeded();
    makeAgent(store, { name: 'hermes', role: 'operator' });
    store.holdNotification('k2', later(2));
    store.takeMail('k2', 'agent:hermes', later(30));
    fileProposal(store, { agent: 'hermes', op: 'send_mail', args: { account: 'me@qq.com', text: 'hi' }, title: 'send a new message' });
    record(store, { actor: 'agent:hermes', op: 'take_mail', outcome: 'done', key: 'k2' });

    const revoked = revokeAgent(store, 'hermes');
    expect(revoked.agent.active).toBe(false);
    expect(revoked.released.map((row) => row.dedupKey)).toEqual(['k2']);
    expect(revoked.withdrawn).toBe(1);
    // Whoever waited to be told of it is told now, not when the agent's time would have run out.
    const row = store.getMail('k2')!;
    expect(row.takenBy).toBeNull();
    expect(Date.parse(row.notifyAt!)).toBeLessThanOrEqual(Date.now() + 1_000);
    expect(listProposals(store, { status: 'withdrawn' })).toHaveLength(1);
    expect(activity(store, { actor: 'agent:hermes' })).toHaveLength(1);
  });

  it('are forgotten only once they no longer hold a token, and stay in the ledger under their name', () => {
    const store = new StateStore(':memory:');
    makeAgent(store, { name: 'hermes' });
    record(store, { actor: 'agent:hermes', op: 'mark_handled', outcome: 'done', key: 'k1' });
    expect(() => forgetAgent(store, 'hermes')).toThrow(/revoke it first/);
    revokeAgent(store, 'hermes');
    expect(forgetAgent(store, 'hermes')).toBe(true);
    expect(getAgent(store, 'hermes')).toBeUndefined();
    expect(forgetAgent(store, 'hermes')).toBe(false);
    expect(activity(store)[0]).toMatchObject({ actor: 'agent:hermes', op: 'mark_handled' });
  });

  it('lose what they had taken when triage leaves on, and keep it while it stays on', () => {
    const store = seeded();
    makeAgent(store, { name: 'hermes', role: 'operator' });
    store.takeMail('k1', 'agent:hermes', later(30));
    expect(setGrants(store, 'hermes', { send: 'ask' }).released).toEqual([]);
    expect(store.getMail('k1')?.takenBy).toBe('agent:hermes');
    const moved = setGrants(store, 'hermes', { triage: 'ask' });
    expect(moved.before.triage).toBe('on');
    expect(moved.agent.grants.triage).toBe('ask');
    expect(moved.released.map((row) => row.dedupKey)).toEqual(['k1']);
    expect(store.getMail('k1')?.takenBy).toBeNull();
    expect(() => setGrants(store, 'nobody', { send: 'on' })).toThrow(AgentError);
  });

  it('are woken at an http address the owner gave, with a credential kept apart from it', () => {
    const store = new StateStore(':memory:');
    makeAgent(store, { name: 'hermes' });
    for (const bad of ['ftp://x.example', 'not a url', 'https://user:pw@x.example/hook']) {
      expect(() => updateAgent(store, 'hermes', { wakeUrl: bad }), bad).toThrow(AgentError);
    }
    const agent = updateAgent(store, 'hermes', { wakeUrl: 'https://agent.example/hook', wakeToken: 'secret-1' });
    expect(agent).toMatchObject({ wakeUrl: 'https://agent.example/hook', wakeTokenSet: true });
    // What is said of the agent never carries the credential.
    expect(JSON.stringify(agent)).not.toContain('secret-1');
    expect(wakeAddress(store, 'hermes')).toEqual({ url: 'https://agent.example/hook', token: 'secret-1' });
    // '' keeps the stored credential, null removes it; a new address forgets what the last one answered.
    noteWake(store, 'hermes', false, 'HTTP 500');
    updateAgent(store, 'hermes', { wakeToken: '' });
    expect(wakeAddress(store, 'hermes')?.token).toBe('secret-1');
    updateAgent(store, 'hermes', { wakeUrl: 'https://agent.example/other', wakeToken: null });
    expect(getAgent(store, 'hermes')).toMatchObject({ lastWakeOk: null, lastWakeError: null, wakeTokenSet: false });
    revokeAgent(store, 'hermes');
    expect(wakeAddress(store, 'hermes')).toBeUndefined();
  });

  it('are seen when they call, written down at most twice a minute', () => {
    const store = new StateStore(':memory:');
    const made = makeAgent(store, { name: 'hermes' });
    const at = Date.parse('2026-12-01T00:00:00Z');
    sawAgent(store, made.agent, at);
    const seen = getAgent(store, 'hermes')!;
    expect(seen.lastSeenAt).toBe(new Date(at).toISOString());
    sawAgent(store, seen, at + 10_000);
    expect(getAgent(store, 'hermes')!.lastSeenAt).toBe(new Date(at).toISOString());
    sawAgent(store, seen, at + 31_000);
    expect(getAgent(store, 'hermes')!.lastSeenAt).toBe(new Date(at + 31_000).toISOString());
  });

  it('carry the three tokens of 0.3 over as agents once each, never bringing back one the owner revoked', () => {
    const store = new StateStore(':memory:');
    const tokens = { read: 'ms_read_token_aaaaaaaaaaaaaaaaaaaa', write: 'ms_write_token_bbbbbbbbbbbbbbbbbbb', admin: 'ms_admin_token_ccccccccccccccccccc' };
    expect(adoptLegacyTokens(store, tokens)).toEqual(['reader', 'operator', 'admin']);
    expect(agentByToken(store, tokens.read)?.grants).toEqual(ROLES.observer);
    expect(agentByToken(store, tokens.write)?.grants).toEqual(ROLES.operator);
    expect(agentByToken(store, tokens.admin)?.grants).toMatchObject({ ...ROLES.operator, settings: 'on' });
    // Again, as at every start: nothing new.
    expect(adoptLegacyTokens(store, tokens)).toEqual([]);
    revokeAgent(store, 'operator');
    expect(adoptLegacyTokens(store, tokens)).toEqual([]);
    expect(agentByToken(store, tokens.write)).toBeUndefined();
    // A name taken by an agent the owner made is not taken over.
    const other = new StateStore(':memory:');
    makeAgent(other, { name: 'reader', role: 'operator' });
    expect(adoptLegacyTokens(other, { read: tokens.read })).toEqual(['reader-2']);
    expect(getAgent(other, 'reader')?.role).toBe('operator');
  });
});

describe('the ledger', () => {
  it('keeps who did what to which message and why, newest first, and filters by actor and outcome', () => {
    const store = seeded();
    record(store, { actor: 'agent:hermes', op: 'mark_handled', outcome: 'done', key: 'k1', reason: 'a receipt' });
    record(store, { actor: 'agent:scout', op: 'send_mail', outcome: 'asked', target: 'a new message', proposalId: 3 });
    record(store, { actor: 'owner', op: 'set_grants', outcome: 'done', target: 'scout', detail: { moved: { send: 'off → ask' } } });
    record(store, { actor: 'agent:scout', op: 'manage_mail', outcome: 'refused', key: 'k2', detail: { action: 'trash' } });

    expect(activity(store).map((entry) => entry.op)).toEqual(['manage_mail', 'set_grants', 'send_mail', 'mark_handled']);
    expect(activity(store, { actor: 'agents' })).toHaveLength(3);
    expect(activity(store, { actor: 'owner' })).toHaveLength(1);
    expect(activity(store, { outcome: 'refused' })[0]).toMatchObject({ actor: 'agent:scout', detail: { action: 'trash' } });
    const [first] = activity(store, { actor: 'agent:hermes' });
    // With the message it was about, as the lists show one, while it is stored.
    expect(first).toMatchObject({ reason: 'a receipt', mail: { subject: 'subject k1', sender: 'billing@vendor.com' } });
    const page = activity(store, { limit: 2 });
    expect(activity(store, { before: page[1]!.id }).map((entry) => entry.op)).toEqual(['send_mail', 'mark_handled']);
  });

  it('tells one message’s story oldest first, and counts what an actor did in a week', () => {
    const store = seeded();
    record(store, { actor: 'agent:hermes', op: 'take_mail', outcome: 'done', key: 'k2' });
    record(store, { actor: 'agent:hermes', op: 'hand_to_owner', outcome: 'done', key: 'k2', reason: 'needs you' });
    record(store, { actor: 'owner', op: 'mark_handled', outcome: 'done', key: 'k2' });
    record(store, { actor: 'agent:hermes', op: 'send_mail', outcome: 'asked' });
    record(store, { actor: 'agent:hermes', op: 'manage_mail', outcome: 'done', key: 'k1', at: earlier(60 * 24 * 9) });
    expect(storyOf(store, 'k2').map((entry) => `${entry.actor} ${entry.op}`)).toEqual([
      'agent:hermes take_mail', 'agent:hermes hand_to_owner', 'owner mark_handled',
    ]);
    expect(tally(store, 'agent:hermes', earlier(60 * 24 * 7))).toEqual({ done: 2, asked: 1, refused: 0, failed: 0, handed: 1 });
  });

  it('never fails the call it records, and holds no more than it was given room for', () => {
    const store = new StateStore(':memory:');
    const id = record(store, {
      actor: 'agent:hermes', op: 'mark_handled', outcome: 'done', reason: 'x'.repeat(2000), detail: { note: 'y'.repeat(5000) },
    });
    expect(id).toBeGreaterThan(0);
    const [entry] = activity(store);
    expect(entry!.reason).toHaveLength(500);
    store.close();
    // The database gone under it: said in the log, and nothing thrown.
    expect(record(store, { actor: 'owner', op: 'x', outcome: 'done' })).toBeUndefined();
  });
});

describe('proposals', () => {
  it('are one per thing asked: the same call asked again while it waits is the same proposal', () => {
    const store = seeded();
    const ask = { agent: 'hermes', op: 'manage_mail', args: { messageId: 'k1', action: 'trash' }, key: 'k1', title: 'trash a message', reason: 'spam' };
    const first = fileProposal(store, ask);
    expect(first.again).toBe(false);
    expect(first.proposal).toMatchObject({ status: 'pending', key: 'k1', agent: 'hermes', reason: 'spam' });
    expect(Date.parse(first.proposal.expiresAt) - Date.parse(first.proposal.createdAt)).toBe(7 * 86_400_000);
    const second = fileProposal(store, ask);
    expect(second).toMatchObject({ again: true, proposal: { id: first.proposal.id } });
    expect(fileProposal(store, { ...ask, args: { ...ask.args, action: 'archive' } }).again).toBe(false);
    expect(pendingCount(store)).toBe(2);
    expect(pendingCount(store, 'hermes')).toBe(2);
    expect(listProposals(store, { key: 'k1' })).toHaveLength(2);
  });

  it('are bounded: in number for each agent, and in what one may carry', () => {
    const store = new StateStore(':memory:');
    for (let n = 0; n < MAX_PENDING_PER_AGENT; n += 1) {
      fileProposal(store, { agent: 'busy', op: 'mark_handled', args: { messageId: `k${n}` }, title: 't' });
    }
    expect(() => fileProposal(store, { agent: 'busy', op: 'mark_handled', args: { messageId: 'one more' }, title: 't' })).toThrow(ProposalError);
    // Another agent is not held up by this one.
    expect(fileProposal(store, { agent: 'calm', op: 'mark_handled', args: { messageId: 'k' }, title: 't' }).again).toBe(false);
    expect(() => fileProposal(store, { agent: 'calm', op: 'send_mail', args: { data: 'x'.repeat(3 * 1024 * 1024 + 1) }, title: 't' }))
      .toThrow(/too large/);
  });

  it('are bounded in what one agent’s waiting proposals come to, and in how many it files a day', () => {
    const store = new StateStore(':memory:');
    const big = 'x'.repeat(3 * 1024 * 1024 - 100);
    let filed = 0;
    expect(() => {
      for (; filed < 20; filed += 1) fileProposal(store, { agent: 'heavy', op: 'send_mail', args: { text: `${filed}${big}` }, title: 't' });
    }).toThrow(/more than it may keep waiting/);
    expect(filed).toBe(10);
    // Taking back what waits makes room again, since nothing of it is carried out.
    for (const asked of listProposals(store, { agent: 'heavy' })) withdrawProposal(store, asked.id, 'heavy');
    expect(fileProposal(store, { agent: 'heavy', op: 'send_mail', args: { text: `again${big}` }, title: 't' }).again).toBe(false);
    // A day's worth of asking is the most there is, however much was taken back.
    const quick = new StateStore(':memory:');
    for (let n = 0; n < MAX_FILED_PER_DAY; n += 1) {
      const { proposal } = fileProposal(quick, { agent: 'chatty', op: 'mark_handled', args: { messageId: `k${n}` }, title: 't' });
      withdrawProposal(quick, proposal.id, 'chatty');
    }
    expect(() => fileProposal(quick, { agent: 'chatty', op: 'mark_handled', args: { messageId: 'one more' }, title: 't' }))
      .toThrow(expect.objectContaining({ code: 'too_often' }));
  });

  it('keep what was asked and not what it carried once nothing will be carried out of them', () => {
    const store = new StateStore(':memory:');
    const letter = {
      to: ['a@b.example'], subject: 'the report', text: 'y'.repeat(50_000),
      attachments: [{ name: 'report.pdf', type: 'application/pdf', data: 'z'.repeat(100_000) }],
    };
    const ask = (agent: string) => fileProposal(store, { agent, op: 'send_mail', args: letter, title: 'send a new message' }).proposal;
    const rejected = settleProposal(store, ask('a').id, { status: 'rejected', by: 'owner' });
    const withdrawn = withdrawProposal(store, ask('b').id, 'b');
    const lapsed = ask('c');
    expireProposals(store, lapsed.expiresAt);
    const revoked = ask('d');
    withdrawAllOf(store, 'd', 'the agent was revoked');
    for (const id of [rejected.id, withdrawn.id, lapsed.id, revoked.id]) {
      const kept = getProposal(store, id)!;
      expect(kept.args, String(id)).toMatchObject({ to: ['a@b.example'], subject: 'the report', attachments: [{ name: 'report.pdf', type: 'application/pdf' }] });
      expect(JSON.stringify(kept.args).length, String(id)).toBeLessThan(2_500);
    }
    // What the owner said yes to, or what failed and may be tried again, is kept whole.
    const approved = settleProposal(store, ask('e').id, { status: 'approved', by: 'owner' });
    expect(getProposal(store, approved.id)!.args).toEqual(letter);
  });

  it('are decided once; one that failed may be tried again or turned down after all', () => {
    const store = new StateStore(':memory:');
    const { proposal } = fileProposal(store, { agent: 'hermes', op: 'mark_handled', args: { messageId: 'k1' }, title: 't' });
    const failed = settleProposal(store, proposal.id, { status: 'failed', by: 'owner', result: { code: 'NOT_FOUND' } });
    expect(failed).toMatchObject({ status: 'failed', result: { code: 'NOT_FOUND' }, decidedBy: 'owner' });
    expect(settleProposal(store, proposal.id, { status: 'rejected', by: 'owner', note: 'never mind' }).status).toBe('rejected');
    expect(() => settleProposal(store, proposal.id, { status: 'approved', by: 'owner' })).toThrow(/already rejected/);
    expect(() => settleProposal(store, 999, { status: 'approved', by: 'owner' })).toThrow(ProposalError);
  });

  it('are withdrawn only by the agent that asked, and only while they wait', () => {
    const store = new StateStore(':memory:');
    const { proposal } = fileProposal(store, { agent: 'hermes', op: 'mark_handled', args: { messageId: 'k1' }, title: 't' });
    expect(() => withdrawProposal(store, proposal.id, 'scout')).toThrow(/another agent/);
    expect(withdrawProposal(store, proposal.id, 'hermes')).toMatchObject({ status: 'withdrawn', decidedBy: 'agent:hermes' });
    expect(() => withdrawProposal(store, proposal.id, 'hermes')).toThrow(/already withdrawn/);
  });

  it('expire when nobody decided them in their week', () => {
    const store = new StateStore(':memory:');
    const { proposal } = fileProposal(store, { agent: 'hermes', op: 'mark_handled', args: { messageId: 'k1' }, title: 't' });
    expect(expireProposals(store, new Date(Date.now() + 6 * 86_400_000).toISOString())).toBe(0);
    expect(expireProposals(store, new Date(Date.now() + 8 * 86_400_000).toISOString())).toBe(1);
    expect(getProposal(store, proposal.id)).toMatchObject({ status: 'expired', decidedBy: 'mailsift' });
  });

  it('are told to the agent that asked once each, with the owner’s words, and not when it withdrew them itself', () => {
    const store = new StateStore(':memory:');
    const yes = fileProposal(store, { agent: 'hermes', op: 'mark_handled', args: { messageId: 'k1' }, title: 't' }).proposal;
    const no = fileProposal(store, { agent: 'hermes', op: 'mark_handled', args: { messageId: 'k2' }, title: 't' }).proposal;
    const mine = fileProposal(store, { agent: 'hermes', op: 'mark_handled', args: { messageId: 'k3' }, title: 't' }).proposal;
    expect(hasUntoldDecisions(store, 'hermes')).toBe(false);
    settleProposal(store, yes.id, { status: 'approved', by: 'owner' });
    settleProposal(store, no.id, { status: 'rejected', by: 'owner', note: 'leave her mail to me' });
    withdrawProposal(store, mine.id, 'hermes');
    expect(hasUntoldDecisions(store, 'hermes')).toBe(true);
    expect(hasUntoldDecisions(store, 'scout')).toBe(false);
    const told = decisionsFor(store, 'hermes');
    expect(told.map((proposal) => [proposal.id, proposal.status, proposal.decisionNote])).toEqual([
      [yes.id, 'approved', null], [no.id, 'rejected', 'leave her mail to me'],
    ]);
    expect(decisionsFor(store, 'hermes')).toEqual([]);
    expect(hasUntoldDecisions(store, 'hermes')).toBe(false);
  });
});

describe('what the store keeps about who has a message', () => {
  it('lets one agent take a message, moves the time when it takes it again, and refuses the rest', () => {
    const store = seeded();
    const taken = store.takeMail('k2', 'agent:hermes', later(30));
    expect('row' in taken && taken.row).toMatchObject({ takenBy: 'agent:hermes' });
    expect(store.takeMail('k2', 'agent:scout', later(30))).toMatchObject({ refused: 'taken' });
    const moved = later(45);
    const again = store.takeMail('k2', 'agent:hermes', moved);
    expect('row' in again && again.row.takenUntil).toBe(moved);
    expect(store.takeMail('nope', 'agent:hermes', later(30))).toEqual({ refused: 'gone' });
    store.setHandled('k3', true);
    expect(store.takeMail('k3', 'agent:hermes', later(30))).toMatchObject({ refused: 'settled' });
    store.handOver('k1', 'agent:hermes', 'needs you', false);
    expect(store.takeMail('k1', 'agent:scout', later(30))).toMatchObject({ refused: 'handed' });
    // A taking whose time has passed counts for nothing, whoever it was.
    store.testSql.prepare('UPDATE seen SET taken_until = ? WHERE dedup_key = ?').run(earlier(1), 'k2');
    expect('row' in store.takeMail('k2', 'agent:scout', later(30))).toBe(true);
  });

  it('holds the owner’s notification while an agent has the message, and gives it back to them when the agent lets go', () => {
    const store = seeded();
    store.enqueueNotification('k2', { account: 'me@qq.com' } as never, { importance: 'warning' } as never);
    store.holdNotification('k2', later(2));
    expect(store.firstLooks().map((row) => row.dedupKey)).toEqual(['k2']);
    expect(store.notificationOwed('k2')).toBe(true);
    store.takeMail('k2', 'agent:hermes', later(30));
    // Out of the first look, and the notification waits for the agent's time.
    expect(store.firstLooks()).toEqual([]);
    expect(store.getMail('k2')!.notifyAt).toBe(store.getMail('k2')!.takenUntil);
    expect(store.pendingNotifications(10, true)).toEqual([]);
    expect(store.takenMail('agent:hermes').map((row) => row.dedupKey)).toEqual(['k2']);
    expect(store.agentCounts()).toEqual({ held: 0, taken: 1, handed: 0 });
    // Only the agent that has it lets go of it.
    expect(store.releaseMail('k2', 'agent:scout')).toBeUndefined();
    const released = store.releaseMail('k2', 'agent:hermes')!;
    expect(released.takenBy).toBeNull();
    // Told in a moment: a second ahead, so the push dispatcher's look cannot step over it.
    expect(Date.parse(released.notifyAt!) - Date.now()).toBeLessThanOrEqual(1_000);
    expect(store.pendingNotifications(10).map((entry) => [entry.notificationKey, entry.nextAttemptAt])).toEqual([['k2', released.notifyAt]]);
  });

  it('finds what agents kept past their time', () => {
    const store = seeded();
    store.takeMail('k1', 'agent:hermes', earlier(1));
    store.takeMail('k2', 'agent:hermes', later(10));
    expect(store.overdueTakes().map((row) => row.dedupKey)).toEqual(['k1']);
    expect(store.takenMail().map((row) => row.dedupKey)).toEqual(['k2']);
  });

  it('puts what an agent handed over in the queue whatever it was judged, back from later and from done, and nobody’s', () => {
    const store = seeded();
    expect(store.inAttention('k3')).toBe(false);
    store.takeMail('k3', 'agent:hermes', later(30));
    store.setSnoozed('k3', later(60 * 24));
    const handed = store.handOver('k3', 'agent:hermes', 'the landlord wants an answer', true)!;
    expect(handed).toMatchObject({ handedBy: 'agent:hermes', handedReason: 'the landlord wants an answer', takenBy: null, snoozedUntil: null });
    expect(store.inAttention('k3')).toBe(true);
    expect(store.attention(1)[0]!.dedupKey).toBe('k3');
    expect(store.agentCounts().handed).toBe(1);

    store.setHandled('k2', true);
    store.handOver('k2', 'agent:hermes', 'reopened', false);
    expect(store.getMail('k2')).toMatchObject({ handledAt: null, notifyAt: null });
    expect(store.inAttention('k2')).toBe(true);
  });

  it('counts a handing-over as a decision made now, so an older reply in Sent does not settle it again', () => {
    const store = seeded();
    store.recordOutcome('k1', 'critical', true, { messageId: '<k1@x>', threadKey: 'thread-1', sender: 'billing@vendor.com', folder: 'INBOX' });
    store.recordSent({
      account: 'me@qq.com', messageId: '<reply@x>', threadKey: 'thread-1', inReplyTo: '<k1@x>', answers: '<k1@x>', subject: 'Re: k1',
      fromAddr: 'me@qq.com', to: [{ name: '', address: 'billing@vendor.com' }], cc: [], bcc: [], date: earlier(60), text: 'done',
      attachmentCount: 0, attachmentNames: [], folder: 'Sent', source: 'poll',
    });
    store.handOver('k1', 'agent:hermes', 'they wrote again', false);
    expect(store.answerFromSent(['me@qq.com'])).toEqual([]);
    expect(store.getMail('k1')!.handledAt).toBeNull();
  });

  it('writes who settled a message and what they said, and a settled message is nobody’s and owed nothing', () => {
    const store = seeded();
    store.holdNotification('k2', later(2));
    store.takeMail('k2', 'agent:hermes', later(30));
    const settled = store.setHandled('k2', true, false, { actor: 'agent:hermes', note: 'a receipt; nothing to do' })!;
    expect(settled).toMatchObject({ handledBy: 'agent:hermes', handledNote: 'a receipt; nothing to do', takenBy: null, notifyAt: null });
    const back = store.setHandled('k2', false)!;
    expect(back).toMatchObject({ handledAt: null, handledBy: null, handledNote: null });
  });

  it('keeps mail inside its hold in the queue, and says when its time to be told came', () => {
    const store = seeded();
    expect(store.inAttention('k2')).toBe(false);
    store.holdNotification('k2', later(2));
    expect(store.inAttention('k2')).toBe(true);
    expect(store.agentCounts().held).toBe(1);
    const from = new Date().toISOString();
    store.holdNotification('k2', new Date(Date.now() + 5).toISOString());
    const to = new Date(Date.now() + 1_000).toISOString();
    expect(store.notifyDue(from, to).map((row) => row.dedupKey)).toEqual(['k2']);
    expect(store.notifyDue(to, later(1))).toEqual([]);
  });

  it('does not count a notification held for an agent as one that could not be delivered', () => {
    const store = seeded();
    store.enqueueNotification('k2', { account: 'me@qq.com' } as never, { importance: 'warning' } as never);
    store.holdNotification('k2', later(2));
    expect(store.notificationOutboxPending()).toBe(0);
    expect(store.notificationOutboxWithAgents()).toBe(1);
    expect(store.notificationOutboxDelayed()).toBe(0);
  });

  it('lets the owner take over what an agent has', () => {
    const store = seeded();
    store.takeMail('k2', 'agent:hermes', later(30));
    store.ownerTouched('k2');
    expect(store.getMail('k2')!.takenBy).toBeNull();
  });
});
