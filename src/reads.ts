/**
 * Three answers made from what is stored, in the shape the action layer
 * answers in (a status, a code, a body): the conversation around a message,
 * the digest that is waiting, and a check of every mailbox asked for by hand.
 * The operations of the same names (get_conversation, list_digest, refresh)
 * give them to whoever asks.
 */
import { nextDigestAt, renderDigest, type DigestItem } from './services/digest.js';
import type { MailRow, SentRow, StateStore } from './services/state.js';
import type { PollStats } from './services/watcher.js';
import { handleShaped } from './imap/mailbox.js';
import { resolveTarget } from './web-actions.js';
import { json, rateWindow, type WebResponse } from './web-http.js';

/**
 * Checks asked for by hand, per caller per minute.
 *
 * A poll opens every monitored IMAP connection, so a page left open, or an
 * agent in a loop, must not be able to turn a held-down button into a mailbox
 * hammer. A handful is plenty for someone waiting on a verification code.
 */
const REFRESHES_PER_MINUTE = 6;
export const allowManualRefresh = rateWindow(REFRESHES_PER_MINUTE);

/**
 * Run the poll a caller asked for.
 *
 * The answer carries the poller's own stats, so the caller can say how many
 * new messages it found. A poll reads mail and changes nothing in a mailbox.
 */
export async function runRefresh(
  client: string, onRefresh: (() => Promise<PollStats>) | undefined,
): Promise<WebResponse> {
  if (!onRefresh) return json(503, { ok: false, error: { code: 'refresh_unavailable', message: 'refresh is not available on this server' } });
  if (!allowManualRefresh(client)) {
    return { ...json(429, { ok: false, error: { code: 'refresh_rate_limited', message: 'refresh_rate_limited' } }), headers: { 'retry-after': '60' } };
  }
  try {
    return json(200, await onRefresh());
  } catch {
    return json(502, { ok: false, error: { code: 'refresh_failed', message: 'refresh_failed' } });
  }
}

/**
 * One of the owner's own messages as a conversation shows it: whom it went
 * to, its first words, and the stored text it opens to in place.
 */
export function sentView(sent: SentRow, at: string): Record<string, unknown> {
  return {
    direction: 'out', at, id: sent.id, account: sent.account, accountLabel: sent.accountLabel, subject: sent.subject,
    from: { name: sent.fromName ?? '', address: sent.fromAddr ?? sent.account },
    to: sent.to, cc: sent.cc, bcc: sent.bcc,
    // The first words, without the signature under the standard delimiter.
    excerpt: (sent.text.replace(/(^|\n)-- \n[\s\S]*$/, '').trim() || sent.text).replace(/\s+/g, ' ').trim().slice(0, 200),
    text: sent.text,
    attachments: { count: sent.attachmentCount, names: sent.attachmentNames },
  };
}

/**
 * The rest of a message's conversation, the owner's own messages in it
 * included: what the reader shows under the message. The conversation is the
 * store's: a live handle names the stored record of its message, if there is
 * one, and a message mailsift never stored has no conversation here.
 */
export function conversationOf(store: StateStore, key: string): WebResponse {
  if (!key) return json(400, { ok: false, error: { code: 'badRequest', message: 'key is required' } });
  let row: MailRow | undefined;
  if (handleShaped(key)) {
    const resolved = resolveTarget(store, key);
    if ('refused' in resolved && resolved.refused.status !== 409) return resolved.refused;
    row = 'target' in resolved ? resolved.target.row : undefined;
    if (!row) return json(200, { key, threadKey: null, count: 0, omitted: 0, between: 0, messages: [] });
  } else {
    row = store.getMail(key);
    if (!row) return json(404, { ok: false, error: { code: 'notFound', message: 'not found' } });
  }
  const { entries, omitted, between } = store.conversation(row);
  const current = row.dedupKey;
  return json(200, {
    key: current,
    threadKey: row.threadKey,
    count: entries.length,
    // Left out in all, and of those how many lie between this message and the next one shown.
    omitted,
    between,
    messages: entries.map((entry) => entry.direction === 'in'
      ? { ...entry.row, direction: 'in', at: entry.at, current: entry.row.dedupKey === current }
      : sentView(entry.sent, entry.at)),
  });
}

/** A sent digest stays in view for most of a day, then gives way to the next. */
const LAST_DIGEST_HOURS = 18;

function lastDigest(store: StateStore): { last?: { sentAt: string; count: number; items: Array<Record<string, unknown>> } } {
  const logged = store.lastDigestLog();
  if (!logged) return {};
  const age = Date.now() - Date.parse(logged.sentAt);
  if (!Number.isFinite(age) || age < 0 || age > LAST_DIGEST_HOURS * 3_600_000) return {};
  return { last: { sentAt: logged.sentAt, count: logged.items.length, items: logged.items } };
}

/**
 * What waits for the next digest. Each entry carries its key, so a line of
 * it opens that message; the rendered text is what the output that sends it
 * will show. The send time is worked out here, by the clock that sends it.
 */
export function digestView(store: StateStore): WebResponse {
  const items = store.peekDigestEntries()
    .map((entry) => ({ ...(entry.payload as DigestItem), key: entry.dedupKey }));
  const next = nextDigestAt(store);
  return json(200, {
    pending: items.length,
    preview: renderDigest(items),
    items,
    enabled: next !== null,
    nextAt: next?.toISOString() ?? null,
    // What went out last, for a morning's look after the queue is empty.
    ...lastDigest(store),
  });
}
