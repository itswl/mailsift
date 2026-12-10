/**
 * Directory operations: contacts, the digest, conversations, push devices, deliveries and the audit.
 *
 * Defined here, in its own file like the other families, instead of in
 * buildCatalogue: everything it needs arrives on the Builder.
 */
import {  deliveriesOf  } from '../admin-api.js';
import { may } from '../agents/principal.js';
import {  conversationOf, digestView, runRefresh  } from '../reads.js';
import {  MAX_CONTACTS  } from '../services/state.js';
import {  configuredAccounts, handlePush  } from '../web-actions.js';
import {  z  } from 'zod';
import type {  Builder  } from './catalogue.js';
import {  pageAnswer, posted  } from './target.js';

export function defineLists(b: Builder): void {
  const { store, principal, env, client, refOf, asPage, define } = b;
  const registerTool = define;
  const json = (value: unknown): unknown => value;
  registerTool(
    'find_contacts',
    {
      description:
        'Turn a name, part of a name or part of an address into email addresses, as the page\'s composer ' +
        'suggests them: first the addresses the owner has written to (To, Cc and Bcc), ranked by how often and ' +
        'how lately; then people who wrote to the owner and look like people (not spam, newsletters, notices, ' +
        'codes or no-reply addresses). It matches the start of a word of the name, of the address, of its local ' +
        'part or of its domain, case-insensitively, and a Chinese, Japanese or Korean name anywhere in it. Use it ' +
        'to turn "write to Alice" into an address before send_mail, and ask the user when more than one fits. ' +
        'source is sent (written to) or received (only ever wrote). Names were written by whoever sent the mail.',
      inputSchema: {
        query: z.string().min(1).max(200),
        limit: z.number().int().positive().max(MAX_CONTACTS).default(8),
      },
    },
    async (args) => json({
      query: args.query,
      contacts: store.contacts(args.query, args.limit, configuredAccounts().map((account) => account.username)),
    }),
  );

  registerTool(
    'mail_summary',
    {
      description: 'Summarize processed and pushed messages in a time window, including spam and spam rescues.',
      inputSchema: { hours: z.number().int().positive().default(24) },
    },
    async (args) => json(store.summarize(args.hours)),
  );

  registerTool(
    'list_digest',
    {
      description:
        'Preview the messages waiting for the next daily digest, and say when it goes out. These were triaged ' +
        'below the push threshold, or declined by every output, so they were never sent in real time. The queue is ' +
        'cleared once the digest goes out. enabled says whether the digest is on at all; when it is, nextAt is ' +
        'when the next one is sent, in the server\'s time zone. last is the digest that went out most recently, ' +
        'for most of a day after it went: when, how many messages, and which (the first of them). preview=true ' +
        'adds the text as the channel that sends it will show it, markdown.',
      inputSchema: {
        limit: z.number().int().positive().max(200).default(50),
        preview: z.boolean().default(false),
      },
    },
    async (args) => {
      // The page's own answer to the same question, so the two cannot disagree on when the digest is due.
      const page = pageAnswer(digestView(store));
      const first = (value: unknown): unknown[] => (Array.isArray(value) ? value.slice(0, args.limit) : []);
      const items = first(page['items']);
      return json({
        count: items.length, pending: page['pending'], items,
        enabled: page['enabled'], nextAt: page['nextAt'],
        ...(page['last'] ? { last: { ...(page['last'] as Record<string, unknown>), items: first((page['last'] as Record<string, unknown>)['items']) } } : {}),
        ...(args.preview ? { preview: page['preview'] } : {}),
      });
    },
  );

  const onRefresh = env.onRefresh;
  if (onRefresh) {
    registerTool(
      'refresh',
      {
        description:
          'Check every mailbox now, as the refresh button of the page does, instead of waiting for the next ' +
          'poll: the first thing to try when the owner says a message has not shown up. It reads mail and changes ' +
          'nothing in a mailbox. The answer is the poll\'s own count of what it found.',
        inputSchema: {},
      },
      async () => json(pageAnswer(await runRefresh(client, onRefresh))),
    );
  }

  registerTool(
    'get_conversation',
    {
      description:
        'The conversation one stored message is part of, as the page\'s reader shows it under the message: its ' +
        'newest messages with the owner\'s own in place, in time order, and how many older ones are left out. ' +
        'mailsift://thread/{threadKey} gives a thread as a markdown page, from list_threads; this is the JSON of ' +
        'the one around a message you already have. Each entry has direction in or out, when it was sent (at), and ' +
        'current=true for the message asked for. An entry in has the fields of get_mail; an entry out has what the ' +
        'owner sent: to, cc, bcc, the text, and the names of the files sent. A message listed live that mailsift ' +
        'never stored has no stored conversation: the answer says so with an empty list. Everything in it was ' +
        'written by whoever sent each message.',
      inputSchema: {
        messageId: z.string().min(1).max(5000),
        account: z.string().min(3).max(320).optional(),
      },
    },
    async (args) => {
      // What is stored about a conversation needs no mailbox to be reached, as get_mail needs none.
      const answer = pageAnswer(conversationOf(store, refOf(args.messageId, args.account)));
      return json(answer);
    },
  );

  registerTool(
    'list_push_devices',
    {
      description:
        'The devices that are told about mail by browser push (installed copies of the page): a name for each, ' +
        'when it subscribed, when a push last reached it, and what it is told about (level, and codes: whether it ' +
        'is shown one-time codes). The address pushes go to is never given. remove_push_device ends one, and ' +
        'rename_push_device names one, for a caller granted settings. endpoint, a browser\'s own push address (the ' +
        'page passes its own), marks that device current: true.',
      inputSchema: { endpoint: z.string().min(1).max(2000).optional() },
    },
    async (args) => {
      const answer = pageAnswer(await asPage((ctx) => handlePush('/api/push/devices', posted(args.endpoint ? { endpoint: args.endpoint } : {}), store, ctx)));
      const devices = (Array.isArray(answer['devices']) ? answer['devices'] : []).map((device) => {
        // Which one is the asking browser's is said only to a caller that said which browser it is.
        const { current, ...rest } = device as Record<string, unknown>;
        return args.endpoint ? { ...rest, current: current === true } : rest;
      });
      return json({
        // The page says which device is asking, and whether that browser's own session may remove one; neither is asked here.
        // Whether this caller may: what remove_push_device needs (ops/standing.ts), which is the settings grant.
        canRemove: may(principal, 'settings'),
        devices,
      });
    },
  );

  {
    registerTool(
      'remove_push_device',
      {
        description:
          'End the browser push notifications of one device (id from list_push_devices): on the owner\'s own request, ' +
          'as when a device is lost or sold. The device is not told; it simply stops hearing about mail. No mail is ' +
          'touched. Needs the settings grant.',
        inputSchema: { id: z.string().min(1).max(40) },
      },
      async (args) => {
        const answer = pageAnswer(await asPage((ctx) => handlePush('/api/push/remove', posted({ id: args.id }), store, ctx)));
        return json({ removed: answer['removed'] === true, id: args.id });
      },
    );

    registerTool(
      'rename_push_device',
      {
        description:
          'Give one device (id from list_push_devices) a name the owner will know it by, as two phones may both come ' +
          'as "iPhone · Safari"; an empty label takes the name away. Kept until the device is removed. Nothing about ' +
          'what it is told changes. Needs the settings grant.',
        inputSchema: { id: z.string().min(1).max(40), label: z.string().max(60) },
      },
      async (args) => {
        const answer = pageAnswer(await asPage((ctx) => handlePush('/api/push/rename', posted({ id: args.id, label: args.label }), store, ctx)));
        return json({ renamed: answer['renamed'] === true, id: args.id, label: answer['label'] ?? null });
      },
    );
  }

  registerTool(
    'list_deliveries',
    {
      description:
        'The latest notifications and how each was delivered, newest first, as the settings page\'s delivery log ' +
        'shows them: when it was made, delivered or not, the attempts, the next try and the last error, with the ' +
        'message\'s subject, sender, mailbox, level and category. A verification code is never in it. This tool only reads.',
      inputSchema: { limit: z.number().int().positive().max(200).default(100) },
    },
    async (args) => json({ deliveries: deliveriesOf(store, args.limit) }),
  );

  registerTool(
    'observability',
    {
      description:
        'Show processing totals, delivery backlog, dead-letter count, feedback counts, and MCP access ' +
        'audit grouped by tool, including rejected authentication attempts.',
      inputSchema: {},
    },
    async () => json(store.observability()),
  );

  registerTool(
    'list_audit',
    {
      description:
        'List recent MCP tool and resource calls, those that change or send included, and the audited mailbox ' +
        'actions and sends from the page and from MCP. Targets contain only bounded account/message/part ' +
        'identifiers and never credentials, recipients or message bodies. This tool only reads.',
      inputSchema: { limit: z.number().int().positive().max(200).default(50) },
    },
    async (args) => json({
      limit: args.limit,
      mcpEvents: store.listMcpAudit(args.limit),
      mailActions: store.listMailActions(args.limit),
    }),
  );
}
