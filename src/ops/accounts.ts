/**
 * Accounts, their folders, browsing and searching them live, and the rules feedback inferred.
 *
 * Defined here, in its own file like the other families, instead of in
 * buildCatalogue: everything it needs arrives on the Builder.
 */
import {  loadConfig  } from '../config.js';
import {  LIVE_PAGE_DEFAULT, LIVE_PAGE_MAX, SEARCH_SCAN_MESSAGES  } from '../imap/mailbox.js';
import {  McpToolError  } from '../mcp-errors.js';
import {  mailboxStatuses  } from '../services/health.js';
import {  signatureOf  } from '../web-actions.js';
import {  folderList, folderPage, mailboxSearch  } from '../web-mailbox.js';
import {  z  } from 'zod';
import type {  Builder  } from './catalogue.js';
import {  pageAnswer  } from './target.js';

export function defineAccounts(b: Builder): void {
  const { store, asPage, seesCodes, writable, define, backend: pageBackend } = b;
  const registerTool = define;
  const json = (value: unknown): unknown => value;
  registerTool(
    'feedback_rules',
    {
      description: 'Show sender rules inferred from at least two missed or false-positive feedback records.',
      inputSchema: {},
    },
    async () => json(store.feedbackRuleHints(2)),
  );

  registerTool(
    'list_accounts',
    {
      // How an account authenticates tells a caller which credential to go
      // after and nothing it needs for a query, so it is not reported.
      description:
        'List monitored accounts, their providers, and the folders being watched; whether mail may be sent from each ' +
        '(canSend) and, when it may not, why (sendReason: disabled, no_smtp or oauth_scope); and whether the poller ' +
        'can still read each (mailboxes, as the page shows it). For a caller whose send grant stands, each ' +
        'account also has its signature: the owner\'s own text that send_mail puts under a letter from ' +
        'that mailbox (\'\' when it has none; set_signature changes it).',
      inputSchema: {},
    },
    async () => {
      try {
        const config = loadConfig();
        const accounts = config.accounts.map((a) => {
          // As the page shows it: whether a letter may go out under it, and what stands in the way when not.
          const sending = pageBackend.sending(a);
          return {
            name: a.name,
            address: a.username,
            provider: a.provider,
            folders: a.folders,
            canSend: sending.available,
            ...(sending.reason ? { sendReason: sending.reason } : {}),
            ...(writable ? { signature: signatureOf(store, a.username) } : {}),
          };
        });
        return json({ count: accounts.length, accounts, mailboxes: mailboxStatuses(store, config.accounts) });
      } catch (error) {
        return json({ error: String(error) });
      }
    },
  );

  registerTool(
    'list_folders',
    {
      description:
        'List the IMAP folder paths for one configured account. Pass the exact account address returned by list_accounts. ' +
        'Returns each folder\'s path, its name and parent, what it is for (role: inbox, archive, all, sent, drafts, ' +
        'junk, trash) when it is one of those, flags, special-use markers, whether it is selectable, and how many ' +
        'messages it holds and how many are unread when the server says so cheaply. Uses LIST and STATUS; it does ' +
        'not open folders or change mail. browse_folder lists what is in one.',
      inputSchema: { account: z.string().min(1) },
    },
    async (args) => {
      const account = loadConfig().accounts.find((candidate) => candidate.username === args.account);
      if (!account) throw new McpToolError('ACCOUNT_UNKNOWN', 'mail account not found');
      // The page's own list, so the two cannot differ.
      const listed = pageAnswer(await asPage((ctx) => folderList({ account: account.username }, store, ctx)));
      const folders = Array.isArray(listed['folders']) ? listed['folders'] : [];
      return json({
        account: { name: account.name, address: account.username },
        count: folders.length,
        folders,
      });
    },
  );

  registerTool(
    'browse_folder',
    {
      description:
        'List one folder of a mailbox live from IMAP, newest first, a page at a time: any folder, older mail than ' +
        'mailsift keeps, the Sent folder, the archive. Each message has its sender, subject, date, size, flags ' +
        '(seen, flagged, answered), whether it carries files, and a live handle ("live:...") that read_message, ' +
        'prepare_reply, prepare_forward, list_attachments, inspect_mail_safety, manage_mail and send_mail accept as ' +
        'messageId. A message mailsift stored also has key (its dedupKey) and stored (how it was judged and whether ' +
        'it was dealt with); one without key was never judged, and is not in needs_you. Nothing is stored and no ' +
        'body is read. account is an address from list_accounts, folder a path from list_folders. Pass next as ' +
        `before for the next page. limit is at most ${LIVE_PAGE_MAX}. For what arrived lately and what needs the ` +
        'owner, list_mail and needs_you are quicker and carry the judgement. A handle names one message in one ' +
        'place: once the message is moved, browse again for its new handle. Subjects and names were written by the senders.',
      inputSchema: {
        account: z.string().min(3).max(320),
        folder: z.string().min(1).max(1000),
        before: z.string().max(100).optional(),
        limit: z.number().int().positive().max(LIVE_PAGE_MAX).default(LIVE_PAGE_DEFAULT),
      },
    },
    async (args) => {
      loadConfig();
      return json(pageAnswer(await asPage((ctx) => folderPage({
        account: args.account, folder: args.folder, before: args.before ?? null, limit: args.limit,
      }, store, ctx))));
    },
  );

  registerTool(
    'search_mailbox',
    {
      description:
        'Search a mailbox live, on its own server, newest first: for mail mailsift never stored (older than its ' +
        'retention, or in folders it does not watch). search_mail searches what was stored and judged and is the ' +
        'first place to look; this reaches the rest. Without folder it searches the inbox and the archive (on ' +
        'Gmail, All Mail); with folder (a path from list_folders), that folder. Gmail takes its own search syntax ' +
        '(from:, subject:, has:attachment, older_than:...); other servers match the words in the subject, the ' +
        'sender and the body. When limited is set, the search could not be trusted to the server (QQ, a server ' +
        `that refused, or one that found nothing for text outside ASCII) and only the subject and sender of each folder's newest ` +
        `${SEARCH_SCAN_MESSAGES.toLocaleString('en')} messages were read: say so, and never present it as a full search. Results are as ` +
        'browse_folder gives them, with live handles, and key and stored for what mailsift stored. Pass next as ' +
        'before for more. A caller not granted codes searches subjects and senders only (subjectsOnly: true), on ' +
        'every server: a search inside messages could spell out a verification code; it is given no message whose ' +
        'subject says it carries one, no total, and is refused a query with a digit in it.',
      inputSchema: {
        account: z.string().min(3).max(320),
        query: z.string().min(1).max(300),
        folder: z.string().min(1).max(1000).optional(),
        before: z.string().max(4000).optional(),
        limit: z.number().int().positive().max(LIVE_PAGE_MAX).default(LIVE_PAGE_DEFAULT),
      },
    },
    async (args) => {
      loadConfig();
      // Said in this tool's own words: the page's are about its search field.
      if (!args.query.trim()) throw new McpToolError('INVALID_ARGUMENT', 'query holds nothing to search for', 'Give the words to search for in query.');
      // The mailbox matches inside a message's text: a number searched for digit by digit ("code is 4", "is 48")
      // would spell out a code. A digit of any script or form (fullwidth, circled), as the search folds it, is
      // for a caller who may see codes.
      if (!seesCodes && /\p{Nd}/u.test(args.query.normalize('NFKC'))) {
        throw new McpToolError('NOT_GRANTED', 'searching the mailbox for digits needs the codes grant',
          'A search of the mailbox looks inside messages, where it could find a verification code a digit at a time. search_mail finds numbers in what mailsift stored (subjects and summaries).');
      }
      return json(pageAnswer(await asPage((ctx) => mailboxSearch({
        account: args.account, q: args.query, folder: args.folder ?? null, before: args.before ?? null, limit: args.limit,
      }, store, ctx))));
    },
  );
}
