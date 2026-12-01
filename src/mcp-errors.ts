/**
 * Typed errors for every door: MCP, the HTTP API, the command line, the page.
 *
 * A failure reaches a model as text, and "mail account not found" tells it
 * nothing about what to do next: it cannot tell a wrong argument it should fix
 * from a mailbox that is down, so it retries the same call or gives up. Every
 * failure here carries a stable `code` the caller can branch on and a `hint`
 * naming the next move.
 *
 * Tools answer with `isError` and the body as JSON, which is the shape the
 * protocol has for a failure a model is meant to read. Resources have no such
 * shape, so the same body travels in a JSON-RPC error's `data`.
 */
import { ProtocolError, ProtocolErrorCode, type CallToolResult } from '@modelcontextprotocol/server';
import { ConfigError } from './config.js';
import { redactSecrets } from './logger.js';

export const MCP_ERROR_CODES = [
  'NOT_FOUND',
  'ACCOUNT_UNKNOWN',
  'INVALID_ARGUMENT',
  'MAILBOX_UNAVAILABLE',
  'ATTACHMENT_UNSUPPORTED',
  'ACTION_REFUSED',
  'WRITE_DISABLED',
  'NOT_GRANTED',
  'OWNER_ONLY',
  'SERVER_MISCONFIGURED',
  'PROVIDER_ERROR',
] as const;

export type McpErrorCode = (typeof MCP_ERROR_CODES)[number];

/** What a caller should do next. Shown to the model, so each one names an action. */
const HINTS: Record<McpErrorCode, string | undefined> = {
  NOT_FOUND:
    'The id is unknown to mailsift. Call list_mail or search_mail to get a current Message-ID.',
  ACCOUNT_UNKNOWN: 'Call list_accounts for the exact addresses this deployment monitors.',
  INVALID_ARGUMENT: 'Check the argument against the tool schema and call it again.',
  MAILBOX_UNAVAILABLE:
    'The mailbox could not be read just now. Call health to see whether that account is failing; stored records stay available meanwhile.',
  ATTACHMENT_UNSUPPORTED:
    'Skipped by the size or type limit. list_attachments shows each file with its type and size.',
  ACTION_REFUSED: 'The action or destination is not allowed. Read the manage_mail schema for the permitted set.',
  WRITE_DISABLED: 'This server does not allow it as it is set up (sending turned off in its settings, say). Only the owner can change that, in the page; do not try another way round.',
  NOT_GRANTED:
    'You are not granted this. whoami lists what you are granted and on which rung; only the owner can change it, in the page under Agents.',
  OWNER_ONLY:
    'This is the owner\'s alone, whatever an agent is granted: who the agents are, what each may do, and what belongs to the owner\'s own browser.',
  SERVER_MISCONFIGURED:
    'mailsift cannot read its own settings, so no mailbox can be reached. This needs a person, not another call.',
  PROVIDER_ERROR: undefined,
};

export interface McpErrorBody {
  code: McpErrorCode;
  message: string;
  hint?: string;
}

export class McpToolError extends Error {
  override readonly name = 'McpToolError';
  readonly code: McpErrorCode;
  readonly hint: string | undefined;

  constructor(code: McpErrorCode, message?: string, hint?: string) {
    super(message ?? code);
    this.code = code;
    this.hint = hint ?? HINTS[code];
  }

  toBody(): McpErrorBody {
    const body: McpErrorBody = { code: this.code, message: redactSecrets(this.message) };
    if (this.hint !== undefined) body.hint = this.hint;
    return body;
  }
}

function isMcpToolError(error: unknown): error is McpToolError {
  return error instanceof McpToolError;
}

/**
 * An unknown throw is never passed on as it is: it may carry a credential from
 * an IMAP or HTTP client, and its internals are no use to the caller anyway.
 */
function bodyFor(error: unknown): McpErrorBody {
  if (isMcpToolError(error)) return error.toBody();
  // A broken saved configuration is the server's fault, not the caller's, and retrying cannot fix it.
  if (error instanceof ConfigError) return new McpToolError('SERVER_MISCONFIGURED', error.message).toBody();
  if (error instanceof ProtocolError && typeof (error.data as McpErrorBody | undefined)?.code === 'string') {
    return error.data as McpErrorBody;
  }
  return { code: 'PROVIDER_ERROR', message: 'The mailbox or a stored record could not be read.' };
}

/** The reply a failing tool returns: the structured body, then one line a person can read. */
export function toToolError(error: unknown): CallToolResult {
  const body = bodyFor(error);
  return {
    isError: true,
    content: [
      { type: 'text', text: JSON.stringify(body, null, 2) },
      { type: 'text', text: `${body.code}: ${body.message}` },
    ],
  };
}

/** The body of a failure, for a door that writes it its own way (the HTTP API, the command line). */
export function errorBody(error: unknown): McpErrorBody {
  return bodyFor(error);
}

/** The HTTP status that goes with a failure: what a client that reads no body still understands. */
export function statusOf(code: McpErrorCode): number {
  switch (code) {
    case 'NOT_FOUND': case 'ACCOUNT_UNKNOWN': return 404;
    case 'INVALID_ARGUMENT': return 400;
    case 'NOT_GRANTED': case 'OWNER_ONLY': case 'WRITE_DISABLED': return 403;
    case 'ACTION_REFUSED': return 409;
    case 'ATTACHMENT_UNSUPPORTED': return 413;
    case 'MAILBOX_UNAVAILABLE': return 503;
    case 'SERVER_MISCONFIGURED': return 500;
    default: return 502;
  }
}

/** The same body for a resource read, where the protocol only has JSON-RPC errors. */
export function toResourceError(error: unknown): ProtocolError {
  if (error instanceof ProtocolError) return error;
  const body = bodyFor(error);
  // What was asked for cannot be had (an unknown id, a file over the limit): the caller's to change, not a fault here.
  const rpcCode =
    body.code === 'NOT_FOUND' || body.code === 'INVALID_ARGUMENT' || body.code === 'ACCOUNT_UNKNOWN'
      || body.code === 'ATTACHMENT_UNSUPPORTED'
      ? ProtocolErrorCode.InvalidParams
      : ProtocolErrorCode.InternalError;
  return new ProtocolError(rpcCode, `${body.code}: ${body.message}`, body);
}
