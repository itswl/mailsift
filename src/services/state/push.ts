/** Browser push subscriptions.
 *
 * One group's slice of the old StateStore (services/state.ts); the facade
 * there delegates to this class, and sibling groups are reached through
 * `this.store.<group>`.
 */
import { now, toPushSubscription, MAX_PUSH_SUBSCRIPTIONS } from './shared.js';
import type { DatabaseSync } from './shared.js';
import type { PushSubscriptionRow } from './types.js';
import type { StateStore } from '../state.js';

export class PushStore {
  constructor(private readonly db: DatabaseSync, private readonly store: StateStore) {}

  /**
   * Remember a browser that asked to be notified.
   *
   * Saving the same endpoint again updates what it wants and clears its
   * failure count, keeping the day it first subscribed. At the cap a new
   * endpoint is refused and false is returned: dropping the oldest instead
   * would let anyone who can subscribe push every real device out.
   */
  savePushSubscription(input: {
    endpoint: string; p256dh: string; auth: string; level: 'critical' | 'warning'; codes: boolean; lang: string;
    label?: string; origin?: string; credential?: string;
  }): boolean {
    const endpoint = input.endpoint.slice(0, 2048);
    const known = this.db.prepare('SELECT 1 FROM push_subscriptions WHERE endpoint = ?').get(endpoint) !== undefined;
    if (!known) {
      const held = this.db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions').get() as Record<string, unknown>;
      if (Number(held['n'] ?? 0) >= MAX_PUSH_SUBSCRIPTIONS) return false;
    }
    this.db.prepare(
      `INSERT INTO push_subscriptions (endpoint, p256dh, auth, level, codes, lang, label, origin, created_at, failures, credential)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
       ON CONFLICT(endpoint) DO UPDATE SET
         p256dh = excluded.p256dh, auth = excluded.auth, level = excluded.level, codes = excluded.codes,
         lang = excluded.lang, label = excluded.label, origin = excluded.origin, failures = 0,
         credential = excluded.credential`,
    ).run(
      endpoint, input.p256dh.slice(0, 200), input.auth.slice(0, 100),
      input.level === 'critical' ? 'critical' : 'warning', input.codes ? 1 : 0, input.lang.slice(0, 16),
      input.label?.slice(0, 80) ?? null, input.origin?.slice(0, 200) ?? null, now(),
      (input.credential ?? '').slice(0, 64),
    );
    return true;
  }

  /**
   * End every subscription made under a credential that is no longer one of
   * this server's. Returns how many were ended.
   */
  prunePushSubscriptions(validCredentials: string[]): number {
    const valid = validCredentials.length ? validCredentials : [''];
    const marks = valid.map(() => '?').join(', ');
    return Number(
      this.db.prepare(`DELETE FROM push_subscriptions WHERE credential NOT IN (${marks})`).run(...valid).changes,
    );
  }

  getPushSubscription(endpoint: string): PushSubscriptionRow | undefined {
    const row = this.db.prepare('SELECT * FROM push_subscriptions WHERE endpoint = ?').get(endpoint) as
      | Record<string, unknown>
      | undefined;
    return row ? toPushSubscription(row) : undefined;
  }

  listPushSubscriptions(): PushSubscriptionRow[] {
    return (
      this.db.prepare('SELECT * FROM push_subscriptions ORDER BY created_at, rowid').all() as Array<Record<string, unknown>>
    ).map(toPushSubscription);
  }

  deletePushSubscription(endpoint: string): boolean {
    return Number(this.db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(endpoint).changes) > 0;
  }

  /** A name the owner will know a device by; null leaves it unnamed. */
  renamePushSubscription(endpoint: string, label: string | null): boolean {
    return Number(this.db.prepare('UPDATE push_subscriptions SET label = ? WHERE endpoint = ?').run(label, endpoint).changes) > 0;
  }

  /**
   * Note how a delivery went, and say how many have now failed in a row.
   *
   * A success clears the count. The caller decides when the count means the
   * subscription is dead; an endpoint that is not stored reports zero.
   */
  recordPushResult(endpoint: string, ok: boolean): number {
    if (ok) {
      this.db.prepare('UPDATE push_subscriptions SET last_ok_at = ?, failures = 0 WHERE endpoint = ?').run(now(), endpoint);
      return 0;
    }
    this.db.prepare('UPDATE push_subscriptions SET failures = failures + 1 WHERE endpoint = ?').run(endpoint);
    const row = this.db.prepare('SELECT failures FROM push_subscriptions WHERE endpoint = ?').get(endpoint) as
      | Record<string, unknown>
      | undefined;
    return Number(row?.['failures'] ?? 0);
  }
}
