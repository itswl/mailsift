/** Process-wide network defaults. Application configuration is stored in SQLite. */
import { setDefaultResultOrder } from 'node:dns';

/**
 * An integer setting read from the environment, or its fallback when the
 * value is not a finite number. A mistyped value (`5s`, `Infinity`) must
 * never silently become NaN/Infinity downstream — `Math.max(1, Number('abc'))`
 * is NaN, which once turned a worker count into polling nobody at all.
 * `min`/`max` clamp when given; the result is always an integer.
 */
export function intEnv(name: string, fallback: number, min?: number, max?: number): number {
  const raw = Number(process.env[name]);
  const value = Number.isFinite(raw) ? Math.floor(raw) : fallback;
  return Math.min(max ?? Number.POSITIVE_INFINITY, Math.max(min ?? Number.NEGATIVE_INFINITY, value));
}

/** A timeout in milliseconds from a seconds-valued setting, always finite and positive. */
export function timeoutMsEnv(name: string, fallbackSeconds: number): number {
  return intEnv(name, fallbackSeconds, 1, 3600) * 1000;
}

/**
 * Whether the deployment states a trusted reverse proxy stands in front, and
 * is responsible for stripping client-supplied forwarding headers. Only then
 * are X-Forwarded-* / Forwarded believed (see web-access.ts, listen.ts).
 */
export function trustedProxy(): boolean {
  return envIsTrue('TRUSTED_PROXY');
}

/**
 * The one place named settings are read from the environment. Settings land
 * in process.env by projection (services/settings-runtime.ts) and are read
 * where they are used, live; every such read goes through these helpers so
 * the blank/unset/garbage cases are decided once, here, instead of per call
 * site. The projection itself, bootstrap, and config's numbered-account
 * parsing (dynamic keys) are the only direct process.env users left.
 */

/** A setting strictly set to true: 'true' (any case, trimmed), nothing else. */
export function envIsTrue(name: string): boolean {
  return (process.env[name] ?? '').trim().toLowerCase() === 'true';
}

/**
 * A toggle that defaults on or off: unset means the fallback; 'false'/'0'/
 * 'no'/'off' and the empty string (a cleared secret's tombstone) mean off;
 * anything else means on.
 */
export function envFlag(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = raw.trim().toLowerCase();
  if (value === 'true' || value === '1' || value === 'yes' || value === 'on') return true;
  if (value === 'false' || value === '0' || value === 'no' || value === 'off' || value === '') return false;
  return fallback;
}

/** A setting's text, trimmed; the fallback when unset or blank. */
export function envText(name: string, fallback = ''): string {
  return process.env[name]?.trim() || fallback;
}

/** A setting's text, trimmed; undefined when unset or blank. */
export function envTextOpt(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

/** A setting exactly as stored: the fallback only when unset (blank stays blank). */
export function envRaw(name: string, fallback: string): string {
  return process.env[name] ?? fallback;
}

/** A setting as a comma-separated list, trimmed and without empties. */
export function envList(name: string): string[] {
  return (process.env[name] ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
}

// Default DNS resolution to IPv4 first to avoid unreachable IPv6 routes in
// dual-stack environments and Docker bridge networks without IPv6 egress.
try {
  setDefaultResultOrder('ipv4first');
} catch {
  // best effort across node environments
}
