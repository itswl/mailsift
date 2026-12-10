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
  return (process.env.TRUSTED_PROXY ?? 'false').toLowerCase() === 'true';
}

// Default DNS resolution to IPv4 first to avoid unreachable IPv6 routes in
// dual-stack environments and Docker bridge networks without IPv6 egress.
try {
  setDefaultResultOrder('ipv4first');
} catch {
  // best effort across node environments
}
