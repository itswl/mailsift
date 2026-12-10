/**
 * The mail:// resources a model reads as pages.
 *
 * Defined here, in its own file like the other families, instead of in
 * buildCatalogue: everything it needs arrives on the Builder.
 */
import { WITHHELD, liveBodyLimit } from './target.js';
import { loadConfig } from '../config.js';
import { fetchAttachmentByMessageId, fetchByMessageId } from '../imap/client.js';
import { McpToolError } from '../mcp-errors.js';
import { mailRecordToMarkdown, threadToMarkdown } from '../mcp-markdown.js';
import { renderSearchSyntax, SEARCH_SYNTAX_URI } from '../mcp-syntax.js';
import { CONVERSATION_LIMIT } from '../services/state.js';
import { fileCarriesSecret } from '../web-actions.js';
import { ResourceTemplate } from '@modelcontextprotocol/server';
import type { Builder } from './catalogue.js';
import type { ResourceDef } from './catalogue.js';

export function defineResources(b: Builder): void {
  const { store, client, veiled, withheldKind, seesCodes, lookupOf, liveFailure, unambiguous, secretOfNamed, decodeVariable, catalogue } = b;
  const registerResource = (...definition: ResourceDef): void => { catalogue.resources.push(definition); };
  registerResource(
    'mail-record',
    new ResourceTemplate('mailsift://mail/{messageId}', {
      // What resources/list shows of the template: the newest records of the last day, each by its key
      // (list_mail's dedupKey), so a client that only lists can read them.
      list: async () => ({
        resources: store.queryMail({ sinceHours: 24, limit: 20 }).map((row) => ({
          uri: `mailsift://mail/${encodeURIComponent(row.dedupKey)}`,
          name: `${veiled(row).subject || '(no subject)'} · ${row.sender ?? 'unknown sender'}`,
        })),
      }),
    }),
    {
      mimeType: 'text/markdown',
      description:
        'Read one stored triage record by Message-ID, as a markdown page. get_mail returns the same record as JSON.',
    },
    async (uri, variables) => {
      const messageId = decodeVariable(variables['messageId']);
      // Found as get_mail finds it; a string that names two records at once is refused, and that is audited too.
      let found: ReturnType<typeof store.getMail>;
      try {
        const first = messageId ? unambiguous(messageId)[0] : undefined;
        found = first ? store.getMail(first.dedupKey) : undefined;
      } catch (error) {
        store.recordMcpAudit('resource:mail-record', client, false, messageId);
        throw error;
      }
      store.recordMcpAudit('resource:mail-record', client, Boolean(found), messageId);
      if (!found) throw new McpToolError('NOT_FOUND', 'mail record not found');
      return {
        contents: [{ uri: uri.href, mimeType: 'text/markdown', text: mailRecordToMarkdown(veiled(found)) }],
      };
    },
  );

  registerResource(
    'mail-thread',
    new ResourceTemplate('mailsift://thread/{threadKey}', {
      // The newest threads of the last day. A message that is a thread of its own has a key made up for the
      // list, which names nothing here, so only real thread keys are shown.
      list: async () => ({
        resources: store.queryThreads({ sinceHours: 24, limit: 40 }).filter((thread) => thread.latest.threadKey).slice(0, 20)
          .map((thread) => ({
            uri: `mailsift://thread/${encodeURIComponent(thread.threadKey)}`,
            name: `${veiled(thread.latest).subject || '(no subject)'} · ${thread.latest.sender ?? 'unknown sender'} · ${thread.messageCount}`,
          })),
      }),
    }),
    {
      mimeType: 'text/markdown',
      description:
        'Read one conversation as a markdown page, oldest first: its newest 50 messages, with a line saying how many ' +
        'older ones are left out. Thread keys come from list_threads. The owner\'s own messages in it are included and ' +
        'marked as theirs, with whom each went to (Bcc included) and the text they wrote, without the quoted history.',
    },
    async (uri, variables) => {
      const threadKey = decodeVariable(variables['threadKey']);
      // The newest of the thread, the owner's own messages (from Sent and from
      // what was sent through mailsift) among them, and how many older ones are left out.
      const window = threadKey ? store.threadWindow(threadKey, CONVERSATION_LIMIT) : { entries: [], omitted: 0 };
      const rows = window.entries.flatMap((entry) => (entry.direction === 'in' ? [entry.row] : []));
      const sent = window.entries.flatMap((entry) => (entry.direction === 'out' ? [entry.sent] : []));
      store.recordMcpAudit('resource:mail-thread', client, window.entries.length > 0, threadKey);
      if (window.entries.length === 0) throw new McpToolError('NOT_FOUND', 'no stored messages for that thread key');
      return {
        contents: [{ uri: uri.href, mimeType: 'text/markdown', text: threadToMarkdown(threadKey!, rows.map(veiled), sent, window.omitted) }],
      };
    },
  );

  registerResource(
    'search-syntax',
    SEARCH_SYNTAX_URI,
    {
      mimeType: 'text/markdown',
      description:
        'Every filter the mail tools accept, the category and importance vocabularies, and what is not stored. Read this before filtering.',
    },
    async (uri) => {
      store.recordMcpAudit('resource:search-syntax', client, true, undefined);
      return { contents: [{ uri: uri.href, mimeType: 'text/markdown', text: renderSearchSyntax() }] };
    },
  );

  registerResource(
    'mail-source',
    new ResourceTemplate('mailsift://imap/{account}/{messageId}', { list: undefined }),
    {
      // A JSON object holding the normalized body and its headers, not the message as it travelled.
      mimeType: 'application/json',
      description: 'Read a bounded normalized email body on demand from the configured IMAP account, as a JSON object with its headers. Nothing is persisted.',
    },
    async (uri, variables) => {
      const rawAccount = variables['account'];
      const rawMessageId = variables['messageId'];
      if (typeof rawAccount !== 'string' || typeof rawMessageId !== 'string') {
        throw new McpToolError('INVALID_ARGUMENT', 'account and messageId are required');
      }
      let accountName: string;
      let messageId: string;
      try {
        accountName = decodeURIComponent(rawAccount);
        messageId = decodeURIComponent(rawMessageId);
      } catch {
        throw new McpToolError('INVALID_ARGUMENT', 'invalid encoded mail resource URI');
      }
      const account = loadConfig().accounts.find((candidate) => candidate.username === accountName);
      if (!account) {
        store.recordMcpAudit('resource:mail-source', client, false, `${accountName}|${messageId}`);
        throw new McpToolError('ACCOUNT_UNKNOWN', 'mail account not found');
      }
      // This is the one path that reaches the mailbox itself, so it is audited
      // whether or not the fetch finds anything.
      const asked = lookupOf(account.username, messageId);
      const message = await fetchByMessageId(account, asked.messageId, asked.hint).catch((error: unknown) => {
        store.recordMcpAudit('resource:mail-source', client, false, `${accountName}|${messageId}`);
        throw liveFailure(error, `could not read ${accountName}`);
      });
      store.recordMcpAudit('resource:mail-source', client, Boolean(message), `${accountName}|${messageId}`);
      if (!message) throw new McpToolError('NOT_FOUND', 'message not found in configured read-only folders');
      const limit = liveBodyLimit();
      const kind = withheldKind(message.subject, message.body);
      const body = kind ? WITHHELD[kind].text : message.body.slice(0, limit);
      return {
        contents: [{
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify({
            account: message.account,
            messageId: message.messageId,
            subject: kind ? WITHHELD[kind].subject : message.subject,
            ...(kind ? { withheld: kind } : {}),
            from: message.fromAddr,
            fromName: message.fromName,
            to: message.toAddrs,
            folder: message.folder,
            inSpam: message.inSpam,
            date: message.date,
            hasAttachments: message.hasAttachments,
            attachments: message.attachmentManifest?.items ?? [],
            attachmentsTruncated: message.attachmentManifest?.truncated ?? false,
            truncated: !kind && body.length < message.body.length,
            body,
          }, null, 2),
        }],
      };
    },
  );

  registerResource(
    'mail-attachment',
    new ResourceTemplate('mailsift://imap/{account}/{messageId}/attachment/{partId}', { list: undefined }),
    {
      mimeType: 'application/octet-stream',
      description: 'Read one bounded, verified MIME attachment body part from the configured read-only IMAP account.',
    },
    async (uri, variables) => {
      const rawAccount = variables['account'];
      const rawMessageId = variables['messageId'];
      const rawPartId = variables['partId'];
      if (typeof rawAccount !== 'string' || typeof rawMessageId !== 'string' || typeof rawPartId !== 'string') {
        store.recordMcpAudit('resource:mail-attachment', client, false, `${rawAccount}|${rawMessageId}|${rawPartId}`);
        throw new McpToolError('INVALID_ARGUMENT', 'account, messageId, and partId are required');
      }
      let accountName: string;
      let messageId: string;
      let partId: string;
      try {
        accountName = decodeURIComponent(rawAccount);
        messageId = decodeURIComponent(rawMessageId);
        partId = decodeURIComponent(rawPartId);
      } catch {
        store.recordMcpAudit('resource:mail-attachment', client, false, `${rawAccount}|${rawMessageId}|${rawPartId}`);
        throw new McpToolError('INVALID_ARGUMENT', 'invalid encoded attachment resource URI');
      }
      const account = loadConfig().accounts.find((candidate) => candidate.username === accountName);
      if (!account) {
        store.recordMcpAudit('resource:mail-attachment', client, false, `${accountName}|${messageId}|${partId}`);
        throw new McpToolError('ACCOUNT_UNKNOWN', 'mail account not found');
      }
      const asked = lookupOf(account.username, messageId);
      // A file of a message that carries a code, a sign-in link or a credential is for a caller who may see those.
      if (!seesCodes) {
        const verdict = await secretOfNamed(account, messageId, asked);
        if (verdict !== 'clear') {
          store.recordMcpAudit('resource:mail-attachment', client, false, `${accountName}|${messageId}|${partId}`);
          if (verdict === 'gone') throw new McpToolError('NOT_FOUND', 'message not found in configured read-only folders');
          if (verdict === 'unknown') throw new McpToolError('MAILBOX_UNAVAILABLE', `could not read ${accountName}`);
          throw new McpToolError('NOT_GRANTED', 'this message carries a verification code, a sign-in link or a credential, and its files need the codes grant',
            'Leave it to the owner, or hand it to them with hand_to_owner.');
        }
      }
      const downloaded = await fetchAttachmentByMessageId(account, asked.messageId, partId, asked.hint).catch((error: unknown) => {
        store.recordMcpAudit('resource:mail-attachment', client, false, `${accountName}|${messageId}|${partId}`);
        throw liveFailure(error, `could not read ${accountName}`);
      });
      // The file itself may be one: a key, or a message forwarded as a file that carries a code.
      const refused = Boolean(downloaded) && !seesCodes
        && await fileCarriesSecret(downloaded!.metadata.filename ?? '', downloaded!.metadata.contentType, downloaded!.content);
      store.recordMcpAudit('resource:mail-attachment', client, Boolean(downloaded) && !refused, `${accountName}|${messageId}|${partId}`);
      if (!downloaded) throw new McpToolError('NOT_FOUND', 'message not found in configured read-only folders');
      if (refused) {
        throw new McpToolError('NOT_GRANTED', 'this file is a key, or carries a verification code, a sign-in link or a credential, and needs the codes grant',
          'Leave it to the owner, or hand the message to them with hand_to_owner.');
      }
      return {
        contents: [{
          uri: uri.href,
          mimeType: downloaded.metadata.contentType,
          blob: downloaded.content.toString('base64'),
        }],
      };
    },
  );
}
