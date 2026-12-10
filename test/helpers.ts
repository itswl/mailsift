import type { IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { agentPrincipal, owner, type Door, type Principal } from '../src/agents/principal.js';
import type { Grants } from '../src/agents/grants.js';
import type { MailMessage } from '../src/imap/message.js';
import type { Language } from '../src/lang.js';
import { errorBody, type McpErrorBody } from '../src/mcp-errors.js';
import type { Env } from '../src/ops/catalogue.js';
import { invoke } from '../src/ops/gate.js';
import type { PushOutcome, Sink } from '../src/services/sink.js';
import type { StateStore } from '../src/services/state.js';
import type { TriageResult } from '../src/services/triage.js';
import type { PollStats } from '../src/services/watcher.js';
import { defaultBackend, routeActions, withLink, type ActionContext, type WebBackend } from '../src/web-actions.js';
import { credentialMark, json, type WebResponse } from '../src/web-http.js';
import { routeMailbox } from '../src/web-mailbox.js';

export function makeMessage(overrides: Partial<MailMessage> = {}): MailMessage {
  return {
    account: 'me@qq.com',
    accountLabel: 'QQ-主号',
    provider: 'qq',
    folder: 'INBOX',
    inSpam: false,
    uid: 1,
    messageId: '<m1@example.com>',
    subject: '测试主题',
    fromAddr: 'sender@example.com',
    fromName: 'Sender',
    toAddrs: ['me@qq.com'],
    date: '2026-09-16T10:00:00.000Z',
    body: '正文内容',
    hasAttachments: false,
    listUnsubscribe: false,
    ...overrides,
  };
}

export function makeResult(overrides: Partial<TriageResult> = {}): TriageResult {
  return {
    importance: 'critical',
    score: 92,
    summary: 'Namecheap 通知域名 example.com 将于 9 月 20 日到期，需续费 ¥88 否则停止解析',
    reason: '域名到期',
    deadline: '2026-09-20',
    category: '账单续费',
    actionRequired: true,
    decidedBy: 'llm',
    ...overrides,
  };
}

export class RecordingSink implements Sink {
  readonly pushed: Array<[MailMessage, TriageResult]> = [];
  configured = true;
  constructor(private readonly outcome: PushOutcome = 'delivered') {}
  async push(message: MailMessage, result: TriageResult): Promise<PushOutcome> {
    this.pushed.push([message, result]);
    return this.outcome;
  }
}

// ---- A request, as the doors and the action layer read one ----

export interface RequestOptions {
  method?: string;
  url?: string;
  headers?: Record<string, string>;
  /** Sent as it is when a string, as JSON otherwise. */
  body?: unknown;
}

/** Nothing of a request but what a handler reads: the method, the address, the headers and the body. */
export function makeRequest(options: RequestOptions = {}): IncomingMessage {
  const payload = options.body === undefined ? '' : typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
  return Object.assign(Readable.from(payload ? [Buffer.from(payload)] : []), {
    method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
    url: options.url ?? '/',
    headers: options.headers ?? {},
  }) as unknown as IncomingMessage;
}

export const localUrl = (path: string): URL => new URL(path, 'http://127.0.0.1:8410');

/** The JSON of an answer, or nothing when it is not JSON. */
export function jsonOf(answer: WebResponse): Record<string, unknown> {
  try {
    return JSON.parse(String(answer.body)) as Record<string, unknown>;
  } catch {
    return {};
  }
}


// ---- The action layer, called as the old page called it ----

/** The credentials the old page told its two sessions apart by; a mark of one ties a device's notifications to it. */
export const READ_CREDENTIAL = 'read-token';
export const WRITE_CREDENTIAL = 'write-token';

export interface ActionCall extends RequestOptions {
  /** The session the action layer is told the caller holds. A write session may act on mail and send it. */
  as?: 'read' | 'write';
  /**
   * Whether the caller may keep the queue's books (done, later, another
   * device's notifications). A write session's by default; given true with a
   * read session, it is the one credential of a server that has no other.
   */
  mayMark?: boolean;
  backend?: Partial<WebBackend>;
  /** Whom the rate limits and the audit are kept against. */
  client?: string;
  lang?: Language;
  credential?: string;
  /** The request already made, for a test that needs more of one than its method and body (a socket to drop). */
  request?: IncomingMessage;
}

let actionClient = 0;

/**
 * One call of the action layer (web-actions.ts, web-mailbox.ts) by the path
 * its handler answers to, with a context built as the page built one. Who the
 * caller is has been settled before this layer runs, by the site and the
 * gate, so a test says here what was settled: the session, and whether it
 * may mark. Each call is its own client unless one is named, so one test's
 * rate budget never reaches another.
 */
export async function callAction(
  store: StateStore, path: string, options: ActionCall = {},
): Promise<{ answer: WebResponse; json: Record<string, unknown> }> {
  actionClient += 1;
  const session = options.as ?? 'write';
  // Work that outlasts a request opens a handle of its own. Here that is the
  // same database, behind a view whose close() closes nothing.
  const late = (): StateStore => Object.create(store, { close: { value: () => undefined } }) as StateStore;
  const ctx: ActionContext = {
    session,
    backend: { ...defaultBackend, openStore: late, ...(options.backend ?? {}) },
    lang: options.lang ?? 'en',
    client: options.client ?? `action-client-${actionClient}`,
    decorate: withLink,
    mayMark: options.mayMark ?? session === 'write',
    credential: options.credential ?? credentialMark(session === 'write' ? WRITE_CREDENTIAL : READ_CREDENTIAL),
  };
  const url = localUrl(path);
  const req = options.request ?? makeRequest({ ...options, url: path });
  const answer = (await routeActions(req, url, store, ctx)) ?? (await routeMailbox(req, url, store, ctx))
    ?? json(404, { error: 'not found' });
  return { answer, json: jsonOf(answer) };
}

// ---- The gate, called as a door calls it ----

export interface EnvOptions {
  backend?: Partial<WebBackend>;
  onRefresh?: () => Promise<PollStats>;
  headers?: Record<string, string>;
  origin?: string;
  lang?: Language;
  via?: Door;
}

function envFor(principal: Principal, store: StateStore, options: EnvOptions): Env {
  return {
    principal, store,
    ...(options.backend ? { backend: options.backend } : {}),
    ...(options.onRefresh ? { onRefresh: options.onRefresh } : {}),
    ...(options.headers ? { headers: options.headers } : {}),
    ...(options.origin ? { origin: options.origin } : {}),
    ...(options.lang ? { lang: options.lang } : {}),
  };
}

/** What one call's catalogue is built from, for the owner at the page. */
export function ownerEnv(store: StateStore, options: EnvOptions = {}): Env {
  return envFor(owner(options.via ?? 'page'), store, options);
}

/** The same for an agent, named and granted as given. */
export function agentEnv(store: StateStore, name: string, grants: Grants, options: EnvOptions = {}): Env {
  return envFor(agentPrincipal(name, grants, options.via ?? 'mcp'), store, options);
}

/** One operation run through the gate as the owner; its answer, which for an operation is always an object. */
export async function asOwner(
  store: StateStore, name: string, args: Record<string, unknown> = {}, options: EnvOptions = {},
): Promise<Record<string, unknown>> {
  return (await invoke(ownerEnv(store, options), name, args)) as Record<string, unknown>;
}

/** One operation run through the gate as an agent. */
export async function asAgent(
  store: StateStore, agent: { name: string; grants: Grants }, name: string, args: Record<string, unknown> = {}, options: EnvOptions = {},
): Promise<Record<string, unknown>> {
  return (await invoke(agentEnv(store, agent.name, agent.grants, options), name, args)) as Record<string, unknown>;
}

/** The typed body a call was refused with. A call that was not refused fails the test that expected it to be. */
export async function refusalOf(call: Promise<unknown>): Promise<McpErrorBody> {
  let answered: unknown;
  try {
    answered = await call;
  } catch (error) {
    return errorBody(error);
  }
  throw new Error(`expected a refusal, and the call answered ${JSON.stringify(answered)?.slice(0, 200)}`);
}
