/**
 * The page's one way to the server: the operations under /v1.
 *
 * Everything the page shows and everything it does is an operation of the
 * catalogue, called by name with a JSON object, exactly as an agent calls it.
 * So there is nothing the page can do that an agent could not be granted, and
 * nothing an agent does that this page cannot show.
 */

export class ApiError extends Error {
  constructor(readonly code: string, message: string, readonly status: number, readonly hint?: string) {
    super(message);
  }
}

/** Told when the server says this browser is nobody: the session ended, or was never there. */
let onSignedOut: (() => void) | undefined;
export function whenSignedOut(handler: () => void): void {
  onSignedOut = handler;
}

async function answer<T>(response: Response): Promise<T> {
  let body: { ok?: boolean; result?: T; error?: { code?: string; message?: string; hint?: string } } = {};
  try {
    body = await response.json();
  } catch {
    // No body this page reads: the status speaks.
  }
  if (response.ok && body.ok) return body.result as T;
  if (response.status === 401) onSignedOut?.();
  throw new ApiError(
    body.error?.code ?? (response.status === 429 ? 'RATE' : 'PROVIDER_ERROR'),
    body.error?.message ?? `the server answered ${response.status}`,
    response.status,
    body.error?.hint,
  );
}

/** How long a call may run before the page gives up on it: a poll or a mailbox read can be slow, but never forever. */
export const DEFAULT_TIMEOUT_MS = 30_000;

interface TimedSignal { signal: AbortSignal; timedOut: () => boolean; stop: () => void }

/** A signal that gives up after `timeoutMs`, alongside the caller's own (a superseded read). */
function timedSignal(external: AbortSignal | undefined, timeoutMs: number): TimedSignal {
  const control = new AbortController();
  let timedOut = false;
  let timer: number | undefined;
  const onAbort = (): void => control.abort(external?.reason);
  if (external) {
    if (external.aborted) control.abort(external.reason);
    else external.addEventListener('abort', onAbort, { once: true });
  }
  if (timeoutMs > 0) {
    timer = window.setTimeout(() => { timedOut = true; control.abort(); }, timeoutMs);
  }
  return {
    signal: control.signal,
    timedOut: () => timedOut,
    stop: () => {
      if (timer !== undefined) clearTimeout(timer);
      external?.removeEventListener('abort', onAbort);
    },
  };
}

/**
 * Run one operation. Throws ApiError with the server's own code when it does not work.
 * `options.timeoutMs` stretches the default for work that legitimately runs long (sending, asking).
 */
export async function call<T = unknown>(operation: string, args: Record<string, unknown> = {}, signal?: AbortSignal, options: { timeoutMs?: number } = {}): Promise<T> {
  const timed = timedSignal(signal, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(`/v1/${operation}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args), credentials: 'same-origin', signal: timed.signal,
    });
  } catch (error) {
    // Our own giving-up is the server not answering in time, said as OFFLINE; a caller's abort stays an abort.
    if (timed.timedOut()) throw new ApiError('OFFLINE', 'the server could not be reached', 0);
    if ((error as Error)?.name === 'AbortError') throw error;
    throw new ApiError('OFFLINE', 'the server could not be reached', 0);
  } finally {
    timed.stop();
  }
  return answer<T>(response);
}

export interface Session {
  claimed: boolean;
  signedIn: boolean;
  password: boolean;
  setupFinished: boolean;
  mode: string;
  version: string;
  build: string;
  boot: string;
}

export async function readSession(): Promise<Session> {
  const timed = timedSignal(undefined, DEFAULT_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch('/v1/session', { credentials: 'same-origin', cache: 'no-store', signal: timed.signal });
  } catch {
    throw new ApiError('OFFLINE', 'the server could not be reached', 0);
  } finally {
    timed.stop();
  }
  return answer<Session>(response);
}

/** One of the addresses that make or end the owner's session. */
export async function auth<T = unknown>(path: '' | '/signout' | '/claim' | '/password' | '/sessions/end-others', body: Record<string, unknown> = {}): Promise<T> {
  const timed = timedSignal(undefined, DEFAULT_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(`/auth${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), credentials: 'same-origin', signal: timed.signal,
    });
  } catch {
    throw new ApiError('OFFLINE', 'the server could not be reached', 0);
  } finally {
    timed.stop();
  }
  let parsed: { ok?: boolean; result?: T; error?: { code?: string; message?: string } } = {};
  try { parsed = await response.json(); } catch { /* the status speaks */ }
  if (response.ok && parsed.ok) return parsed.result as T;
  throw new ApiError(parsed.error?.code ?? 'ACTION_REFUSED', parsed.error?.message ?? `the server answered ${response.status}`, response.status);
}

/** Where one attachment is downloaded from. */
export function attachmentUrl(id: string, part: string): string {
  return `/v1/attachment?id=${encodeURIComponent(id)}&part=${encodeURIComponent(part)}`;
}
