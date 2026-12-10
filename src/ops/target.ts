/**
 * Two small facts operations are described by, needed on both sides of the
 * gate: what a call was about (for the audit and the ledger) and this
 * server's clock (for answers an agent can repeat to the owner).
 *
 * They live in a leaf module so neither the gate nor the work operations
 * import the catalogue for them: buildCatalogue is the catalogue's own
 * business, and importing it from here would close a cycle
 * (catalogue → work → gate → catalogue) that only worked by hoisting luck.
 */

/** Keep audit targets useful without recording arbitrary tool arguments. */
export function auditTarget(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  const target: Record<string, string> = {};
  // What was asked of the message as well as which one: done or put back, and the label a judgement was given.
  // For a mailbox, a device or a token: which one, and for a token which of the three.
  for (const key of ['account', 'folder', 'messageId', 'partId', 'deadKey', 'action', 'destination', 'until', 'label', 'id', 'kind']) {
    const raw = input[key];
    if (typeof raw === 'string' && raw.trim()) target[key] = raw.trim().slice(0, 500);
  }
  if (typeof input['handled'] === 'boolean') target['handled'] = String(input['handled']);
  // Which settings a call names, never what it would set them to: what an owner asking who changed
  // a setting needs, and all that can be said of it without a value, which may be a secret.
  const values = input['values'];
  if (values && typeof values === 'object' && !Array.isArray(values)) {
    const keys = Object.keys(values as Record<string, unknown>).slice(0, 60).join(',');
    if (keys) target['settings'] = keys.slice(0, 500);
  }
  return Object.keys(target).length ? JSON.stringify(target) : undefined;
}

/** This server's time zone and its offset at a moment, as +08:00. */
export function serverZone(at = new Date()): { name: string; offset: string } {
  const minutes = -at.getTimezoneOffset();
  const sign = minutes < 0 ? '-' : '+';
  const abs = Math.abs(minutes);
  const offset = `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
  let name = '';
  try { name = Intl.DateTimeFormat().resolvedOptions().timeZone ?? ''; } catch { /* no Intl zone data */ }
  return { name: name || `UTC${offset}`, offset };
}
import {  McpToolError  } from '../mcp-errors.js';
import {  z  } from 'zod';
import type {  SensitiveKind  } from '../imap/message.js';
import {  envTextOpt, intEnv  } from '../env.js';
import {  syntheticRequest, type WebResponse  } from '../web-http.js';
import type {  IncomingMessage  } from 'node:http';

/** A UTC time as this server's clock reads it, with its offset: what an assistant can say back to the owner. */
export function onServerClock(iso: unknown): string | undefined {
  if (typeof iso !== 'string' || !Number.isFinite(Date.parse(iso))) return undefined;
  const at = new Date(iso);
  const { offset } = serverZone(at);
  const local = new Date(at.getTime() - at.getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
  return `${local}${offset}`;
}

/**
 * A JSON replacer that leaves out every verification code. The page's code
 * lane shows one to the owner, who asked for it; an MCP client is a model
 * holding a token that may be shared, and a one-time code it is handed can
 * end up anywhere its answers go. A record still says that a code arrived
 * (its summary), and read_message still reads the message itself, as the
 * owner can.
 */

/**
 * A JSON replacer that leaves out every verification code. The page's code
 * lane shows one to the owner, who asked for it; an MCP client is a model
 * holding a token that may be shared, and a one-time code it is handed can
 * end up anywhere its answers go. A record still says that a code arrived
 * (its summary), and read_message still reads the message itself, as the
 * owner can.
 */
export function withoutCodes(key: string, value: unknown): unknown {
  return key === 'verificationCode' ? undefined : value;
}

/** How long a live read of one message may take: what the page allows its own. */

/**
 * A POST of a JSON body to one of the page's routes, for a tool that runs
 * the route's handler without a browser: nothing of a request but what the
 * handler reads, the method and the body.
 */
export function posted(body: unknown): IncomingMessage {
  return syntheticRequest('/', body, { host: '' }, 'POST');
}

/**
 * The answer of one of the page's actions as a tool's: its JSON when it
 * worked, and when it did not, the page's own code and words under the
 * nearest of this server's error codes.
 */
/**
 * What a caller not granted codes is given in place of the subject and the
 * text of a message that carries a code, a sign-in link or a credential: what
 * kind of message it is, and nothing of what it says.
 */

/** A Message-ID as it is written: angle brackets round a left and a right part, with nothing a search could match words in. */
export const MESSAGE_ID_SHAPE = /^<[^<>\s@]{1,900}@[^<>\s@]{1,900}>$/;

export function pageAnswer(answer: WebResponse): Record<string, unknown> {
  let body: Record<string, unknown> = {};
  if (answer.value && typeof answer.value === 'object') {
    body = answer.value as Record<string, unknown>;
  } else {
    try {
      body = JSON.parse(String(answer.body)) as Record<string, unknown>;
    } catch {
      // Not JSON: the status alone speaks.
    }
  }
  if (answer.status >= 200 && answer.status < 300) return body;
  // The unified failure shape ({ ok: false, error: { code, message, ... } }),
  // with the old flat fields still read if a route answers in them.
  const errObj = body['error'] && typeof body['error'] === 'object' ? body['error'] as Record<string, unknown> : {};
  const code = String(errObj['code'] ?? body['code'] ?? '');
  const words = String(errObj['message'] ?? (typeof body['error'] === 'string' ? body['error'] : 'the request failed'));
  const more = [errObj['detail'], errObj['reason'], body['detail'], body['reason']]
    .filter((part): part is string => typeof part === 'string' && !words.includes(part));
  const said = `${code || answer.status}: ${words}${more.map((part) => ` (${part})`).join('')}`;
  if (code === 'send_timeout') throw new McpToolError('PROVIDER_ERROR', said, UNCONFIRMED_HINT);
  if (code === 'send_rate') throw new McpToolError('ACTION_REFUSED', said, 'Too many messages in a minute. Wait before sending another.');
  if (code === 'sensitive') {
    throw new McpToolError('NOT_GRANTED', said,
      'Quoting or forwarding such a message needs the codes grant. Leave it to the owner, or hand it to them with hand_to_owner.');
  }
  if (code === 'send_too_large') {
    throw new McpToolError('ATTACHMENT_UNSUPPORTED', said,
      'Nothing was sent: the attachments come to more than one message may carry. Attach fewer or smaller files; ' +
      'forward fewer of them (includeAttachments takes a list of partIds from prepare_forward, or false for none); ' +
      'or leave them to the owner, who attaches them in the page.');
  }
  if (code === 'send_attachment_invalid') {
    throw new McpToolError('INVALID_ARGUMENT', said,
      'Nothing was sent. Give that file\'s bytes in standard base64 (the alphabet of A-Z, a-z, 0-9, + and /, ' +
      'padded with = to a multiple of four characters), and its type beside its name.');
  }
  if (code === 'forward_attachment_unavailable') {
    throw new McpToolError(answer.status === 404 ? 'NOT_FOUND' : 'MAILBOX_UNAVAILABLE', said,
      'Nothing was sent: the file the message names could not be read from the mailbox of the message being ' +
      'forwarded. Try again in a moment, or leave that file out with includeAttachments.');
  }
  if (code === 'forward_original_unavailable') {
    throw new McpToolError('MAILBOX_UNAVAILABLE', said,
      'Nothing was sent: the mailbox of the message being forwarded did not give the list of its attachments. ' +
      'Try again in a moment, or give includeAttachments=false to forward it without them if the user agrees.');
  }
  if (code === 'forward_original_gone') {
    throw new McpToolError('NOT_FOUND', said,
      'Nothing was sent: the message being forwarded was moved or deleted in its mailbox, or no longer has that ' +
      'attachment. Find it again (get_mail, search_mail) and call prepare_forward for what it carries now.');
  }
  if (code === 'forward_attachment_container') {
    throw new McpToolError('INVALID_ARGUMENT', said,
      'Nothing was sent: that part holds other parts rather than being one file, and cannot be forwarded. ' +
      'Leave it out of includeAttachments; prepare_forward lists what can go.');
  }
  if (code === 'send_auth' || code === 'send_connection') {
    throw new McpToolError('MAILBOX_UNAVAILABLE', said,
      'The mail server could not be reached or refused the sign-in. Nothing was sent; trying again later is safe.');
  }
  if (code === 'actionTimeout') {
    throw new McpToolError('MAILBOX_UNAVAILABLE', said,
      'The mailbox did not answer in time, and may still do what was asked. Read the record again with get_mail before trying again.');
  }
  if (code === 'refresh_rate_limited') {
    throw new McpToolError('ACTION_REFUSED', said, 'The mailboxes were checked from here a moment ago. Wait a minute before asking again.');
  }
  if (code === 'refresh_failed') {
    throw new McpToolError('MAILBOX_UNAVAILABLE', said, 'The check did not finish. A check changes nothing in a mailbox; try again in a moment.');
  }
  if (code === 'liveStale' || code === 'liveCursor') {
    throw new McpToolError('NOT_FOUND', said,
      'The message is no longer where browse_folder or search_mailbox listed it: it was moved or deleted, or its folder ' +
      'was rebuilt. List the folder or search again and use the handle it gives now.');
  }
  if (code === 'noFolder') throw new McpToolError('NOT_FOUND', said, 'list_folders lists the folders this mailbox has.');
  if (code === 'badHandle' || code === 'ambiguousHandle') {
    throw new McpToolError('INVALID_ARGUMENT', said,
      code === 'badHandle' ? 'Live handles come from browse_folder and search_mailbox; pass one exactly as it was given.'
        : 'Name the stored message by its dedupKey (list_mail shows it).');
  }
  if (code === 'notStored') {
    throw new McpToolError('ACTION_REFUSED', said,
      'Only a message mailsift stored is in needs_you, can be put off or has a judgement to correct. browse_folder and ' +
      'search_mailbox give a key for the ones it stored.');
  }
  if (code === 'searchTimeout' || code === 'timeout' || code === 'folderTimeout' || code === 'foldersTimeout') {
    throw new McpToolError('MAILBOX_UNAVAILABLE', said, 'The mailbox was slow to answer. Try again, or narrow the search to one folder.');
  }
  if (code === 'actionNotFound') {
    throw new McpToolError('NOT_FOUND', said,
      'mailsift knows this message, but it is no longer where it was last seen in its mailbox: it was moved or deleted there.');
  }
  if (answer.status === 500) {
    throw new McpToolError('PROVIDER_ERROR', said, 'The mailbox was changed but mailsift could not record it. Do not repeat the action.');
  }
  if (answer.status === 404) throw new McpToolError('NOT_FOUND', said);
  if (code === 'unconfigured') throw new McpToolError('ACCOUNT_UNKNOWN', said);
  if (answer.status === 400) throw new McpToolError('INVALID_ARGUMENT', said);
  if (answer.status === 403) throw new McpToolError('WRITE_DISABLED', said);
  if (answer.status === 409 || answer.status === 422 || answer.status === 429) {
    throw new McpToolError('ACTION_REFUSED', said, 'The mailbox or the mail server refused this. The message says why.');
  }
  throw new McpToolError('MAILBOX_UNAVAILABLE', said);
}

export const UNCONFIRMED_HINT =
  'The mail server did not confirm the message, so it may have left. Do not send it again: tell the user to look in Sent first. ' +
  'If they have looked and want it sent after all, call again with a different id.';

/**
 * Letters whose sending was not confirmed, by name. Asked for again, such a
 * letter is not sent a second time on the strength of the same request: the
 * caller is told again that it may have left. Kept as long as the page's own
 * memory of a send.
 */

/** How long a live read of one message may take: what the page allows its own. */
export const LIVE_READ_MS = 25_000;

export function liveBodyLimit(): number {
  return intEnv('MCP_LIVE_BODY_CHARS', 20_000, 1_000, 100_000);
}

/** A quote shown to an MCP caller, held to MCP_LIVE_BODY_CHARS when the operator set it, as read_message is. */
export function capQuote(quoted: string): string {
  if (!envTextOpt('MCP_LIVE_BODY_CHARS')) return quoted;
  const cap = liveBodyLimit();
  return quoted.length > cap ? `${quoted.slice(0, cap)}\n[…]` : quoted;
}

interface MailCursor {
  createdAt: string;
  dedupKey: string;
}

export function encodeCursor(row: { createdAt: string; dedupKey: string }): string {
  return Buffer.from(JSON.stringify({ createdAt: row.createdAt, dedupKey: row.dedupKey }), 'utf8').toString('base64url');
}

/**
 * A cursor handed back as it was given, or a refusal. One that cannot be read
 * is not taken for no cursor at all: that would answer with the first page
 * again, and a caller paging through would read it twice without knowing.
 */
export function decodeCursor(raw: string | undefined): MailCursor | undefined {
  if (!raw) return undefined;
  let parsed: Partial<MailCursor> | undefined;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<MailCursor>;
  } catch {
    parsed = undefined;
  }
  if (!parsed || typeof parsed.createdAt !== 'string' || typeof parsed.dedupKey !== 'string'
    || !Number.isFinite(Date.parse(parsed.createdAt))) {
    throw new McpToolError('INVALID_ARGUMENT', 'cursor is not one this server gave',
      'Pass nextCursor back exactly as the previous page gave it, or leave cursor out to start from the first page.');
  }
  return { createdAt: parsed.createdAt, dedupKey: parsed.dedupKey };
}

/**
 * A queued notification without its body.
 *
 * Enough to tell why an entry is stuck (what it is, how often it has been
 * tried, what the endpoint said) while keeping the bounded-preview rule that
 * the rest of this surface follows.
 */
export const IMPORTANCE = z.enum(['critical', 'warning', 'info']);
export function attachmentResourceUri(account: string, messageId: string, partId: string): string {
  return `mailsift://imap/${encodeURIComponent(account)}/${encodeURIComponent(messageId)}`
    + `/attachment/${encodeURIComponent(partId)}`;
}
/**
 * The most one MCP call may carry in attached files, decoded. The page has a
 * limit of its own, and a larger one: a call is read whole into memory before
 * its tool sees it, and reaching this endpoint takes a token and nothing more.
 */
export const MCP_SEND_ATTACHMENT_MAX_BYTES = 8 * 1024 * 1024;
/**
 * The largest request the MCP endpoint reads: those files in base64, the
 * longest letter once JSON has escaped it, and the envelope around both.
 */
export const MCP_MAX_REQUEST_BODY_BYTES = 14 * 1024 * 1024;
export const WITHHELD: Record<SensitiveKind, { subject: string; text: string }> = {
  code: {
    subject: '(a verification code)',
    text: 'This message carries a verification code. Its subject and text are withheld, since you are not granted codes; '
      + 'who sent it, when, and the stored record are here. The owner reads it in the page.',
  },
  link: {
    subject: '(a sign-in link)',
    text: 'This message carries a sign-in or password-reset link. Its subject and text are withheld, since you are not '
      + 'granted codes; who sent it, when, and the stored record are here. The owner reads it in the page.',
  },
  secret: {
    subject: '(a credential)',
    text: 'This message carries a credential or a key. Its subject and text are withheld, since you are not granted codes; '
      + 'who sent it, when, and the stored record are here. The owner reads it in the page.',
  },
};
