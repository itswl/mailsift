/**
 * What the page asks for that nothing else did: where things stand, in one
 * answer, and the few things that belong to the browser the owner is using
 * (its notifications, the page's own assistant).
 *
 * `overview` is for any caller: an agent that wants to know where the mailbox
 * stands reads the same sentence the owner's page opens on. The rest are the
 * owner's, because they act on the owner's own device or spend the owner's
 * model budget on a question only a person at the page asks.
 */
import {  z  } from 'zod';
import {  intEnv  } from '../env.js';
import {  McpToolError  } from '../mcp-errors.js';
import {  may  } from '../agents/principal.js';
import {  listProposals, pendingCount  } from '../agents/proposals.js';
import {  anyAgent, listAgents  } from '../agents/registry.js';
import {  holdSeconds, listeningAgents  } from '../agents/work.js';
import {  nextDigestAt  } from '../services/digest.js';
import {  mailboxStatuses  } from '../services/health.js';
import {  restartState, serverMode  } from '../services/runtime-control.js';
import {  readSettings  } from '../services/settings-store.js';
import {  HEARTBEAT_KEY  } from '../services/watcher.js';
import {  htmlToText, recognise, structureOf  } from '../imap/message.js';
import {  attachmentLimitBytes, MAX_ATTACHMENTS  } from '../smtp.js';
import {  APP_VERSION  } from '../version.js';
import {  configuredAccounts, SIGNATURE_MAX_CHARS, signatureOf, webPushEnabled  } from '../web-actions.js';
import type {  Builder  } from './catalogue.js';
import {  viewOfProposal  } from './work.js';

/** A code is worth showing first only while it can still be typed in. */
const CODE_FRESH_MS = 15 * 60_000;

/**
 * Whether first-run setup is finished: the owner pressed Start (it is in the
 * stored settings), or the server already runs past it. A bare instance (a
 * test, the preview) has no settings store and is always set up.
 */
function setupFinished(): boolean {
  if (serverMode() !== 'setup') return true;
  try {
    return Boolean(readSettings().setupCompletedAt);
  } catch {
    return true;
  }
}

export function definePage(b: Builder): void {
  const { store, principal, define, callAction } = b;
  const isOwner = principal.kind === 'owner';

  define(
    'overview',
    {
      description:
        'Where the mailbox stands, in one answer: how many messages need the owner and the first of them, what agents ' +
        'have and what they are asking for, the mailboxes and whether each can be read and sent from, when mail was ' +
        'last checked, and what was judged in the window (hours). It is what the web view opens on. The owner is also ' +
        'given the newest verification codes and who the agents are.',
      inputSchema: {
        hours: z.number().int().positive().max(24 * 90).default(24),
        queue: z.number().int().min(0).max(100).default(30),
      },
    },
    async (args) => {
      const accounts = configuredAccounts();
      const counts = store.agentCounts();
      const next = nextDigestAt(store);
      const seesCodes = isOwner || may(principal, 'codes');
      const fresh = seesCodes
        ? store.queryMail({ sinceHours: 1, codesOnly: true, limit: 5 })
          .filter((row) => Date.now() - Date.parse(row.createdAt) <= CODE_FRESH_MS)
        : [];
      const agents = isOwner ? listAgents(store) : [];
      const listening = new Set(listeningAgents(store).map((agent) => agent.name));
      return {
        now: new Date().toISOString(),
        version: APP_VERSION,
        mode: serverMode(),
        setupFinished: setupFinished(),
        needsYou: store.attentionCount(),
        handed: counts.handed,
        held: counts.held,
        taken: counts.taken,
        proposals: pendingCount(store, isOwner ? undefined : principal.name),
        snoozed: store.snoozedCount(),
        doneRecently: store.recentlyHandledCount(),
        queue: args.queue ? store.attention(args.queue) : [],
        // What waits for the owner, each as the page's card shows it: everything it would do, files by name, secrets masked.
        waiting: args.queue
          ? listProposals(store, { limit: 20, ...(isOwner ? {} : { agent: principal.name }) }).map((proposal) => viewOfProposal(b, proposal))
          : [],
        codes: fresh,
        summary: store.summarize(args.hours),
        accounts: accounts.map((account) => {
          const sending = b.backend.sending(account);
          return {
            address: account.username, name: account.name, provider: account.provider,
            canSend: sending.available, ...(sending.reason ? { sendReason: sending.reason } : {}),
            ...(may(principal, 'send') ? { signature: signatureOf(store, account.username) } : {}),
          };
        }),
        mailboxes: mailboxStatuses(store, accounts),
        lastPollAt: store.getMeta(HEARTBEAT_KEY) ?? null,
        pollIntervalSeconds: intEnv('POLL_INTERVAL_SECONDS', 300, 1),
        outboxPending: store.notificationOutboxPending(),
        digest: { enabled: next !== null, nextAt: next?.toISOString() ?? null, pending: store.digestPending() },
        firstLook: { holdSeconds: holdSeconds(), held: listening.size > 0 },
        ...(isOwner
          ? {
            agents: agents.map((agent) => ({
              name: agent.name, active: agent.active, role: agent.role, lastSeenAt: agent.lastSeenAt, listening: listening.has(agent.name),
            })),
            anyAgent: anyAgent(store),
          }
          : {}),
        limits: { attachmentBytes: attachmentLimitBytes(), attachmentFiles: MAX_ATTACHMENTS, signatureChars: SIGNATURE_MAX_CHARS },
        can: {
          assistant: b.backend.assistant(), push: webPushEnabled(), refresh: Boolean(b.env.onRefresh),
          send: accounts.some((account) => b.backend.sending(account).available),
        },
        restart: restartState(),
      };
    },
  );

  // ---- This browser's notifications ----

  define(
    'push_state',
    {
      description:
        'Whether this browser is told about mail, and what it asked to hear. Without an endpoint, the key a browser ' +
        'subscribes against.',
      inputSchema: { endpoint: z.string().max(2100).optional() },
    },
    async (args) => {
      if (!webPushEnabled()) return { enabled: false };
      const key = await callAction('/api/push/key');
      if (!args.endpoint) return { enabled: true, publicKey: key['publicKey'] };
      return { enabled: true, publicKey: key['publicKey'], ...(await callAction('/api/push/state', { endpoint: args.endpoint })) };
    },
  );

  define(
    'subscribe_push',
    {
      description: 'Tell this browser about mail from now on: critical mail, or warnings too, and verification codes or not.',
      inputSchema: {
        endpoint: z.string().min(1).max(2100),
        keys: z.object({ p256dh: z.string().min(1).max(200), auth: z.string().min(1).max(100) }),
        level: z.enum(['critical', 'warning']).default('warning'),
        codes: z.boolean().default(true),
        label: z.string().max(80).optional(),
      },
    },
    async (args) => callAction('/api/push/subscribe', args),
  );

  define(
    'unsubscribe_push',
    {
      description: 'Stop telling this browser about mail.',
      inputSchema: { endpoint: z.string().min(1).max(2100) },
    },
    async (args) => callAction('/api/push/unsubscribe', args),
  );

  define(
    'test_push',
    {
      description: 'Send this browser one notification that says only that notifications work.',
      inputSchema: { endpoint: z.string().min(1).max(2100) },
    },
    async (args) => callAction('/api/push/test', args),
  );

  // ---- What the recogniser makes of a mail, for the owner's test box ----

  define(
    'test_recognition',
    {
      description:
        'Judge a message as triage would, by its subject and body, and say why: whether it carries a verification code, ' +
        'a sign-in link or a credential, the code or the link found, and the rules the recogniser went by, in order. ' +
        'The body may be text or the HTML source of a mail. For a mail the owner thought was misjudged.',
      inputSchema: { subject: z.string().max(500).default(''), body: z.string().max(200_000) },
    },
    async (args) => {
      const html = /<[a-z][^>]*>/i.test(args.body) ? args.body : undefined;
      const body = html ? `${htmlToText(html)}\n${html}` : args.body;
      const found = recognise(args.subject, body, { structure: html ? structureOf(html) : {} });
      return { kind: found.kind ?? null, code: found.code ?? null, link: found.link ?? null, evidence: found.evidence };
    },
  );

  // ---- The page's own assistant ----

  define(
    'ask_mail',
    {
      description:
        'Ask the configured model a question across the stored mail, and get an answer that cites the messages it ' +
        'came from. The page\'s own: an agent is itself the model that would answer, and reads the mail with the tools.',
      inputSchema: { question: z.string().min(1).max(600) },
    },
    async (args) => callAction('/api/ask', args),
  );

  define(
    'draft_reply',
    {
      description:
        'Have the configured model write a first draft: an answer to a message (messageId), or a new letter from a ' +
        'line saying what it should say (instruction). Nothing is sent. The page\'s own.',
      inputSchema: {
        messageId: z.string().min(1).max(5000).optional(),
        instruction: z.string().max(1000).default(''),
        subject: z.string().max(300).optional(),
        account: z.string().min(3).max(320).optional(),
      },
    },
    async (args) => {
      if (!args.messageId && !args.instruction.trim()) {
        throw new McpToolError('INVALID_ARGUMENT', 'say what the message should say, or which message to answer');
      }
      return callAction('/api/draft', {
        ...(args.messageId ? { key: b.refOf(args.messageId, args.account) } : {}),
        instruction: args.instruction, ...(args.subject ? { subject: args.subject } : {}),
      });
    },
  );
}
