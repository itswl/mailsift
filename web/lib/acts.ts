/**
 * What the owner does to a message, from wherever it is shown: each is one
 * operation, the same one an agent calls, followed by a word of what
 * happened and, where it can be taken back, the way to take it back.
 */
import { call } from './api.ts';
import { t } from './i18n.ts';
import type { Key } from './strings.ts';
import { pulse, refreshOverview, sayFailed, toast, type MailRow } from './state.ts';
import { tick, until } from './util.ts';

/** What names a message to the server: its key, or the live handle it was listed under. */
export const idOf = (row: { dedupKey: string }): string => row.dedupKey;

function changed(): void {
  pulse.value += 1;
  void refreshOverview().catch(() => undefined);
}

export async function setDone(row: MailRow, done: boolean, quiet = false): Promise<boolean> {
  try {
    await call('mark_handled', { messageId: idOf(row), handled: done });
    tick();
    changed();
    if (!quiet) {
      toast(t(done ? 'inbox.marked' : 'inbox.reopened'), {
        action: { label: t('do.undo'), run: () => { void setDone(row, !done, true); } },
      });
    }
    return true;
  } catch (error) {
    sayFailed(error);
    return false;
  }
}

/** Put off until a time (an ISO time with its offset), bring back now (`now`), or cancel the reminder (null). */
export async function putOff(row: MailRow, when: string | 'now' | null, quiet = false): Promise<boolean> {
  try {
    const previous = row.snoozedUntil;
    await call('snooze', { messageId: idOf(row), until: when });
    tick();
    changed();
    if (!quiet && when && when !== 'now') {
      toast(t('inbox.snoozed', { when: until(when) }), {
        // Back to what it was: the earlier reminder, or none at all (not "bring it back now", which is a reminder of its own).
        action: { label: t('do.undo'), run: () => { void putOff(row, previous && Date.parse(previous) > Date.now() ? previous : null, true); } },
      });
    }
    return true;
  } catch (error) {
    sayFailed(error);
    return false;
  }
}

export type MailAction = 'mark_read' | 'mark_unread' | 'star' | 'unstar' | 'archive' | 'inbox' | 'trash' | 'move' | 'spam' | 'not_spam';

/** What takes an action back, where one call does. */
const INVERSE: Partial<Record<MailAction, MailAction>> = {
  archive: 'inbox', trash: 'inbox', spam: 'not_spam', star: 'unstar', unstar: 'star', mark_read: 'mark_unread', mark_unread: 'mark_read',
};

export async function act(row: { dedupKey: string }, action: MailAction, destination?: string, quiet = false): Promise<Record<string, unknown> | undefined> {
  try {
    const result = await call<Record<string, unknown>>('manage_mail', {
      messageId: idOf(row), action, ...(destination ? { destination } : {}),
    });
    tick();
    changed();
    if (!quiet) {
      const inverse = INVERSE[action];
      // A message named by a live handle has moved: what takes it back is named by where it went.
      const again = typeof result['handle'] === 'string' ? { dedupKey: result['handle'] as string } : row;
      toast(t(`act.did.${action}` as Key, { folder: destination ?? '' }), inverse ? {
        action: { label: t('do.undo'), run: () => { void act(again, inverse, undefined, true); } },
      } : {});
    }
    return result;
  } catch (error) {
    sayFailed(error);
    return undefined;
  }
}

/** The same thing done to several at once: one call, and one line saying how it went. */
export async function actMany(
  ids: string[], what: { kind: 'done' | 'not_done' } | { kind: 'snooze'; until: string | 'now' | null } | { kind: 'mail'; action: MailAction; destination?: string },
): Promise<void> {
  if (!ids.length) return;
  try {
    const result = what.kind === 'mail'
      ? await call<Record<string, unknown>>('manage_mail', { messageIds: ids, action: what.action, ...(what.destination ? { destination: what.destination } : {}) })
      : what.kind === 'snooze'
        ? await call<Record<string, unknown>>('snooze', { messageIds: ids, until: what.until })
        : await call<Record<string, unknown>>('mark_handled', { messageIds: ids, handled: what.kind === 'done' });
    tick();
    changed();
    const failed = Number(result['failed'] ?? 0);
    toast(failed ? t('act.manyFailed', { n: failed }) : t('act.many', { n: Number(result['done'] ?? 0) + Number(result['pending'] ?? 0) }), failed ? { bad: true } : {});
  } catch (error) {
    sayFailed(error);
  }
}

/** The times "remind me" offers, each as an ISO time with this device's offset. */
export function laterChoices(now = new Date()): Array<{ key: Key; at: string }> {
  const iso = (at: Date): string => {
    const offset = -at.getTimezoneOffset();
    const sign = offset < 0 ? '-' : '+';
    const pad = (n: number): string => String(Math.abs(n)).padStart(2, '0');
    const local = new Date(at.getTime() + offset * 60_000).toISOString().slice(0, 19);
    return `${local}${sign}${pad(Math.trunc(offset / 60))}:${pad(offset % 60)}`;
  };
  const day = (plus: number, hour: number): Date => new Date(now.getFullYear(), now.getMonth(), now.getDate() + plus, hour, 0, 0);
  const choices: Array<{ key: Key; at: string }> = [{ key: 'later.hours', at: iso(new Date(now.getTime() + 3 * 3_600_000)) }];
  if (now.getHours() < 17) choices.push({ key: 'later.evening', at: iso(day(0, 19)) });
  choices.push({ key: 'later.tomorrow', at: iso(day(1, 9)) });
  // Next week is its Monday; on a Monday, the one after.
  const toMonday = ((8 - now.getDay()) % 7) || 7;
  choices.push({ key: 'later.week', at: iso(day(toMonday, 9)) });
  return choices;
}

/** A time picked in a datetime-local field, as an ISO time with this device's offset. */
export function localToIso(value: string): string | undefined {
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return undefined;
  const offset = -at.getTimezoneOffset();
  const sign = offset < 0 ? '-' : '+';
  const pad = (n: number): string => String(Math.abs(n)).padStart(2, '0');
  const local = new Date(at.getTime() + offset * 60_000).toISOString().slice(0, 19);
  return `${local}${sign}${pad(Math.trunc(offset / 60))}:${pad(offset % 60)}`;
}
