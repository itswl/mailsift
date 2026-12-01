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

/** Run one operation. Throws ApiError with the server's own code when it does not work. */
export async function call<T = any>(operation: string, args: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/v1/${operation}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args), credentials: 'same-origin', signal,
    });
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') throw error;
    throw new ApiError('OFFLINE', 'the server could not be reached', 0);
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
  let response: Response;
  try {
    response = await fetch('/v1/session', { credentials: 'same-origin', cache: 'no-store' });
  } catch {
    throw new ApiError('OFFLINE', 'the server could not be reached', 0);
  }
  return answer<Session>(response);
}

/** One of the addresses that make or end the owner's session. */
export async function auth<T = any>(path: '' | '/signout' | '/claim' | '/password' | '/sessions/end-others', body: Record<string, unknown> = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/auth${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), credentials: 'same-origin',
    });
  } catch {
    throw new ApiError('OFFLINE', 'the server could not be reached', 0);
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
