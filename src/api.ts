/**
 * The HTTP door: the catalogue of operations under /v1.
 *
 * `POST /v1/<operation>` with a JSON object runs one operation, for whoever
 * the request is from: an agent presenting its token as a bearer credential,
 * or the owner's browser with its session. It is the same operation the MCP
 * tool of that name runs, through the same gate, with the same arguments and
 * the same answer; an operation that only reads may also be asked with GET
 * and its arguments in the query string. The page is written against this
 * and nothing else, so what the owner can do in it an agent can be granted,
 * and what an agent does the owner sees happen.
 *
 * An answer is `{ ok: true, result }`, or `{ ok: false, error: { code,
 * message, hint } }` under the status that goes with the code, so a caller
 * that reads no body still knows what happened.
 *
 * Three addresses here are not operations, because they are not a question
 * and an answer: the live line (`/v1/events`), the bytes of one attachment
 * (`/v1/attachment`), and the list of operations by GET, for a caller that
 * wants to know what there is before it asks for anything.
 */
import type { IncomingMessage } from 'node:http';
import { errorBody, McpToolError, statusOf } from './mcp-errors.js';
import { may, type Principal } from './agents/principal.js';
import { AttachmentNotFoundError, AttachmentTooLargeError, fetchAttachmentByMessageId } from './imap/client.js';
import { buildCatalogue, MCP_MAX_REQUEST_BODY_BYTES, type Env, type InFlight } from './ops/catalogue.js';
import { invoke, shown } from './ops/gate.js';
import { standingOf } from './ops/standing.js';
import type { StateStore } from './services/state.js';
import type { PollStats } from './services/watcher.js';
import { defaultBackend, fileCarriesSecret, mailboxFailure, resolveTarget, secretVerdict, sendBodyLimit, type WebBackend } from './web-actions.js';
import { BodyTooLargeError, crossSite, json, readBody, timedOut, within, type WebResponse } from './web-http.js';
import { liveHub } from './web-live.js';
import type { Language } from './lang.js';

export interface ApiOptions {
  backend?: Partial<WebBackend> | undefined;
  onRefresh?: (() => Promise<PollStats>) | undefined;
  inFlight?: InFlight | undefined;
  lang?: Language | undefined;
  /** The address the request came from, as a fingerprint. */
  origin?: string | undefined;
}

const ok = (principal: Principal, result: unknown): WebResponse => ({
  status: 200, body: `{"ok":true,"result":${shown(result, principal) ?? 'null'}}`, contentType: 'application/json; charset=utf-8',
  cacheControl: 'no-store',
});

/** A failure as this door writes it: the typed body, under the status that goes with its code. */
export function failed(error: unknown): WebResponse {
  const body = errorBody(error);
  return { ...json(statusOf(body.code), { ok: false, error: body }), cacheControl: 'no-store' };
}

/**
 * The arguments of a GET, read from its query string. A value that reads as
 * JSON (a number, true, a list) is taken as that; anything else is the text
 * it is, so `?hours=48&importance=critical` means what it says.
 */
function queryArgs(params: URLSearchParams): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (const [name, raw] of params) {
    if (/^(?:-?\d+(?:\.\d+)?|true|false|null|\[.*\]|\{.*\})$/s.test(raw)) {
      try {
        args[name] = JSON.parse(raw) as unknown;
        continue;
      } catch {
        // Not JSON after all: the text it is.
      }
    }
    args[name] = raw;
  }
  return args;
}

const ATTACHMENT_TIMEOUT_MS = 30_000;

function attachmentContentDisposition(filename: string | undefined): string {
  const safe = (filename || 'attachment')
    .replace(/[\\/\u0000-\u001f\u007f"]/g, '_')
    .trim()
    .slice(0, 200) || 'attachment';
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_');
  const encoded = encodeURIComponent(safe).replace(/['()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function attachmentContentType(value: string): string {
  const normalized = value.toLowerCase();
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(normalized)
    ? normalized
    : 'application/octet-stream';
}

/**
 * The bytes of one attachment, read from the mailbox as they are asked for
 * and stored nowhere. Always a download, never something a browser shows in
 * place: the file is a stranger's, and its name and type are what they said.
 */
async function attachment(params: URLSearchParams, env: Env): Promise<WebResponse> {
  const id = params.get('id')?.trim();
  const partId = params.get('part')?.trim();
  const catalogue = buildCatalogue(env);
  const target = id && partId ? `${id}#${partId}` : id;
  if (!id || !partId) {
    catalogue.audited('attachment', false, target);
    return failed(new McpToolError('INVALID_ARGUMENT', 'id and part are required'));
  }
  const resolved = resolveTarget(env.store, id);
  if ('refused' in resolved || (!resolved.target.messageId && !resolved.target.handle)) {
    catalogue.audited('attachment', false, target);
    return failed(new McpToolError('NOT_FOUND', 'mail record not found'));
  }
  const { account, messageId, hint } = resolved.target;
  // A file of a message that carries a code, a sign-in link or a credential (a key, say) is for a caller who may see those.
  const seesCodes = env.principal.kind === 'owner' || may(env.principal, 'codes');
  const verdict = seesCodes ? 'clear' : await secretVerdict(resolved.target, { ...defaultBackend, ...(env.backend ?? {}) });
  if (verdict !== 'clear') {
    catalogue.audited('attachment', false, target);
    return failed(verdict === 'secret'
      ? new McpToolError('NOT_GRANTED', 'this message carries a verification code, a sign-in link or a credential, and its files need the codes grant',
        'Leave it to the owner, or hand it to them with hand_to_owner.')
      : verdict === 'gone'
        ? new McpToolError('NOT_FOUND', 'the message is no longer where it was filed')
        : new McpToolError('MAILBOX_UNAVAILABLE', 'the message could not be read just now'));
  }
  try {
    const found = await within(fetchAttachmentByMessageId(account, messageId, partId, hint), ATTACHMENT_TIMEOUT_MS, 'attachment');
    if (timedOut(found)) {
      catalogue.audited('attachment', false, target);
      return failed(new McpToolError('MAILBOX_UNAVAILABLE', 'the mailbox did not return this attachment in time'));
    }
    if (found && !seesCodes && await fileCarriesSecret(found.metadata.filename ?? '', found.metadata.contentType, found.content)) {
      catalogue.audited('attachment', false, target);
      return failed(new McpToolError('NOT_GRANTED', 'this file is a key, or carries a verification code, a sign-in link or a credential, and needs the codes grant',
        'Leave it to the owner, or hand the message to them with hand_to_owner.'));
    }
    catalogue.audited('attachment', Boolean(found), target);
    if (!found) return failed(new McpToolError('NOT_FOUND', 'the message is no longer where it was filed'));
    return {
      status: 200, body: found.content, contentType: attachmentContentType(found.metadata.contentType), cacheControl: 'no-store',
      headers: { 'content-disposition': attachmentContentDisposition(found.metadata.filename), 'x-content-type-options': 'nosniff' },
    };
  } catch (error) {
    catalogue.audited('attachment', false, target);
    if (error instanceof AttachmentNotFoundError) return failed(new McpToolError('NOT_FOUND', 'the message has no attachment with that part id'));
    if (error instanceof AttachmentTooLargeError) {
      return failed(new McpToolError('ATTACHMENT_UNSUPPORTED', `the file is larger than this server hands out (${error.maxBytes} bytes)`));
    }
    const answer = mailboxFailure(error, 'attachmentFailed', 'attachment read failed');
    return failed(new McpToolError(answer.status === 404 ? 'NOT_FOUND' : 'MAILBOX_UNAVAILABLE', 'the attachment could not be read from its mailbox'));
  }
}

/**
 * Answer one request under /v1 for a caller already known. Returns undefined
 * for an address that is not this door's.
 */
export async function routeApi(
  req: IncomingMessage, url: URL, principal: Principal, store: StateStore, options: ApiOptions = {},
): Promise<WebResponse | undefined> {
  const path = url.pathname;
  if (!path.startsWith('/v1/')) return undefined;
  const name = path.slice('/v1/'.length);
  const env: Env = {
    principal, store, origin: options.origin, backend: options.backend, inFlight: options.inFlight, headers: req.headers,
    onRefresh: options.onRefresh, lang: options.lang,
  };
  const method = req.method ?? 'GET';

  if (name === 'events') {
    if (method !== 'GET') return failed(new McpToolError('INVALID_ARGUMENT', 'the live line is read with GET'));
    // One event when the stored mail changes, one when a poll finishes: that
    // something changed, never what. A hub that is full says so, and the
    // caller falls back to asking on a timer.
    const holder = `${principal.actor}|${options.origin ?? ''}`;
    if (!liveHub.hasRoom(holder)) {
      return { ...json(503, { ok: false, error: { code: 'ACTION_REFUSED', message: 'no room for another live stream' } }), cacheControl: 'no-store', headers: { 'retry-after': '120' } };
    }
    return {
      status: 200, body: '', contentType: 'text/event-stream; charset=utf-8', cacheControl: 'no-store, no-transform',
      headers: { 'x-accel-buffering': 'no' },
      stream: (channel) => {
        if (liveHub.attach(channel, holder)) return;
        try { channel.write('event: full\ndata: {}\n\n'); } catch { /* already gone */ }
        channel.close();
      },
    };
  }
  if (name === 'attachment') {
    if (method !== 'GET') return failed(new McpToolError('INVALID_ARGUMENT', 'an attachment is read with GET'));
    return attachment(url.searchParams, env);
  }
  if (!/^[a-z][a-z_]{1,60}$/.test(name)) return failed(new McpToolError('INVALID_ARGUMENT', 'there is no such address under /v1'));

  const operation = name === 'operations' ? 'list_operations' : name;
  const rule = standingOf(operation);
  let args: Record<string, unknown>;
  if (method === 'GET' || method === 'HEAD') {
    // Asking with GET changes nothing, so only what changes nothing answers to it.
    if (rule && rule.effect !== 'read') {
      return failed(new McpToolError('INVALID_ARGUMENT', `${operation} changes something: call it with POST and a JSON body`));
    }
    args = queryArgs(url.searchParams);
  } else if (method === 'POST') {
    // A browser's session is carried by a cookie, which another site's page could try to spend: a POST
    // that started anywhere but here is refused, whatever came with it. An agent's token is in a header
    // no other site can set, and is not held to this.
    if (principal.kind === 'owner' && principal.via === 'page' && crossSite(req)) {
      return failed(new McpToolError('ACTION_REFUSED', 'a request from another site is refused'));
    }
    // The owner's page sends letters with their files; an agent's call carries less (see MCP_SEND_ATTACHMENT_MAX_BYTES).
    const limit = principal.kind === 'owner' ? sendBodyLimit() : MCP_MAX_REQUEST_BODY_BYTES;
    try {
      const raw = await readBody(req, limit);
      const parsed: unknown = raw.trim() ? JSON.parse(raw) : {};
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new SyntaxError('not an object');
      args = parsed as Record<string, unknown>;
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        return { ...failed(new McpToolError('ATTACHMENT_UNSUPPORTED', `the request is larger than this address reads (${limit} bytes)`)), status: 413 };
      }
      return failed(new McpToolError('INVALID_ARGUMENT', 'the body must be one JSON object'));
    }
  } else {
    return { ...failed(new McpToolError('INVALID_ARGUMENT', 'use GET or POST')), status: 405, headers: { allow: 'GET, POST' } };
  }

  try {
    return ok(principal, await invoke(env, operation, args));
  } catch (error) {
    return failed(error);
  }
}
