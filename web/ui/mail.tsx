/**
 * A message as a list shows it, what an agent asks to do with one, and the
 * sheet that puts one off until later. Used by the inbox, the mail list and
 * the pages about agents, so a message looks and behaves the same wherever
 * it turns up.
 */
import type { JSX } from 'preact';
import { useRef, useState } from 'preact/hooks';
import { act, laterChoices, localToIso, putOff, setDone } from '../lib/acts.ts';
import { call } from '../lib/api.ts';
import { count, t, word } from '../lib/i18n.ts';
import type { Key } from '../lib/strings.ts';
import { pulse, refreshOverview, sayFailed, toast, type MailRow, type Proposal } from '../lib/state.ts';
import { agentName, clock, isCoarse, tick, until, when } from '../lib/util.ts';
import { Icon } from './icons.tsx';
import { Actor, Do, Ring, Sheet } from './kit.tsx';

/** A deadline as a row says it: "due tomorrow", or overdue. */
export function dueWords(deadline: string | null | undefined): { text: string; late: boolean } | undefined {
  if (!deadline) return undefined;
  const at = Date.parse(deadline);
  // What the model wrote when it is not a date ("10 minutes", "end of week"): said as a deadline, as written.
  if (!Number.isFinite(at)) return { text: `${t('read.deadline')} ${deadline}`, late: false };
  const days = Math.round((at - Date.now()) / 86_400_000);
  if (at < Date.now() && days < 0) return { text: t('mail.overdue'), late: true };
  return { text: t('mail.due', { when: when(deadline) }), late: days <= 0 };
}

const senderOf = (row: { senderName: string | null; sender: string | null }): string => row.senderName || row.sender || t('who.unknown');

export interface RowProps {
  row: MailRow;
  current?: boolean;
  onOpen: (row: MailRow) => void;
  /** Whether the ring ticks it off: in the queue, and for mail that was judged. */
  ring?: boolean;
  /** Being picked with others: the ring's place holds a mark instead. */
  picking?: boolean;
  picked?: boolean;
  onPick?: (row: MailRow) => void;
  onLater?: (row: MailRow) => void;
}

/** One message in a list. On a phone a swipe to the right ticks it off, and one to the left puts it off. */
export function Row(props: RowProps): JSX.Element {
  const { row } = props;
  const now = Date.now();
  const handed = Boolean(row.handedAt) && !row.handledAt;
  const taken = row.takenBy && row.takenUntil && Date.parse(row.takenUntil) > now ? row.takenBy : null;
  const held = !taken && !handed && row.notifyAt && Date.parse(row.notifyAt) > now ? row.notifyAt : null;
  const due = dueWords(row.deadline);
  const files = row.attachmentManifest?.items.filter((item) => !item.inline).length ?? 0;
  const done = Boolean(row.handledAt);
  const level = row.importance === 'critical' || row.importance === 'warning' ? row.importance : '';

  // Swipes, for a thumb: only sideways, only past a threshold, and never while picking.
  const start = useRef<{ x: number; y: number; id: number } | null>(null);
  const body = useRef<HTMLDivElement>(null);
  const swipe = isCoarse() && props.ring && !props.picking;
  const move = (dx: number): void => {
    if (body.current) body.current.style.transform = dx ? `translateX(${dx}px)` : '';
  };
  const onDown = (event: PointerEvent): void => {
    if (!swipe || event.pointerType === 'mouse') return;
    start.current = { x: event.clientX, y: event.clientY, id: event.pointerId };
  };
  const onMove = (event: PointerEvent): void => {
    const from = start.current;
    if (!from || from.id !== event.pointerId) return;
    const dx = event.clientX - from.x;
    const dy = event.clientY - from.y;
    if (Math.abs(dy) > 14 && Math.abs(dy) > Math.abs(dx)) { start.current = null; move(0); return; }
    if (Math.abs(dx) > 12) move(Math.max(-120, Math.min(120, dx)) * 0.8);
  };
  const onUp = (event: PointerEvent): void => {
    const from = start.current;
    start.current = null;
    if (!from) return;
    const dx = event.clientX - from.x;
    move(0);
    if (dx > 88) void setDone(row, !done);
    else if (dx < -88 && props.onLater && !done) props.onLater(row);
    if (Math.abs(dx) > 12) swallow.current = true;
  };
  const swallow = useRef(false);

  return (
    <div
      class={`mail-row${done ? ' handled' : ''}`} role="button" tabIndex={0} aria-current={props.current ? 'true' : undefined}
      data-key={row.dedupKey}
      onClick={() => {
        if (swallow.current) { swallow.current = false; return; }
        if (props.picking) props.onPick?.(row); else props.onOpen(row);
      }}
      onKeyDown={(event) => { if (event.key === 'Enter') props.onOpen(row); }}
      onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={() => { start.current = null; move(0); }}
    >
      {(handed || level) && <span class={`rail-mark ${handed ? 'handed' : level}`} />}
      {props.picking
        ? <span class={`ring${props.picked ? ' done' : ''}`} aria-hidden="true"><Icon name="check" /></span>
        : props.ring
          ? <Ring level={row.importance} done={done} label={t(done ? 'act.notDone' : 'act.done')} onClick={() => { void setDone(row, !done); }} />
          : <span style="width:2px" />}
      <div class="grow" ref={body} style="transition:transform .12s">
        <div class="mail-who">
          <span class="clip">{senderOf(row)}</span>
          <span class="when">{when(row.mailDate ?? row.createdAt)}</span>
        </div>
        {handed && row.handedReason && (
          <div class="said"><span class="who">{agentName(row.handedBy)}</span><span class="clip2 wrap">{row.handedReason}</span></div>
        )}
        <div class={`mail-what ${handed ? 'clip' : 'clip2'} wrap`}>{row.summary || row.subject || ''}</div>
        <div class="mail-meta">
          {level && <span class={level === 'critical' ? 'danger t-strong' : 'warn t-strong'}><span class="sr">{t('mail.filter.level')}: </span>{word('level', level)}</span>}
          {row.category && <span class={level ? 'sep' : ''}>{row.category}</span>}
          {due && <span class={`sep ${due.late ? 'danger' : 'warn'}`}>{due.text}</span>}
          {row.inSpam && <span class="sep">{t(row.pushed ? 'mail.rescued' : 'mail.spam')}</span>}
          {files > 0 && <span class="sep">{count('mail.files', files)}</span>}
          {held && <span class="chip agent">{t('inbox.held', { when: until(held) })}</span>}
          {taken && <span class="chip agent">{t('inbox.taken', { agent: agentName(taken), when: clock(row.takenUntil) })}</span>}
          {row.snoozedUntil && Date.parse(row.snoozedUntil) > now && !done && <span class="chip">{t('inbox.laterUntil', { when: until(row.snoozedUntil) })}</span>}
        </div>
        {done && row.handledBy?.startsWith('agent:') && (
          <div class="said"><span class="who">{agentName(row.handledBy)}</span><span class="clip2 wrap">{row.handledNote || t('did.mark_handled')}</span></div>
        )}
      </div>
    </div>
  );
}

/** "Remind me": a few times that are usually the one, and any other. */
export function LaterSheet(props: { row: MailRow | null; onClose: () => void; onPicked?: () => void }): JSX.Element | null {
  const [custom, setCustom] = useState('');
  const row = props.row;
  if (!row) return null;
  const pick = async (at: string | 'now' | null): Promise<void> => {
    props.onClose();
    if (await putOff(row, at)) props.onPicked?.();
  };
  const waiting = Boolean(row.snoozedUntil && Date.parse(row.snoozedUntil) > Date.now());
  return (
    <Sheet open onClose={props.onClose} title={t('later.title')}>
      <div role="menu">
        {laterChoices().map((choice) => (
          <button class="menu-item" role="menuitem" key={choice.key} onClick={() => { void pick(choice.at); }}>
            <Icon name="clock" /><span class="grow">{t(choice.key)}</span><span class="end">{until(choice.at)}</span>
          </button>
        ))}
        <div class="menu-sep" />
        <label class="field" style="padding:6px 4px 2px">
          <span class="field-label">{t('later.pick')}</span>
          <div class="row">
            <input class="input" type="datetime-local" value={custom} onInput={(event) => setCustom((event.target as HTMLInputElement).value)} />
            <button
              class="btn primary" disabled={!custom || !localToIso(custom) || Date.parse(custom) <= Date.now()}
              onClick={() => { const at = localToIso(custom); if (at) void pick(at); }}
            >{t('do.done')}</button>
          </div>
        </label>
        {waiting && (
          <>
            <div class="menu-sep" />
            <button class="menu-item" role="menuitem" onClick={() => { void pick('now'); }}><Icon name="inboxIn" />{t('inbox.backNow')}</button>
            <button class="menu-item" role="menuitem" onClick={() => { void pick(null); }}><Icon name="close" />{t('later.cancel')}</button>
          </>
        )}
      </div>
    </Sheet>
  );
}

// ---- What an agent asks to do ----

/** What a proposal would do, in the page's own words. */
export function askWords(proposal: Proposal): string {
  const args = proposal.args ?? {};
  const many = Array.isArray(args['messageIds']) ? (args['messageIds'] as unknown[]).length : 0;
  const what = many ? t('ask.what.many', { n: many }) : t('ask.what.this');
  const fill = (key: Key, vars: Record<string, string | number> = {}): string => t(key, { what, ...vars }).replace(/\s+/g, ' ').trim();
  switch (proposal.op) {
    case 'send_mail':
      return t(args['replyTo'] ? 'ask.op.send_mail.reply' : args['forward'] ? 'ask.op.send_mail.forward' : 'ask.op.send_mail.new');
    case 'manage_mail': {
      const key = `ask.op.manage_mail.${String(args['action'])}` as Key;
      return fill(key, { folder: String(args['destination'] ?? '') });
    }
    case 'mark_handled': return fill(args['handled'] === false ? 'ask.op.mark_handled.back' : 'ask.op.mark_handled');
    case 'snooze': return fill('ask.op.snooze', { when: typeof args['until'] === 'string' && args['until'] !== 'now' ? `${when(args['until'])} ${clock(args['until'])}` : String(args['until'] ?? '') });
    case 'hand_to_owner': return fill('ask.op.hand_to_owner');
    case 'take_mail': return fill('ask.op.take_mail');
    case 'record_feedback': return fill('ask.op.record_feedback', { label: String(args['label'] ?? '') });
    case 'set_triage_rules': return t('ask.op.set_triage_rules');
    case 'set_signature': return t('ask.op.set_signature', { account: String(args['account'] ?? '') });
    case 'update_settings': return t('ask.op.update_settings', { what: Object.keys((args['values'] as Record<string, unknown>) ?? {}).join(', ') });
    case 'manage_mailbox': return t('ask.op.manage_mailbox');
    default: return t('ask.op.other', { title: proposal.title });
  }
}

/** The line of who a letter is for. */
function recipients(args: Record<string, any>): string {
  const list = [...(Array.isArray(args['to']) ? args['to'] : []), ...(Array.isArray(args['cc']) ? args['cc'] : [])];
  return list.join(', ');
}

/**
 * One proposal, with the owner's word on it. Yes carries it out exactly as
 * asked; a letter can be changed first, and then goes in the owner's own
 * name; no can say why, and the agent is told.
 */
export function AskCard(props: { proposal: Proposal; onOpenMail?: (key: string) => void; onEdit?: (proposal: Proposal) => void; onDecided?: () => void }): JSX.Element {
  const { proposal } = props;
  const [refusing, setRefusing] = useState(false);
  const [note, setNote] = useState('');
  const args = proposal.args ?? {};
  const letter = proposal.op === 'send_mail';
  const decided = (): void => {
    pulse.value += 1;
    void refreshOverview().catch(() => undefined);
    props.onDecided?.();
  };
  const decide = async (decision: 'approve' | 'reject'): Promise<void> => {
    const answer = await call<{ proposal: Proposal; error?: { message: string } }>('decide_proposal', {
      id: proposal.id, decision, ...(decision === 'reject' && note.trim() ? { note: note.trim() } : {}),
    });
    tick();
    if (answer.error) toast(t('ask.failed', { message: answer.error.message }), { bad: true, ms: 6000 });
    else toast(t(decision === 'approve' ? 'ask.approved' : 'ask.rejected', { agent: proposal.agent }));
    setRefusing(false);
    decided();
  };
  const to = recipients(args);
  return (
    <div class="card ask">
      <div class="ask-head">
        <Actor actor={`agent:${proposal.agent}`} />
        <span class="ink-2">{t('ask.wants')}</span>
        <span class="ask-what">{askWords(proposal)}</span>
      </div>
      {proposal.mail && (
        <div class="ask-about">
          {proposal.messageId && props.onOpenMail
            ? <a href="#" onClick={(event) => { event.preventDefault(); props.onOpenMail!(proposal.messageId!); }}>{senderOf(proposal.mail)} · {proposal.mail.subject}</a>
            : <span>{senderOf(proposal.mail)} · {proposal.mail.subject}</span>}
        </div>
      )}
      {letter && (
        <>
          {(to || args['subject']) && (
            <div class="ask-about wrap">
              {to && <div>{t('ask.to', { who: to })}</div>}
              {args['subject'] && <div>{t('ask.subject', { subject: String(args['subject']) })}</div>}
            </div>
          )}
          {typeof args['text'] === 'string' && args['text'] && <div class="ask-letter clip3" style="-webkit-line-clamp:8">{args['text']}</div>}
        </>
      )}
      {proposal.reason && <div class="ask-reason">{proposal.reason}</div>}
      {proposal.error?.message && <div class="field-error">{t('ask.failed', { message: proposal.error.message })}</div>}
      <div class="ask-acts">
        <Do class="btn primary small" onDo={() => decide('approve')}>{t(letter ? 'ask.send' : 'ask.doIt')}</Do>
        {letter && props.onEdit && <button class="btn small" onClick={() => props.onEdit!(proposal)}>{t('ask.edit')}</button>}
        <button class="btn quiet small" onClick={() => setRefusing(true)}>{t('ask.no')}</button>
        <span class="t-micro" style="margin-left:auto;align-self:center">{t('ask.expires', { when: when(proposal.expiresAt) })}</span>
      </div>
      <Sheet
        open={refusing} onClose={() => setRefusing(false)} title={t('ask.reject')}
        foot={<>
          <button class="btn quiet grow" onClick={() => setRefusing(false)}>{t('do.cancel')}</button>
          <Do class="btn primary grow" onDo={() => decide('reject')}>{t('ask.reject')}</Do>
        </>}
      >
        <label class="field">
          <span class="field-label">{t('ask.noWhy', { agent: proposal.agent })}</span>
          <textarea class="textarea" rows={3} maxLength={500} value={note} onInput={(event) => setNote((event.target as HTMLTextAreaElement).value)} />
        </label>
      </Sheet>
    </div>
  );
}

/** Bring back a message that was put off, or put one that was ticked off back in the queue. */
export async function bringBack(row: MailRow): Promise<void> {
  if (row.handledAt) await setDone(row, false);
  else await putOff(row, 'now');
}

export { act, sayFailed };
