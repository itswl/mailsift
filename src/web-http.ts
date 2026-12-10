/**
 * The small HTTP vocabulary the web view's routes share.
 *
 * Routes return a response object instead of writing to the socket, so the
 * whole surface can be exercised in tests without one. This file holds that
 * object, the request-body readers and the two checks every route that
 * changes something makes first: who is asking, and from where.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { envRaw } from './env.js';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { metrics } from './metrics.js';
import type { LiveChannel } from './web-live.js';

export interface WebResponse {
  status: number;
  body: string | Buffer;
  /**
   * The structured body, when the response was built by `json()`: the same
   * value `body` serializes. Internal callers that answer one door from
   * another's response (the catalogue from the page's, /auth from the
   * settings API's) read this instead of parsing the serialization back.
   */
  value?: unknown;
  contentType: string;
  /** Set-Cookie value, when a request establishes or ends a session. */
  cookie?: string;
  /** Further Set-Cookie values, for an answer that ends more than one session. */
  extraCookies?: string[];
  cacheControl?: string;
  headers?: Record<string, string>;
  /**
   * A response that stays open. The server writes the head, hands over a
   * channel and does not end the response; the body above is ignored.
   */
  stream?: (channel: LiveChannel) => void;
}

export const json = (status: number, value: unknown): WebResponse => ({
  status,
  body: JSON.stringify(value),
  value,
  contentType: 'application/json; charset=utf-8',
});

/**
 * A request made by mailsift itself, in the shape the routes read: a method,
 * a path, a JSON body and the headers it is given. This is the one place
 * such a request is assembled — the settings operations call the page's
 * routes, and the page's routes answer MCP operations — so each check and
 * each save keeps one implementation. It carries no session and no socket:
 * a caller is admitted by what its credential earned, never by this shape.
 */
export function syntheticRequest(
  path: string, body: unknown, headers: IncomingHttpHeaders = {}, method?: string,
): IncomingMessage {
  return Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    url: path,
    headers: { 'content-type': 'application/json', ...headers },
  }) as unknown as IncomingMessage;
}

/**
 * What a request may do.
 *
 * `read` sees everything the triage stored and can read a message live.
 * `write` can also change a mailbox, send mail and correct a judgement. Which
 * one a browser gets is decided by the token it signed in with, so the split
 * MCP already makes between its two credentials holds here too: nobody gains
 * the power to act on mail by holding the read token.
 */
export type Session = 'none' | 'read' | 'write';


const digest = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest();

/**
 * Constant-time comparison of a configured secret with what was presented.
 *
 * The digests are compared, not the values: they are always the same length,
 * so nothing about the secret's length is learned and no input, however it is
 * encoded, can make the comparison throw.
 */
export function secretEquals(expected: string, presented: string): boolean {
  return timingSafeEqual(digest(expected), digest(presented));
}

/** Whether a presented token is the expected one; with none configured, everything is. */
/**
 * A name for a credential that is not the credential.
 *
 * Stored next to what a session leaves behind (a notification subscription),
 * so that rotating the token can end those too, without the token itself ever
 * being written to the database.
 */
export function credentialMark(token: string): string {
  return token ? createHash('sha256').update(`mailsift-credential:${token}`, 'utf8').digest('hex').slice(0, 24) : '';
}

/**
 * Whether a request reached this server under a name that is this machine's.
 *
 * Asked only when no token is configured, which the server allows only while
 * it listens on loopback. That is still reachable from a browser: a page on
 * any site can point a host name of its own at 127.0.0.1 and then read the
 * answers as its own origin. Such a request arrives carrying that site's name
 * in Host, so answering only to loopback names shuts it out. A proxy on the
 * same machine that forwards its public name is listed in MCP_ALLOWED_HOSTS.
 */
export function localHost(header: string | undefined, allowed = envRaw('MCP_ALLOWED_HOSTS', '')): boolean {
  // HTTP/1.1 requires Host and every browser sends it; without one this is not a browser.
  if (!header) return true;
  const raw = header.trim().toLowerCase();
  const name = raw.startsWith('[') ? raw.slice(0, raw.indexOf(']') + 1) : raw.replace(/:\d+$/, '');
  if (name === 'localhost' || name.endsWith('.localhost') || name === '[::1]' || /^127(\.\d{1,3}){3}$/.test(name)) return true;
  return allowed.split(',').map((entry) => entry.trim().toLowerCase()).filter(Boolean).includes(name);
}

/**
 * Whether the browser is loading this address as part of another document:
 * an image, a stylesheet, a frame. Nothing under /api is any of those, but a
 * message shown with its remote images may name this server as one, and the
 * request would carry the reader's session.
 */
export function embedded(req: IncomingMessage): boolean {
  const dest = String(req.headers['sec-fetch-dest'] ?? '').toLowerCase();
  return dest !== '' && dest !== 'empty' && dest !== 'document';
}

export function readCookie(header: string | undefined, name: string): string {
  for (const part of (header ?? '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key !== name) continue;
    try {
      return decodeURIComponent(rest.join('='));
    } catch {
      // A cookie cut off mid-escape is no credential; it must not be a 500 either.
      return '';
    }
  }
  return '';
}

/** The credential a request carries in its Authorization header, if any. */
export function bearerToken(req: IncomingMessage): string {
  const header = req.headers.authorization;
  return header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
}

/**
 * Whether a request that changes something was started by another site.
 *
 * The session cookie is SameSite=Lax, which already keeps it off a cross-site
 * POST. This is the second lock: a browser says where a request came from in
 * Sec-Fetch-Site, and older ones in Origin. A client that sends neither is
 * not a browser being steered by a page, and still has to present the token.
 */
export function crossSite(req: IncomingMessage): boolean {
  const site = String(req.headers['sec-fetch-site'] ?? '').toLowerCase();
  if (site) return site !== 'same-origin' && site !== 'none';
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (!origin || !host) return false;
  try {
    return new URL(origin).host !== host;
  } catch {
    return true;
  }
}

/** A body over the limit it was read with. */
export class BodyTooLargeError extends Error {
  override name = 'BodyTooLargeError';
  constructor(readonly limit: number) {
    super('request body too large');
  }
}

/** Read a bounded request body; anything larger is refused outright. */
export async function readBody(req: IncomingMessage, limit = 4096): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > limit) throw new BodyTooLargeError(limit);
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const objectOf = (raw: string): Record<string, unknown> | undefined => {
  const parsed: unknown = JSON.parse(raw);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
};

/** A JSON object body, or undefined when it is absent, oversized or not an object. */
export async function readJson(req: IncomingMessage, limit = 16 * 1024): Promise<Record<string, unknown> | undefined> {
  try {
    return objectOf(await readBody(req, limit));
  } catch {
    return undefined;
  }
}

/**
 * As readJson, for a route that answers a body too large differently from
 * one that is malformed: a letter with too much attached is told the limit.
 */
export async function readJsonOrSize(
  req: IncomingMessage, limit: number,
): Promise<{ body: Record<string, unknown> | undefined; tooLarge: boolean }> {
  try {
    return { body: objectOf(await readBody(req, limit)), tooLarge: false };
  } catch (error) {
    return { body: undefined, tooLarge: error instanceof BodyTooLargeError };
  }
}

export type RateWindow = ((client: string, now?: number) => boolean) & {
  giveBack: (client: string) => void;
  size: () => number;
  clear: () => void;
};

/**
 * A per-client budget over a one-minute window — the one limiter in the
 * server (the request budgets in http-support.ts are built on it too).
 * giveBack returns one use to a client, for a request that turned out to cost
 * nothing the budget is for. The limit may be a function, for budgets read
 * from the environment at each knock.
 */
export function rateWindow(perMinute: number | (() => number), maxEntries = 2_000): RateWindow {
  const limit = (): number => typeof perMinute === 'function' ? perMinute() : perMinute;
  const windows = new Map<string, { startedAt: number; count: number }>();
  const take = (client: string, now = Date.now()): boolean => {
    const current = windows.get(client);
    if (!current || now - current.startedAt >= 60_000) {
      // Bound the table: a spread of client fingerprints must not grow it
      // forever. The oldest windows go first; clearing all of them would hand
      // every client its full budget back at once.
      while (windows.size >= maxEntries) {
        const oldest = windows.keys().next().value;
        if (oldest === undefined) break;
        windows.delete(oldest);
      }
      windows.set(client, { startedAt: now, count: 1 });
      return true;
    }
    if (current.count >= limit()) return false;
    current.count += 1;
    return true;
  };
  return Object.assign(take, {
    giveBack: (client: string): void => {
      const current = windows.get(client);
      if (current && current.count > 0) current.count -= 1;
    },
    size: (): number => windows.size,
    clear: (): void => windows.clear(),
  });
}

const TIMED_OUT = Symbol('timed out');
export type TimedOut = typeof TIMED_OUT;
export const timedOut = (value: unknown): value is TimedOut => value === TIMED_OUT;

/** Settle with the work or with a marker, whichever comes first; the work is not cancelled. */
export function within<T>(work: Promise<T>, ms: number, op = 'unknown'): Promise<T | TimedOut> {
  // Counted when the timeout wins: the work still runs to its end behind the
  // answer (it is not cancelled), and how often that happens — per operation,
  // named by the caller — is exactly what an operator needs to know before
  // raising budgets.
  return Promise.race([
    work,
    new Promise<TimedOut>((resolve) => setTimeout(() => {
      metrics.addCounter('mailsift.within.timeouts', 1, { op });
      resolve(TIMED_OUT);
    }, ms).unref()),
  ]);
}

export const text = (value: unknown, max = 2000): string =>
  (typeof value === 'string' ? value : '').slice(0, max);

export const textList = (value: unknown, maxItems = 60, maxLength = 1000): string[] =>
  (Array.isArray(value) ? value : [])
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim().slice(0, maxLength))
    .filter(Boolean)
    .slice(0, maxItems);
