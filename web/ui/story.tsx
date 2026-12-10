/**
 * What was done, said in words: one line of the ledger as a phrase. Used by
 * the timeline, by the story under a message and by an agent's own page, so
 * no two places word the same act differently. What an agent did not do
 * alone is said as that: it asked, and the owner said yes or has not yet.
 */
import type { JSX } from 'preact';
import { t } from '../lib/i18n.ts';
import type { Key } from '../lib/strings.ts';
import { agentName, clock, stamp, when } from '../lib/util.ts';
import { Actor } from './kit.tsx';
import { askWords } from './mail.tsx';

export interface Entry {
  id: number; at: string; actor: string; op: string; outcome: 'done' | 'asked' | 'refused' | 'failed';
  key: string | null; account: string | null; target: string | null; detail: Record<string, unknown> | null; reason: string | null;
  proposalId: number | null; via: string | null;
  mail?: { subject: string | null; sender: string | null; senderName: string | null; importance: string | null };
}

const known = (key: string): boolean => t(key as Key) !== key;

/** The act itself, without who or to what: "archived", "handed to you". */
export function didWords(entry: Entry): string {
  const detail = entry.detail ?? {};
  const fill = (key: string, vars: Record<string, string | number> = {}): string => t(key as Key, vars);
  let key = `did.${entry.op}`;
  switch (entry.op) {
    case 'manage_mail': key = `did.manage_mail.${String(detail['action'] ?? '')}`; break;
    case 'send_mail': key = `did.send_mail.${String(detail['kind'] ?? 'new')}`; break;
    case 'mark_handled': if (detail['handled'] === false) key = 'did.mark_handled.back'; break;
    case 'snooze': key = detail['until'] === 'now' ? 'did.snooze.back' : detail['until'] === 'null' || detail['until'] === null ? 'did.snooze.cancel' : 'did.snooze'; break;
    case 'release_mail': if (detail['why'] && detail['why'] !== 'let_go' && detail['why'] !== 'owner') key = `did.release_mail.${String(detail['why'])}`; break;
    case 'decide_proposal': key = `did.decide_proposal.${String(detail['decision'] ?? 'approve')}`; break;
    case 'make_agent': if (detail['made'] === 'renewed') key = 'did.make_agent.renewed'; break;
    default: break;
  }
  const until = typeof detail['until'] === 'string' && !Number.isNaN(Date.parse(detail['until'])) ? `${when(detail['until'])} ${clock(detail['until'])}` : '';
  const words = known(key)
    ? fill(key, {
      folder: String(detail['folder'] ?? detail['destination'] ?? ''), when: until, agent: String(detail['agent'] ?? ''),
      name: String(entry.target ?? detail['name'] ?? ''),
    })
    : fill('did.other', { op: entry.op.replace(/_/g, ' ') });
  if (entry.outcome === 'done') return words;
  // What was wanted and not done is said as wanting: "asked to archive 6 messages".
  const many = typeof detail['messages'] === 'number' ? detail['messages'] as number : 0;
  const wanted = askWords({
    id: 0, agent: '', op: entry.op, title: entry.op.replace(/_/g, ' '), reason: '', createdAt: entry.at, expiresAt: entry.at,
    args: {
      ...detail, ...(many ? { messageIds: Array.from({ length: many }) } : {}),
      ...(detail['kind'] === 'reply' ? { replyTo: 'x' } : detail['kind'] === 'forward' ? { forward: 'x' } : {}),
    },
  });
  return fill(entry.outcome === 'asked' ? 'did.asked' : entry.outcome === 'refused' ? 'did.refused' : 'did.failed', { what: wanted });
}

/** What it was done to, when that is a message: who it is from and what it is about. */
export function aboutWords(entry: Entry): string {
  if (entry.mail) return [entry.mail.senderName || entry.mail.sender, entry.mail.subject].filter(Boolean).join(' · ');
  if (entry.op === 'manage_mail' && typeof entry.detail?.['messages'] === 'number') return t('ask.what.many', { n: entry.detail['messages'] }).trim();
  return '';
}

/** One line of a message's own story: who, what, when, and why in their words. */
export function StoryLine(props: { entry: Entry }): JSX.Element {
  const { entry } = props;
  return (
    <div class="story-line">
      <Actor actor={entry.actor} />
      <span class="grow wrap">
        {didWords(entry)}
        {entry.detail?.['approvedBy'] && <span class="ink-3"> · {t('did.approvedBy')}</span>}
        {entry.reason && <span class="why"> — {entry.reason}</span>}
      </span>
      <span class="when">{stamp(entry.at)}</span>
    </div>
  );
}

export { agentName };
