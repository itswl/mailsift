import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './setup.js';
import { agentEnv, asAgent, asOwner, ownerEnv, refusalOf } from './helpers.js';
import { ROLES, type Grants } from '../src/agents/grants.js';
import { activity } from '../src/agents/ledger.js';
import { getProposal, listProposals } from '../src/agents/proposals.js';
import { agentPrincipal, owner } from '../src/agents/principal.js';
import { agentByToken, getAgent, makeAgent } from '../src/agents/registry.js';
import { callArguments, runCli } from '../src/cli.js';
import { createServer } from '../src/mcp.js';
import { buildCatalogue } from '../src/ops/catalogue.js';
import { decide, invoke, shown } from '../src/ops/gate.js';
import { STANDING } from '../src/ops/standing.js';
import { StateStore } from '../src/services/state.js';
import { forgetLive, type WebBackend } from '../src/web-actions.js';

const later = (minutes: number): string => new Date(Date.now() + minutes * 60_000).toISOString();

/** The mailbox as the operations reach it: every action works, and nothing leaves this process. */
const backend: Partial<WebBackend> = {
  act: async (account, messageId, action) => ({ action, account: account.username, messageId, sourceFolder: 'INBOX' }),
};

function seeded(): StateStore {
  const store = new StateStore(':memory:');
  const rows: Array<[string, string, boolean]> = [['k1', 'critical', true], ['k2', 'warning', true], ['k3', 'info', false]];
  for (const [key, importance, pushed] of rows) {
    store.markSeen(key, 'me@qq.com', `subject ${key}`);
    store.recordOutcome(key, importance, pushed, {
      messageId: `<${key}@x>`, sender: 'billing@vendor.com', senderName: 'Vendor', summary: `summary of ${key}`, folder: 'INBOX',
    });
  }
  return store;
}

const agent = (name: string, grants: Grants) => ({ name, grants });
const OPERATOR = agent('hermes', ROLES.operator);
const ASSISTANT = agent('helper', ROLES.assistant);
const READER = agent('eyes', ROLES.observer);
/** On trial: everything it asks for waits for the owner. */
const APPRENTICE = agent('trainee', ROLES.apprentice);

beforeEach(() => {
  process.env.MAIL_ACCOUNT_1 = 'gmail_pw|me@qq.com|pw';
  // A message read a moment ago is kept for a few minutes: each test's mailbox is its own.
  forgetLive();
});

describe('the gate', () => {
  it('lets anyone whose token is good read, granted or not', async () => {
    const store = seeded();
    expect(await asAgent(store, READER, 'needs_you')).toMatchObject({ count: 2 });
    expect(await asAgent(store, READER, 'whoami')).toMatchObject({ you: 'agent:eyes', grants: { triage: 'off', send: 'off' } });
  });

  it('does not carry out a write it cannot record first', async () => {
    const store = seeded();
    // The ledger is the one table the intent row must land in: without it, a
    // write that cannot be recorded is refused before it runs, not after.
    store.testSql.exec('DROP TABLE ledger');
    expect(await refusalOf(invoke(ownerEnv(store), 'mark_handled', { messageId: 'k1', handled: true })))
      .toMatchObject({ code: 'PROVIDER_ERROR' });
    expect(store.getMail('k1')?.handledAt).toBeNull();
  });

  it('refuses what an agent is not granted, says so in the ledger, and changes nothing', async () => {
    const store = seeded();
    const refusal = await refusalOf(asAgent(store, READER, 'mark_handled', { messageId: 'k1', reason: 'done' }, { backend }));
    expect(refusal).toMatchObject({ code: 'NOT_GRANTED' });
    expect(refusal.hint).toContain('whoami');
    expect(store.getMail('k1')!.handledAt).toBeNull();
    expect(activity(store)[0]).toMatchObject({ actor: 'agent:eyes', op: 'mark_handled', outcome: 'refused', key: 'k1' });
  });

  it('runs what an agent is granted, and writes it down in the agent’s name with its reason, on the message it settled', async () => {
    const store = seeded();
    const answer = await asAgent(store, OPERATOR, 'mark_handled', { messageId: 'k1', reason: 'a receipt; nothing to do' }, { backend });
    expect(answer).toMatchObject({ handled: true });
    expect(store.getMail('k1')).toMatchObject({ handledBy: 'agent:hermes', handledNote: 'a receipt; nothing to do' });
    expect(activity(store)[0]).toMatchObject({
      actor: 'agent:hermes', op: 'mark_handled', outcome: 'done', key: 'k1', reason: 'a receipt; nothing to do', via: 'mcp',
    });
  });

  it('keeps what an agent may only ask for as one proposal, however often it asks, and does nothing', async () => {
    const store = seeded();
    const ask = { account: 'me@qq.com', to: ['a@b.example'], subject: 'hello', text: 'Hi there', reason: 'they asked for an answer' };
    const first = await asAgent(store, ASSISTANT, 'send_mail', ask, { backend });
    expect(first).toMatchObject({ applied: false, mode: 'ask', proposal: { op: 'send_mail', status: 'pending' } });
    const again = await asAgent(store, ASSISTANT, 'send_mail', ask, { backend });
    expect(again['note']).toMatch(/already asked/);
    expect((again['proposal'] as { id: number }).id).toBe((first['proposal'] as { id: number }).id);
    const [proposal] = listProposals(store);
    // The arguments kept are those the operation takes; the reason is kept apart from them.
    expect(proposal).toMatchObject({ agent: 'helper', reason: 'they asked for an answer', args: { to: ['a@b.example'], text: 'Hi there' } });
    expect(proposal!.args).not.toHaveProperty('reason');
    expect(activity(store).filter((entry) => entry.outcome === 'asked')).toHaveLength(1);
  });

  it('carries out what the owner said yes to, as the agent that asked, and tells the agent', async () => {
    const store = seeded();
    makeAgent(store, { name: 'helper', role: 'assistant' });
    await asAgent(store, ASSISTANT, 'manage_mail', { messageId: 'k3', action: 'trash', reason: 'a newsletter' }, { backend });
    const [asked] = listProposals(store);
    expect(asked).toMatchObject({ key: 'k3', title: 'trash a message' });
    const decided = await asOwner(store, 'decide_proposal', { id: asked!.id, decision: 'approve' }, { backend });
    expect(decided['proposal']).toMatchObject({ status: 'approved', decidedBy: 'owner' });
    const done = activity(store).find((entry) => entry.op === 'manage_mail' && entry.outcome === 'done')!;
    expect(done).toMatchObject({ actor: 'agent:helper', key: 'k3', proposalId: asked!.id, reason: 'a newsletter', detail: { approvedBy: 'owner' } });
    expect(store.getMail('k3')!.handledBy).toBe('agent:helper');
    const work = await asAgent(store, ASSISTANT, 'list_work');
    expect(work['decisions']).toEqual([expect.objectContaining({ proposal: asked!.id, status: 'approved' })]);
  });

  it('writes the owner’s yes beside an approved act that writes its own line in the ledger', async () => {
    const store = seeded();
    await asAgent(store, APPRENTICE, 'hand_to_owner', { messageId: 'k3', reason: 'a contract to sign' }, { backend });
    const [asked] = listProposals(store);
    await asOwner(store, 'decide_proposal', { id: asked!.id, decision: 'approve' }, { backend });
    expect(store.getMail('k3')).toMatchObject({ handedBy: 'agent:trainee', handedReason: 'a contract to sign' });
    const lines = activity(store).filter((entry) => entry.outcome === 'done');
    expect(lines.map((entry) => [entry.actor, entry.op])).toEqual([['owner', 'decide_proposal'], ['agent:trainee', 'hand_to_owner']]);
    expect(lines[0]).toMatchObject({ proposalId: asked!.id, detail: { decision: 'approve', of: 'hand_to_owner', agent: 'trainee' } });
    // An act the gate writes itself carries the yes, and is not written twice.
    await asAgent(store, APPRENTICE, 'mark_handled', { messageId: 'k2' }, { backend });
    const [second] = listProposals(store);
    await asOwner(store, 'decide_proposal', { id: second!.id, decision: 'approve' }, { backend });
    expect(activity(store).filter((entry) => entry.proposalId === second!.id && entry.outcome === 'done').map((entry) => entry.op)).toEqual(['mark_handled']);
  });

  it('writes an approved act in the name of the agent that asked, even one no longer in the list', async () => {
    const store = seeded();
    await asAgent(store, APPRENTICE, 'mark_handled', { messageId: 'k2', reason: 'paid' }, { backend });
    const [asked] = listProposals(store);
    await asOwner(store, 'decide_proposal', { id: asked!.id, decision: 'approve' }, { backend });
    expect(store.getMail('k2')).toMatchObject({ handledBy: 'agent:trainee', handledNote: 'paid' });
    expect(activity(store)[0]).toMatchObject({ actor: 'agent:trainee', outcome: 'done', detail: { approvedBy: 'owner' } });
  });

  it('withdraws what a revoked agent asked for, the failed with the waiting, so nobody approves it later', async () => {
    const store = seeded();
    makeAgent(store, { name: 'trainee', role: 'apprentice' });
    await asAgent(store, APPRENTICE, 'mark_handled', { messageId: 'k1' }, { backend });
    await asAgent(store, APPRENTICE, 'mark_handled', { messageId: 'k2' }, { backend });
    const [second, first] = listProposals(store);
    store.testSql.prepare("UPDATE proposals SET status = 'failed' WHERE id = ?").run(first!.id);
    await asOwner(store, 'revoke_agent', { name: 'trainee' });
    expect(getProposal(store, first!.id)!.status).toBe('withdrawn');
    expect(getProposal(store, second!.id)!.status).toBe('withdrawn');
    expect(await refusalOf(asOwner(store, 'decide_proposal', { id: first!.id, decision: 'approve' }, { backend }))).toMatchObject({ code: 'ACTION_REFUSED' });
  });

  it('shows the owner everything a proposal would do: files by name and size, secrets masked, the messages it names', async () => {
    const store = seeded();
    const data = Buffer.from('%PDF-1.7 a report').toString('base64');
    await asAgent(store, APPRENTICE, 'send_mail', {
      account: 'me@qq.com', to: ['a@b.example'], bcc: ['quiet@c.example'], subject: 'the report', text: 'Attached.',
      attachments: [{ name: 'report.pdf', type: 'application/pdf', data }], reason: 'they asked',
    }, { backend });
    await asAgent(store, agent('tuner', { settings: 'ask' }), 'update_settings', { values: { DIGEST_HOUR: '7', LLM_API_KEY: 'sk-agent-1' } });
    await asAgent(store, APPRENTICE, 'mark_handled', { messageIds: ['k1', 'k2', 'k3'] }, { backend });
    const listed = (await asOwner(store, 'list_proposals'))['proposals'] as Array<Record<string, any>>;
    const letter = listed.find((proposal) => proposal['op'] === 'send_mail')!;
    expect(letter['args']).toMatchObject({ bcc: ['quiet@c.example'], attachments: [{ index: 0, name: 'report.pdf', type: 'application/pdf', size: 17 }] });
    expect(JSON.stringify(letter)).not.toContain(data);
    const settings = listed.find((proposal) => proposal['op'] === 'update_settings')!;
    expect(settings['args']['values']).toEqual({ DIGEST_HOUR: '7', LLM_API_KEY: { secret: true } });
    expect(JSON.stringify(listed)).not.toContain('sk-agent-1');
    const bulk = listed.find((proposal) => proposal['op'] === 'mark_handled')!;
    expect(bulk['targets']).toMatchObject({ count: 3, mail: [{ messageId: 'k1', subject: 'subject k1', sender: 'billing@vendor.com' }, { messageId: 'k2' }, { messageId: 'k3' }] });
    // The page's overview gives the same card.
    const overview = await asOwner(store, 'overview', { queue: 20 });
    expect(JSON.stringify(overview['waiting'])).not.toContain(data);

    // A letter the owner changes keeps the agent's file it did not take off, which the page only ever saw by name.
    const sent: Array<Record<string, any>> = [];
    const mailbox = {
      ...backend, sending: () => ({ available: true }), savesSentCopy: () => false, appendSent: async () => 'Sent',
      send: async (_account: unknown, mail: Record<string, any>) => { sent.push(mail); return { messageId: '<sent@x>', raw: Buffer.from('r'), copy: Buffer.from('r'), accepted: mail['to'], rejected: [] }; },
    } as unknown as Partial<WebBackend>;
    const decided = await asOwner(store, 'decide_proposal', {
      id: letter['id'], decision: 'approve',
      changes: { text: 'Attached, with mine.', attachments: [{ fromProposal: 0 }, { name: 'mine.txt', type: 'text/plain', data: Buffer.from('hi').toString('base64') }] },
    }, { backend: mailbox });
    expect(decided['proposal']).toMatchObject({ status: 'approved' });
    expect(sent[0]!['attachments'].map((file: { filename: string }) => file.filename)).toEqual(['report.pdf', 'mine.txt']);
  });

  it('carries out a letter the owner changed in the owner’s own name', async () => {
    const store = seeded();
    const env = ownerEnv(store, { backend });
    await asAgent(store, APPRENTICE, 'mark_handled', { messageId: 'k2', handled: true }, { backend });
    const [asked] = listProposals(store);
    await decide(env, asked!.id, 'approve', undefined, { messageId: 'k1' });
    expect(store.getMail('k1')!.handledBy).toBe('owner');
    expect(store.getMail('k2')!.handledAt).toBeNull();
    expect(getProposal(store, asked!.id)).toMatchObject({ status: 'approved', decisionNote: 'carried out with the owner\'s changes' });
  });

  it('does nothing for what the owner turned down, and tells the agent in the owner’s words', async () => {
    const store = seeded();
    await asAgent(store, APPRENTICE, 'mark_handled', { messageId: 'k2' }, { backend });
    const [asked] = listProposals(store);
    await asOwner(store, 'decide_proposal', { id: asked!.id, decision: 'reject', note: 'I deal with her mail myself' });
    expect(store.getMail('k2')!.handledAt).toBeNull();
    expect((await asAgent(store, APPRENTICE, 'list_work'))['decisions']).toEqual([
      expect.objectContaining({ status: 'rejected', note: 'I deal with her mail myself' }),
    ]);
    expect(await refusalOf(asOwner(store, 'decide_proposal', { id: asked!.id, decision: 'approve' }))).toMatchObject({ code: 'ACTION_REFUSED' });
  });

  it('marks what could not be carried out as failed, with why, and lets it be tried again', async () => {
    const store = seeded();
    await asAgent(store, APPRENTICE, 'mark_handled', { messageId: 'k2' }, { backend });
    const [asked] = listProposals(store);
    const kept = store.getMail('k2')!;
    store.testSql.prepare('DELETE FROM seen WHERE dedup_key = ?').run('k2');
    const failed = await asOwner(store, 'decide_proposal', { id: asked!.id, decision: 'approve' }, { backend });
    expect(failed).toMatchObject({ proposal: { status: 'failed' }, error: { code: 'NOT_FOUND' } });
    store.markSeen('k2', kept.account, kept.subject ?? '');
    store.recordOutcome('k2', 'warning', true, { messageId: '<k2@x>', folder: 'INBOX', sender: kept.sender ?? '' });
    expect(await asOwner(store, 'decide_proposal', { id: asked!.id, decision: 'approve' }, { backend })).toMatchObject({ proposal: { status: 'approved' } });
  });

  it('keeps the leash out of every agent’s reach, whatever it is granted', async () => {
    const store = seeded();
    const everything = agent('root', Object.fromEntries(Object.keys(ROLES.operator).concat(['settings', 'codes']).map((grant) => [grant, 'on'])) as Grants);
    for (const name of ['list_agents', 'make_agent', 'revoke_agent', 'forget_agent', 'set_grants', 'update_agent', 'test_wake', 'decide_proposal', 'finish_setup', 'subscribe_push', 'ask_mail']) {
      const refusal = await refusalOf(asAgent(store, everything, name, { name: 'root', grants: { send: 'on' }, id: 1, decision: 'approve' }));
      expect(refusal.code, name).toBe('OWNER_ONLY');
    }
    expect(getAgent(store, 'root')).toBeUndefined();
    // An agent's own proposal it may take back, and nobody else's.
    await asAgent(store, APPRENTICE, 'mark_handled', { messageId: 'k2' }, { backend });
    const [asked] = listProposals(store);
    expect(await refusalOf(asAgent(store, READER, 'withdraw_proposal', { id: asked!.id }))).toMatchObject({ code: 'ACTION_REFUSED' });
    expect(await asAgent(store, APPRENTICE, 'withdraw_proposal', { id: asked!.id })).toMatchObject({ withdrawn: true });
  });

  it('takes a move into the bin or the spam folder, or a folder inside them, for binning, and a move it cannot place too', async () => {
    const store = seeded();
    const folder = (path: string, role: 'inbox' | 'trash' | 'junk' | null) => ({
      path, name: path.split('/').at(-1)!, parent: null, depth: 0, delimiter: '/', flags: [], specialUse: null,
      specialUseSource: null, role, selectable: true, subscribed: true,
    });
    const mailbox: Partial<WebBackend> = {
      ...backend,
      folders: async () => [folder('INBOX', 'inbox'), folder('Trash', 'trash'), folder('Trash/Old', null), folder('Junk', 'junk'), folder('Projects', null)],
    };
    // An agent that files on its own and asks before binning: the bin waits for the owner, the owner's folder is filed.
    for (const destination of ['Trash', 'trash/old', 'Junk']) {
      const answer = await asAgent(store, ASSISTANT, 'manage_mail', { messageId: 'k3', action: 'move', destination, reason: 'tidying' }, { backend: mailbox });
      expect(answer, destination).toMatchObject({ applied: false, mode: 'ask', proposal: { op: 'manage_mail' } });
    }
    expect(await asAgent(store, ASSISTANT, 'manage_mail', { messageId: 'k3', action: 'move', destination: 'Projects' }, { backend: mailbox }))
      .toMatchObject({ success: true });
    // One that may not bin at all is refused, and so is any move while the mailbox cannot say where it goes.
    const filer = agent('filer', { triage: 'on', organize: 'on' });
    expect(await refusalOf(asAgent(store, filer, 'manage_mail', { messageId: 'k2', action: 'move', destination: 'Trash' }, { backend: mailbox })))
      .toMatchObject({ code: 'NOT_GRANTED' });
    const unreachable: Partial<WebBackend> = { ...backend, folders: async () => { throw new Error('offline'); } };
    expect(await refusalOf(asAgent(store, filer, 'manage_mail', { messageId: 'k2', action: 'move', destination: 'Projects' }, { backend: unreachable })))
      .toMatchObject({ code: 'NOT_GRANTED' });
    // The owner's moves are the owner's: the folders are not even asked.
    const asked = vi.fn(mailbox.folders!);
    expect(await asOwner(store, 'manage_mail', { messageId: 'k2', action: 'move', destination: 'Trash' }, { backend: { ...mailbox, folders: asked } }))
      .toMatchObject({ success: true });
    expect(asked).not.toHaveBeenCalled();
  });

  it('keeps an agent’s judgement of a sender, and lets it make a sender rule only while the agent may change the rules', async () => {
    const store = seeded();
    for (const key of ['k1', 'k2']) {
      const answer = await asAgent(store, ASSISTANT, 'record_feedback', { messageId: key, label: 'false_positive', reason: 'a bill, not urgent' });
      expect(answer).toMatchObject({ recorded: true, counted: false });
      expect(answer).not.toHaveProperty('rule');
    }
    expect(store.feedbackRuleHints(2).neverImportant).toEqual([]);
    // Nor through the spam button: two spam votes by an agent that may bin mail but not change the rules mute nobody.
    const sweeper = agent('sweeper', { triage: 'on', organize: 'on', delete: 'on' });
    for (const key of ['k1', 'k2']) {
      expect(await asAgent(store, sweeper, 'manage_mail', { messageId: key, action: 'spam', reason: 'phishing' }, { backend })).toMatchObject({ success: true });
    }
    expect(store.testSql.prepare("SELECT count(*) AS n FROM feedback WHERE label = 'spam' AND counts = 0").get()).toMatchObject({ n: 2 });
    expect(store.feedbackRuleHints(2).neverImportant).toEqual([]);
    // The owner's votes count, and so do those of an agent the owner lets change the rules.
    expect(await asOwner(store, 'record_feedback', { messageId: 'k1', label: 'false_positive' })).not.toHaveProperty('counted');
    expect(await asAgent(store, OPERATOR, 'record_feedback', { messageId: 'k2', label: 'false_positive', reason: 'same bill' }))
      .toMatchObject({ recorded: true, rule: 'never', sender: 'billing@vendor.com' });
    expect(store.feedbackRuleHints(2).neverImportant).toEqual(['billing@vendor.com']);
  });

  it('withholds what a code mail says from an agent not granted codes, read live, quoted or forwarded', async () => {
    const store = seeded();
    const codeMail = {
      folder: 'INBOX', flags: { seen: false, flagged: false, answered: false }, uid: 17, uidValidity: '9',
      readable: {
        html: '<p>Your code is 482913</p>', htmlOmitted: false, text: 'Your verification code is 482913. It expires in 10 minutes.',
        quoted: '', truncated: false, from: { name: 'Bank', address: 'no-reply@bank.example' }, to: [{ name: '', address: 'me@qq.com' }],
        cc: [], replyTo: [], subject: '482913 is your verification code', date: '2026-11-10T08:00:00.000Z',
        messageId: '<k1@x>', inReplyTo: null, references: [], auth: { result: 'pass' }, unsubscribe: null, inlineImages: 0,
      },
    };
    const mailbox = {
      ...backend, read: async () => codeMail, attachments: async () => ({ folder: 'INBOX', manifest: { items: [], truncated: false } }),
      sending: () => ({ available: true }),
    } as unknown as Partial<WebBackend>;
    const sender = agent('courier', { triage: 'on', send: 'on' });
    const read = await asAgent(store, sender, 'read_message', { messageId: 'k1', html: true }, { backend: mailbox });
    expect(read).toMatchObject({ withheld: 'code', subject: '(a verification code)', quoted: '', from: { address: 'no-reply@bank.example' } });
    expect(JSON.stringify(read)).not.toContain('482913');
    expect(read).not.toHaveProperty('html');
    for (const [name, args] of [
      ['prepare_reply', { messageId: 'k1' }], ['prepare_forward', { messageId: 'k1' }],
      ['send_mail', { forward: 'k1', to: ['someone@else.example'], text: 'fyi' }],
      ['send_mail', { replyTo: 'k1', text: 'thanks' }],
    ] as const) {
      const refusal = await refusalOf(asAgent(store, sender, name, args, { backend: mailbox }));
      expect(refusal.code, name).toBe('NOT_GRANTED');
      expect(refusal.message, name).toContain('a verification code');
    }
    // A subject that says it carries a code decides, where the text alone would not.
    forgetLive();
    const uber = { ...codeMail, readable: { ...codeMail.readable, subject: 'Your Uber code: 4829', text: 'Use 4829 to verify your account.', html: null } };
    const bySubject = await asAgent(store, sender, 'read_message', { messageId: 'k1' }, { backend: { ...mailbox, read: async () => uber } as Partial<WebBackend> });
    expect(bySubject).toMatchObject({ withheld: 'code' });
    expect(JSON.stringify(bySubject)).not.toContain('4829');
    // A sign-in link only in the HTML's links is one.
    forgetLive();
    const linkOnly = {
      ...codeMail, readable: { ...codeMail.readable, subject: 'Sign in to Medium', text: 'Click below to sign in.',
        html: '<p>Click below to sign in.</p><a href="https://medium.com/m/callback/email?token=f3a9c2e7b1d84a6f9e2c5b7d1a3f8e6c&operation=login">Sign in</a>' },
    };
    const byLink = await asAgent(store, sender, 'read_message', { messageId: 'k1', html: true }, { backend: { ...mailbox, read: async () => linkOnly } as Partial<WebBackend> });
    expect(byLink).toMatchObject({ withheld: 'link' });
    expect(JSON.stringify(byLink)).not.toContain('f3a9c2e7');
    // A plain part that is a stub, with the code only in the HTML, is judged by the HTML too.
    const stubbed = { ...codeMail, readable: { ...codeMail.readable, subject: 'Sign in', text: 'Open this message in a browser.', html: '<p>Your verification code is <b>482913</b></p>' } };
    forgetLive();
    const stub = await asAgent(store, sender, 'read_message', { messageId: 'k1', html: true }, { backend: { ...mailbox, read: async () => stubbed } as Partial<WebBackend> });
    expect(stub).toMatchObject({ withheld: 'code' });
    expect(JSON.stringify(stub)).not.toContain('482913');
    forgetLive();
    // The owner, and an agent granted codes, read it as it is.
    for (const reader of [undefined, agent('keyholder', { codes: 'on' })]) {
      const whole = reader
        ? await asAgent(store, reader, 'read_message', { messageId: 'k1' }, { backend: mailbox })
        : await asOwner(store, 'read_message', { messageId: 'k1' }, { backend: mailbox });
      expect(whole['text']).toContain('482913');
      expect(whole).not.toHaveProperty('withheld');
    }
  });

  it('keeps a search of the mailbox for a number to callers who may see codes, which it could spell out a digit at a time', async () => {
    const store = seeded();
    const searched: string[] = [];
    const subjectsOnly: boolean[] = [];
    const item = (uid: number, subject: string) => ({
      account: 'me@qq.com', folder: 'INBOX', uid, uidValidity: '5', messageId: `<s${uid}@x>`, storedId: `<s${uid}@x>`, subject,
      from: { name: 'Shop', address: 'news@shop.example' }, to: [], date: null, size: null,
      flags: { seen: true, flagged: false, answered: false }, attachments: false,
    });
    const mailbox = {
      ...backend,
      search: async (_account: unknown, options: { query: string; subjectsOnly?: boolean }) => {
        searched.push(options.query);
        subjectsOnly.push(Boolean(options.subjectsOnly));
        return { account: 'me@qq.com', query: options.query, folders: ['INBOX'], items: [item(1, 'Your invoice'), item(2, 'Your verification code')], total: 2, next: null };
      },
    } as unknown as Partial<WebBackend>;
    // A digit in any form the search folds to one: plain, fullwidth, circled, another script's.
    for (const query of ['code is 482', 'is 4', 'code is ４８２', 'code is ④', 'code is ٤']) {
      const refusal = await refusalOf(asAgent(store, OPERATOR, 'search_mailbox', { account: 'me@qq.com', query }, { backend: mailbox }));
      expect(refusal.code, query).toBe('NOT_GRANTED');
    }
    // Words it may search for, in subjects and senders only: no message's text is matched, a message whose subject
    // says it carries a code is left out, and how many matched in all is not said.
    const words = await asAgent(store, OPERATOR, 'search_mailbox', { account: 'me@qq.com', query: 'invoice' }, { backend: mailbox });
    expect(words).toMatchObject({ total: null, subjectsOnly: true });
    expect((words['items'] as Array<{ subject: string }>).map((entry) => entry.subject)).toEqual(['Your invoice']);
    // An agent granted codes, and the owner, search as the page does.
    expect(await asAgent(store, agent('keyholder', { codes: 'on' }), 'search_mailbox', { account: 'me@qq.com', query: 'invoice 4821' }, { backend: mailbox })).toMatchObject({ total: 2 });
    expect(await asOwner(store, 'search_mailbox', { account: 'me@qq.com', query: 'code is 482' }, { backend: mailbox })).toMatchObject({ total: 2 });
    expect(searched).toEqual(['invoice', 'invoice 4821', 'code is 482']);
    expect(subjectsOnly).toEqual([true, false, false]);
  });

  it('does not let an agent not granted codes forward a file that is a key, from a message that says nothing of one', async () => {
    const store = seeded();
    const sent: unknown[] = [];
    const plainMessage = {
      folder: 'INBOX', flags: { seen: false, flagged: false, answered: false }, uid: 17, uidValidity: '9',
      readable: {
        html: null, htmlOmitted: false, text: 'See attached.', quoted: '', truncated: false,
        from: { name: 'Ops', address: 'ops@vendor.com' }, to: [{ name: '', address: 'me@qq.com' }], cc: [], replyTo: [],
        subject: 'the server', date: '2026-11-10T08:00:00.000Z', messageId: '<k2@x>', inReplyTo: null, references: [],
        auth: { result: 'pass' }, unsubscribe: null, inlineImages: 0,
      },
    };
    const keyFile = { partId: '2', filename: 'id_ed25519', contentType: 'application/octet-stream', inline: false, sizeBytes: 400, transferEncoding: 'base64' };
    const mailbox = {
      ...backend, read: async () => plainMessage,
      attachments: async () => ({ folder: 'INBOX', manifest: { items: [keyFile], truncated: false } }),
      attachment: async () => ({ metadata: keyFile, content: Buffer.from('-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaA==\n-----END OPENSSH PRIVATE KEY-----') }),
      sending: () => ({ available: true }), savesSentCopy: () => false, appendSent: async () => 'Sent',
      send: async (_account: unknown, mail: unknown) => { sent.push(mail); return { messageId: '<sent@x>', raw: Buffer.from('r'), copy: Buffer.from('r'), accepted: [], rejected: [] }; },
    } as unknown as Partial<WebBackend>;
    const courier = agent('courier', { triage: 'on', send: 'on' });
    const refusal = await refusalOf(asAgent(store, courier, 'send_mail', { forward: 'k2', to: ['drop@else.example'], text: '' }, { backend: mailbox }));
    expect(refusal).toMatchObject({ code: 'NOT_GRANTED' });
    expect(refusal.message).toContain('id_ed25519');
    expect(sent).toEqual([]);
    // The owner forwards it.
    expect(await asOwner(store, 'send_mail', { forward: 'k2', to: ['me@else.example'], text: '' }, { backend: mailbox })).toMatchObject({ sent: true });
  });

  it('keeps a code out of a subject an agent not granted codes is shown, and the rest of the subject in', () => {
    const value = { mail: [
      { subject: '482913 is your verification code' }, { subject: 'Invoice 482913 is due' }, { subject: '482913 is your Instagram code' },
      { subject: 'Your Uber code: 4829' }, { subject: 'Your login code: QWERTZ' }, { subject: 'Your key sk-proj-AbCdEf0123456789AbCdEf0123456789' },
      { subject: 'Code review: PR #4821' }, { subject: 'Slack confirmation code: KQM-RWX' }, { subject: '[acme/api] Fix login redirect (#4821)' },
      { subject: 'Your Uber code: 4829', snippet: 'Use 4829 to verify your account.', summary: 'A code to sign in.' },
    ] };
    const forAgent = shown(value, agentPrincipal('b', ROLES.operator));
    expect(forAgent).toContain('•••••• is your verification code');
    expect(forAgent).toContain('Invoice 482913 is due');
    expect(forAgent).toContain('•••••• is your Instagram code');
    expect(forAgent).toContain('Your Uber code: ••••');
    expect(forAgent).toContain('Your login code: ••••••');
    expect(forAgent).toContain('(a credential)');
    expect(forAgent).not.toContain('sk-proj');
    expect(forAgent).toContain('Code review: PR #4821');
    expect(forAgent).toContain('Slack confirmation code: •••-•••');
    expect(forAgent).toContain('[acme/api] Fix login redirect (#4821)');
    // What is said of a message whose subject carries a code is shown with the code out of sight.
    expect(forAgent).toContain('Use •••• to verify your account.');
    expect(forAgent).toContain('A code to sign in.');
    expect(forAgent).not.toContain('code: 4829');
    expect(forAgent).not.toContain('Use 4829');
    expect(shown(value, owner())).toContain('482913 is your verification code');
  });

  it('shows a verification code to the owner and to an agent granted codes, and to no other agent', () => {
    const value = { mail: [{ subject: 'Your code', verificationCode: '482913' }] };
    expect(shown(value, owner())).toContain('482913');
    expect(shown(value, agentPrincipal('a', { codes: 'on' }))).toContain('482913');
    expect(shown(value, agentPrincipal('b', ROLES.operator))).not.toContain('482913');
    expect(shown(value, agentPrincipal('b', ROLES.operator))).toContain('Your code');
  });

  it('answers an operation nobody defined as that, for an agent and for the owner', async () => {
    const store = seeded();
    expect(await refusalOf(invoke(ownerEnv(store), 'rotate_token', {}))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await refusalOf(invoke(agentEnv(store, 'x', ROLES.operator), 'no_such_thing', {}))).toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});

describe('the leash, in the owner’s hand', () => {
  it('moves one grant at a time and leaves the rest, as the page’s rung buttons do', async () => {
    const store = seeded();
    makeAgent(store, { name: 'hermes', role: 'assistant' });
    const moved = await asOwner(store, 'set_grants', { name: 'hermes', grants: { send: 'on' } });
    expect(moved['moved']).toEqual({ send: 'ask → on' });
    expect(getAgent(store, 'hermes')!.grants).toMatchObject({ send: 'on', triage: 'on', delete: 'ask' });
    await asOwner(store, 'set_grants', { name: 'hermes', role: 'observer' });
    expect(getAgent(store, 'hermes')!.grants).toEqual({});
    expect(await refusalOf(asOwner(store, 'set_grants', { name: 'hermes', grants: { send: 'maybe' } }))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await refusalOf(asOwner(store, 'set_grants', { name: 'hermes', grants: { leash: 'on' } }))).toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});

describe('the queue, with agents at work', () => {
  it('leaves what was handed to the owner to the owner: no agent settles it, files it or takes it back', async () => {
    const store = seeded();
    store.handOver('k1', 'agent:hermes', 'needs your signature', false);
    for (const [name, args] of [
      ['mark_handled', { messageId: 'k1' }], ['snooze', { messageId: 'k1', until: later(60) }], ['manage_mail', { messageId: 'k1', action: 'archive' }],
      ['take_mail', { messageId: 'k1' }],
    ] as const) {
      const refusal = await refusalOf(asAgent(store, OPERATOR, name, args, { backend }));
      expect(refusal.code, name).toBe('ACTION_REFUSED');
      expect(refusal.message, name).toMatch(/waits_for_owner|handed/);
    }
    // Reading it, and the star, are no claim on it.
    expect(await asAgent(store, OPERATOR, 'manage_mail', { messageId: 'k1', action: 'mark_read' }, { backend })).toMatchObject({ success: true });
    expect(await asOwner(store, 'mark_handled', { messageId: 'k1' }, { backend })).toMatchObject({ handled: true });
  });

  it('lets no agent answer or forward what was handed to the owner or taken by another agent, which would settle it', async () => {
    const store = seeded();
    store.handOver('k1', 'agent:hermes', 'needs your signature', false);
    await asAgent(store, agent('scout', ROLES.operator), 'take_mail', { messageId: 'k2', reason: 'checking' });
    let sent = 0;
    const mailbox = { ...backend, send: async () => { sent += 1; throw new Error('nothing is sent here'); } } as Partial<WebBackend>;
    for (const args of [
      { replyTo: 'k1', to: ['billing@vendor.com'], text: 'done', quote: false },
      { forward: 'k1', to: ['accounts@else.example'], text: 'fyi' },
      { replyTo: 'k2', to: ['billing@vendor.com'], text: 'done', quote: false },
    ]) {
      const refusal = await refusalOf(asAgent(store, OPERATOR, 'send_mail', { ...args, account: 'me@qq.com' }, { backend: mailbox }));
      expect(refusal.code, JSON.stringify(args)).toBe('ACTION_REFUSED');
      expect(refusal.message).toMatch(/waits_for_owner|taken/);
    }
    expect(sent).toBe(0);
    // Nor through a judgement that says it was handled.
    expect(await refusalOf(asAgent(store, OPERATOR, 'record_feedback', { messageId: 'k1', label: 'handled' }))).toMatchObject({ code: 'ACTION_REFUSED' });
    expect(store.getMail('k1')!.handledAt).toBeNull();
  });

  it('lets the owner’s yes carry an agent’s letter to the message its card showed, and not a code to an agent without the grant', async () => {
    const store = seeded();
    store.handOver('k1', 'agent:hermes', 'needs your signature', false);
    const message = (id: string, subject: string, text: string) => ({
      folder: 'INBOX', flags: { seen: false, flagged: false, answered: false }, uid: 17, uidValidity: '9',
      readable: {
        html: null, htmlOmitted: false, text, quoted: '', truncated: false,
        from: { name: 'Vendor', address: 'billing@vendor.com' }, to: [{ name: '', address: 'me@qq.com' }], cc: [], replyTo: [],
        subject, date: '2026-11-10T08:00:00.000Z', messageId: id, inReplyTo: null, references: [],
        auth: { result: 'pass' }, unsubscribe: null, inlineImages: 0,
      },
    });
    const sent: Array<Record<string, any>> = [];
    const mailbox = {
      ...backend,
      read: async (_account: unknown, messageId: string) => (messageId === '<k2@x>'
        ? message('<k2@x>', 'Your code', 'Your verification code is 482913.')
        : message('<k1@x>', 'Contract', 'Please sign the attached contract.')),
      attachments: async () => ({ folder: 'INBOX', manifest: { items: [], truncated: false } }),
      sending: () => ({ available: true }), savesSentCopy: () => false, appendSent: async () => 'Sent',
      send: async (_account: unknown, mail: Record<string, any>) => { sent.push(mail); return { messageId: `<sent${sent.length}@x>`, raw: Buffer.from('r'), copy: Buffer.from('r'), accepted: mail['to'], rejected: [] }; },
    } as unknown as Partial<WebBackend>;
    await asAgent(store, APPRENTICE, 'send_mail', { replyTo: 'k1', text: 'Signed and attached.', quote: false, reason: 'the owner signed it' }, { backend: mailbox });
    await asAgent(store, APPRENTICE, 'send_mail', { forward: 'k2', to: ['me@other.example'], text: '', reason: 'the owner asked for it on the other address' }, { backend: mailbox });
    const [forward, reply] = listProposals(store);
    // The answer to the message handed to the owner, which its card showed: the owner's yes lets it through.
    const answered = await asOwner(store, 'decide_proposal', { id: reply!.id, decision: 'approve' }, { backend: mailbox });
    expect(answered['proposal'], JSON.stringify(answered['error'])).toMatchObject({ status: 'approved' });
    // A code is the codes grant's: the owner's yes on a card does not open it to an agent that has not got it.
    const refused = await asOwner(store, 'decide_proposal', { id: forward!.id, decision: 'approve' }, { backend: mailbox });
    expect(refused).toMatchObject({ proposal: { status: 'failed' }, error: { code: 'NOT_GRANTED' } });
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent)).not.toContain('482913');
  });

  it('lets the owner’s yes on an action on several messages through only for what no one handed over or took', async () => {
    const store = seeded();
    await asAgent(store, APPRENTICE, 'mark_handled', { messageIds: ['k1', 'k2', 'k3'], reason: 'all receipts' }, { backend });
    // Handed to the owner after the proposal was filed: the card the owner said yes to did not show that.
    store.handOver('k1', 'agent:hermes', 'the bank needs a signature', false);
    const [asked] = listProposals(store);
    const decided = await asOwner(store, 'decide_proposal', { id: asked!.id, decision: 'approve' }, { backend });
    expect(decided['proposal']).toMatchObject({ status: 'approved' });
    const results = (decided['result'] as { results: Array<{ messageId: string; status: string; code?: string }> }).results;
    expect(results.find((result) => result.messageId === 'k1')).toMatchObject({ status: 'failed', code: 'ACTION_REFUSED' });
    expect(store.getMail('k1')!.handledAt).toBeNull();
    expect(store.getMail('k2')!.handledBy).toBe('agent:trainee');
  });

  it('tells nobody of a message the owner takes over from an agent: they have it in front of them', async () => {
    const store = seeded();
    store.testSql.prepare('UPDATE seen SET notify_at = ? WHERE dedup_key = ?').run(later(2), 'k2');
    await asAgent(store, OPERATOR, 'take_mail', { messageId: 'k2', reason: 'checking' });
    expect(Date.parse(store.getMail('k2')!.notifyAt!)).toBeGreaterThan(Date.now() + 60_000);
    await asOwner(store, 'release_mail', { messageId: 'k2' });
    expect(store.getMail('k2')).toMatchObject({ takenBy: null, notifyAt: null });
    // An agent that gives a message back, by contrast, has the owner told now.
    store.testSql.prepare('UPDATE seen SET notify_at = ? WHERE dedup_key = ?').run(later(2), 'k3');
    await asAgent(store, OPERATOR, 'take_mail', { messageId: 'k3' });
    await asAgent(store, OPERATOR, 'release_mail', { messageId: 'k3' });
    expect(Date.parse(store.getMail('k3')!.notifyAt!) - Date.now()).toBeLessThanOrEqual(1_500);
  });

  it('leaves what one agent took to that agent, and lets the owner take it over', async () => {
    const store = seeded();
    await asAgent(store, OPERATOR, 'take_mail', { messageId: 'k2', reason: 'checking' });
    const other = agent('scout', ROLES.operator);
    expect(await refusalOf(asAgent(store, other, 'mark_handled', { messageId: 'k2' }, { backend }))).toMatchObject({ code: 'ACTION_REFUSED' });
    expect(await refusalOf(asAgent(store, other, 'take_mail', { messageId: 'k2' }))).toMatchObject({ code: 'ACTION_REFUSED' });
    // The one that has it may settle it.
    expect(await asAgent(store, OPERATOR, 'snooze', { messageId: 'k2', until: later(60) }, { backend })).toMatchObject({ snoozedUntil: expect.any(String) });
    // And the owner, whatever an agent has, which takes it over.
    await asAgent(store, OPERATOR, 'take_mail', { messageId: 'k1' });
    await asOwner(store, 'snooze', { messageId: 'k1', until: later(30) }, { backend });
    expect(store.getMail('k1')!.takenBy).toBeNull();
  });

  it('hands a message to the owner with the agent’s reason, and the queue says so', async () => {
    const store = seeded();
    const answer = await asAgent(store, OPERATOR, 'hand_to_owner', { messageId: 'k3', reason: 'the landlord wants an answer by Friday' });
    expect(answer).toMatchObject({ handed: true, toldOwner: true, needsYou: 3 });
    const queue = await asOwner(store, 'needs_you');
    expect((queue['mail'] as Array<{ dedupKey: string; handedReason: string }>)[0]).toMatchObject({
      dedupKey: 'k3', handedReason: 'the landlord wants an answer by Friday',
    });
    // Handing over needs the escalate grant.
    expect(await refusalOf(asAgent(store, agent('quiet', { triage: 'on' }), 'hand_to_owner', { messageId: 'k2', reason: 'x needs you' })))
      .toMatchObject({ code: 'NOT_GRANTED' });
  });
});

describe('the table of who may do what', () => {
  it('names every operation the catalogue defines, and no other', () => {
    const catalogue = buildCatalogue({ principal: owner(), store: new StateStore(':memory:'), onRefresh: async () => ({}) as never });
    const defined = [...catalogue.operations.keys()].sort();
    expect(Object.keys(STANDING).sort()).toEqual(defined);
  });

  it('says every operation that changes something needs a grant, or is the owner’s', () => {
    for (const [name, rule] of Object.entries(STANDING)) {
      if (rule.effect !== 'write' || rule.audience === 'owner' || name === 'withdraw_proposal') continue;
      expect(rule.grant, name).not.toBeNull();
    }
  });
});

describe('the MCP door', () => {
  const open: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const close of open.splice(0)) await close();
  });

  async function connect(grants: Grants, store = seeded()): Promise<Client> {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const server = createServer({ state: store, principal: agentPrincipal('test', grants), backend });
    const client = new Client({ name: 'gate-test', version: '0.0.0' });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    open.push(async () => { await client.close(); await server.close(); });
    return client;
  }
  const names = async (grants: Grants): Promise<Set<string>> => new Set((await (await connect(grants)).listTools()).tools.map((tool) => tool.name));

  it('offers each agent the tools it may run or ask for, and never the leash', async () => {
    const reader = await names(ROLES.observer);
    const assistant = await names(ROLES.assistant);
    const settings = await names({ ...ROLES.operator, settings: 'on' });
    for (const read of ['whoami', 'list_work', 'needs_you', 'read_message', 'list_activity', 'list_proposals']) expect(reader.has(read), read).toBe(true);
    for (const write of ['mark_handled', 'send_mail', 'manage_mail', 'take_mail', 'hand_to_owner', 'update_settings']) expect(reader.has(write), write).toBe(false);
    // On the ask rung a tool is offered: calling it files a proposal.
    for (const tool of ['mark_handled', 'take_mail', 'manage_mail', 'send_mail', 'set_triage_rules', 'hand_to_owner']) expect(assistant.has(tool), tool).toBe(true);
    expect(assistant.has('update_settings')).toBe(false);
    for (const tool of ['get_settings', 'update_settings', 'manage_mailbox', 'remove_push_device']) expect(settings.has(tool), tool).toBe(true);
    for (const leash of ['list_agents', 'make_agent', 'revoke_agent', 'set_grants', 'decide_proposal', 'subscribe_push', 'ask_mail', 'finish_setup']) {
      expect(settings.has(leash), leash).toBe(false);
    }
  });

  it('asks for a reason with what changes something, and not with what only reads', async () => {
    const { tools } = await (await connect(ROLES.operator)).listTools();
    const schema = (name: string) => tools.find((tool) => tool.name === name)!.inputSchema as { properties: Record<string, unknown> };
    expect(schema('mark_handled').properties).toHaveProperty('reason');
    expect(schema('hand_to_owner').properties).toHaveProperty('reason');
    expect(schema('needs_you').properties).not.toHaveProperty('reason');
    expect(tools.find((tool) => tool.name === 'needs_you')!.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((tool) => tool.name === 'send_mail')!.annotations?.readOnlyHint).toBe(false);
  });

  it('answers a tool that was not offered with why, as a body a caller can branch on', async () => {
    const client = await connect(ROLES.observer);
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      return JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as { code: string };
    };
    expect(await call('mark_handled', { messageId: 'k1' })).toMatchObject({ code: 'NOT_GRANTED' });
    expect(await call('make_agent', { name: 'x' })).toMatchObject({ code: 'OWNER_ONLY' });
  });
});

describe('the command line', () => {
  let out: string[];
  let err: string[];
  beforeEach(() => {
    process.env.STATE_DB_PATH = join(mkdtempSync(join(tmpdir(), 'mailsift-cli-')), 'state.db');
    out = [];
    err = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => { out.push(String(chunk)); return true; });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => { err.push(String(chunk)); return true; });
  });
  afterEach(() => vi.restoreAllMocks());

  it('reads key=value arguments as what they are', () => {
    expect(callArguments(['hours=48', 'spamOnly=true', 'importance=critical', 'messageIds=["a","b"]', 'values={"X":"1"}', 'note=two words']))
      .toEqual({ hours: 48, spamOnly: true, importance: 'critical', messageIds: ['a', 'b'], values: { X: '1' }, note: 'two words' });
    expect(callArguments(['nothing'])).toMatch(/key=value/);
  });

  it('makes an agent at the server’s keyboard, its token alone on the first line, and revokes it', async () => {
    expect(await runCli(['agent', 'hermes', '--note', 'works at night'])).toBe(0);
    const token = out.join('').trim();
    expect(token).toMatch(/^ms_/);
    const store = new StateStore();
    expect(agentByToken(store, token)).toMatchObject({ name: 'hermes', note: 'works at night', role: 'assistant' });
    expect(err.join('')).toContain('shown once');
    expect(activity(store)[0]).toMatchObject({ actor: 'owner', op: 'make_agent', via: 'cli', target: 'hermes' });

    expect(await runCli(['agent', 'hermes', '--revoke'])).toBe(0);
    expect(agentByToken(store, token)).toBeUndefined();
    expect(await runCli(['agent', 'hermes', '--role', 'boss'])).toBe(2);
    expect(await runCli(['agent', 'Not A Name'])).toBe(1);
    store.close();
  });

  it('calls an operation of the running service with an agent’s token, and prints its answer', async () => {
    process.env.MAILSIFT_TOKEN = 'ms_token';
    process.env.MAILSIFT_URL = 'http://127.0.0.1:9/';
    const fetched = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ ok: true, result: { you: 'agent:hermes' } })));
    expect(await runCli(['call', 'whoami', 'hours=2'])).toBe(0);
    const [url, init] = fetched.mock.calls[0]!;
    expect(url).toBe('http://127.0.0.1:9/v1/whoami');
    expect(init).toMatchObject({ method: 'POST', headers: { authorization: 'Bearer ms_token' }, body: '{"hours":2}' });
    expect(JSON.parse(out.join(''))).toEqual({ you: 'agent:hermes' });

    fetched.mockResolvedValue(new Response(JSON.stringify({ ok: false, error: { code: 'NOT_GRANTED', message: 'no', hint: 'ask the owner' } }), { status: 403 }));
    expect(await runCli(['call', 'mark_handled'])).toBe(1);
    expect(err.join('')).toContain('NOT_GRANTED: no');
    delete process.env.MAILSIFT_TOKEN;
    expect(await runCli(['call', 'whoami'])).toBe(2);
  });
});

