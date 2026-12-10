/**
 * One message, as it was sent, with what was decided about it and what was
 * done to it.
 *
 * It opens on what is stored, at once, and asks the mailbox for the message
 * itself meanwhile. The order down the page is the order of the questions a
 * person has: what is this, why am I looking at it (how it was judged, who
 * handed it over, what an agent wants to do with it), what does it say, what
 * came before it. What can be done is one bar, within reach of a thumb.
 */
import type { JSX } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { act, putOff, setDone, type MailAction } from '../lib/acts.ts';
import { ApiError, attachmentUrl, call } from '../lib/api.ts';
import { alwaysImages, fillFrame, imageSenders, linkParts, neverImages, releaseFrame, vouchedSender, type Cleaned, type FrameState } from '../lib/clean.ts';
import { startCompose } from '../lib/compose.ts';
import { count, t, word } from '../lib/i18n.ts';
import type { Key } from '../lib/strings.ts';
import { closeMessage, isDark, look, openMessage, overview, pulse, sayFailed, toast, type MailRow, type Proposal } from '../lib/state.ts';
import { agentName, bytes, clock, fullTime, stamp, until, when } from '../lib/util.ts';
import { Icon } from '../ui/icons.tsx';
import { Do, Menu, Notice, Sheet, Spinner, useLoad, useWide, type MenuItem } from '../ui/kit.tsx';
import { AskCard, dueWords, LaterSheet } from '../ui/mail.tsx';
import { StoryLine, type Entry } from '../ui/story.tsx';

interface Address { name: string; address: string }
interface Live {
  messageId: string | null; account: string; folder: string; flags?: { seen?: boolean; flagged?: boolean; answered?: boolean };
  handle?: string; key?: string; stored: boolean; from: Address | null; to: Address[]; cc: Address[]; replyTo: Address[];
  subject: string | null; date: string | null; text: string; quoted: string; truncated: boolean; hasHtml: boolean;
  html?: string | null; htmlOmitted?: boolean; inlineImages?: number;
  senderAuthentication?: { result?: string; signedBy?: string } | null; unsubscribe?: { url?: string; mailto?: string } | null;
  record?: MailRow;
}

const people = (list: Address[] | undefined): string => (list ?? []).map((entry) => entry.name || entry.address).join(', ');

/** The message's own text, with the addresses in it as links. */
function TextBody(props: { text: string; quoted?: boolean }): JSX.Element {
  return (
    <div class={`mailtext${props.quoted ? ' quoted' : ''}`}>
      {linkParts(props.text).map((part, index) => part.href
        ? <a key={index} href={part.href} target="_blank" rel="noopener noreferrer nofollow">{part.text}</a>
        : <span key={index}>{part.text}</span>)}
    </div>
  );
}

/** The sender's own markup, rebuilt from an allowlist into a document of its own in which nothing can run. */
function HtmlBody(props: { html: string; images: boolean; onCleaned: (clean: Cleaned) => void }): JSX.Element {
  const frame = useRef<HTMLIFrameElement>(null);
  const state = useRef<FrameState>({ images: props.images, fit: true });
  const dark = isDark();
  void look.value;
  const fill = (): void => {
    if (!frame.current) return;
    state.current.images = props.images;
    const clean = fillFrame(frame.current, props.html, state.current, dark);
    if (clean) props.onCleaned(clean);
  };
  useEffect(() => {
    const node = frame.current;
    if (!node) return undefined;
    // The frame's own empty document has to be there before the message is put into it.
    let ready = false;
    try { ready = node.contentDocument?.readyState === 'complete' && node.contentDocument.location.pathname === '/mail-frame'; } catch { ready = false; }
    if (ready) fill();
    node.addEventListener('load', fill);
    return () => {
      node.removeEventListener('load', fill);
      // The last fill's timer and observer stop with this showing, not only at the next one.
      releaseFrame(state.current);
    };
  }, [props.html, props.images, dark]);
  return (
    <iframe
      ref={frame} class="mailframe" title={t('read.message')} src={`/mail-frame${props.images ? '?images=1' : ''}`}
      sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer" scrolling="no"
    />
  );
}

/** A part of the reader that could not be read, said as failed — never as empty — with its way back. */
function PartFailed(props: { onRetry: () => void }): JSX.Element {
  return (
    <p class="t-meta" role="alert">
      {t('read.partFailed')}{' '}
      <button type="button" class="linkbtn" onClick={props.onRetry}>{t('do.retry')}</button>
    </p>
  );
}

interface ConversationEntry {
  direction?: string; current?: boolean; dedupKey?: string;
  senderName?: string | null; sender?: string | null; at?: string | null;
  text?: string; excerpt?: string; summary?: string | null; subject?: string | null;
  to?: Address[];
}

function Conversation(props: { id: string; current: string }): JSX.Element | null {
  const loaded = useLoad(
    (signal) => call<{ messages: ConversationEntry[]; omitted: number }>('get_conversation', { messageId: props.id }, signal),
    [props.id], { live: true },
  );
  const [open, setOpen] = useState<number | null>(null);
  const messages = loaded.data?.messages ?? [];
  if (loaded.error && !loaded.data) {
    return (
      <section class="reader-part">
        <div class="reader-part-head"><h2 class="t-label">{t('read.conversation')}</h2></div>
        <PartFailed onRetry={loaded.reload} />
      </section>
    );
  }
  if (messages.length <= 1) return null;
  return (
    <section class="reader-part">
      <div class="reader-part-head"><h2 class="t-label">{t('read.conversation')}</h2><span class="t-micro">{messages.length}</span></div>
      {loaded.data!.omitted > 0 && <p class="t-meta" style="margin-bottom:8px">{t('read.omitted', { n: loaded.data!.omitted })}</p>}
      <div class="list">
        {messages.map((entry, index) => {
          const mine = entry['direction'] === 'out';
          const current = entry['current'] === true;
          const actionable = mine || (!current && Boolean(entry['dedupKey']));
          const activate = (): void => { if (mine) setOpen(open === index ? null : index); else if (!current && entry['dedupKey']) openMessage(entry['dedupKey']!, true); };
          return (
            <div
              key={index} class={`convo-item${mine ? ' mine' : ''}${current ? ' current' : ''}`}
              role={actionable ? 'button' : undefined} tabIndex={actionable ? 0 : undefined}
              aria-expanded={mine ? open === index : undefined} aria-current={current ? 'true' : undefined}
              onClick={activate}
              onKeyDown={(event) => {
                if (!actionable) return;
                if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); activate(); }
              }}
            >
              <div class="between">
                <span class="t-strong clip">{mine ? t('read.yours') : entry['senderName'] || entry['sender'] || t('who.unknown')}</span>
                <span class="t-micro tab">{when(entry['at'])}</span>
              </div>
              <div class={`t-meta ${mine && open === index ? 'wrap' : 'clip2'}`} style={mine && open === index ? 'white-space:pre-wrap;color:var(--ink)' : undefined}>
                {mine ? (open === index ? entry['text'] : entry['excerpt']) : entry['summary'] || entry['subject']}
              </div>
              {mine && open === index && <div class="t-micro" style="margin-top:6px">{t('read.to', { who: people(entry['to']) })}</div>}
            </div>
          );
        })}
      </div>
    </section>
  );
}

interface SafetyReport {
  findings: Array<{ code: string; severity: 'info' | 'caution' | 'warning'; detail: string; linkHost?: string; attachment?: string }>;
  senderSignals: { replyToDomainMismatch: boolean; replyToAddresses: string[] };
  limitations: string;
}

/** Clues about the sender and the links, asked for when wanted: what the mailbox's provider said, and what mailsift reads locally. */
function Safety(props: { id: string; account: string }): JSX.Element {
  const [report, setReport] = useState<SafetyReport | null>(null);
  return (
    <section class="reader-part">
      <div class="reader-part-head">
        <h2 class="t-label">{t('read.safety')}</h2>
        {!report && <Do class="linkbtn t-meta" onDo={async () => setReport(await call<SafetyReport>('inspect_mail_safety', { account: props.account, messageId: props.id }))}>{t('read.safetyRun')}</Do>}
      </div>
      {report && (
        <div class="stack" style="gap:6px">
          {report.findings.length === 0 && <p class="t-meta">{t('read.scan.ok')}</p>}
          {report.findings.map((finding, index) => (
            <div class="row t-meta" style="align-items:flex-start" key={index}>
              <span class={`dot ${finding.severity === 'warning' ? 'critical' : finding.severity === 'caution' ? 'warning' : ''}`} style="margin-top:6px" />
              <span class="grow wrap">{finding.detail}{finding.linkHost ? ` · ${finding.linkHost}` : ''}{finding.attachment ? ` · ${finding.attachment}` : ''}</span>
            </div>
          ))}
          <p class="t-micro">{report.limitations}</p>
        </div>
      )}
    </section>
  );
}

type AttachmentItem = NonNullable<NonNullable<MailRow['attachmentManifest']>['items'][number]>;

function Attachments(props: { id: string; account: string; row?: MailRow }): JSX.Element | null {
  const stored = props.row?.attachmentManifest?.items.filter((item) => !item.inline) ?? [];
  const [checked, setChecked] = useState<Record<string, { ok: boolean; n: number } | 'busy'>>({});
  // A message mailsift never stored says what it carries only when its mailbox is asked.
  const loaded = useLoad(
    (signal) => (props.row ? Promise.resolve(undefined) : call<{ attachments: AttachmentItem[] }>('list_attachments', { account: props.account, messageId: props.id }, signal, { timeoutMs: 60_000 })),
    [props.id, Boolean(props.row)],
  );
  const items: AttachmentItem[] = props.row ? stored : (loaded.data?.attachments ?? []).filter((item) => !item.inline);
  if (!items.length && loaded.error && !props.row) {
    return (
      <section class="reader-part">
        <div class="reader-part-head"><h2 class="t-label">{t('read.attachments')}</h2></div>
        <PartFailed onRetry={loaded.reload} />
      </section>
    );
  }
  if (!items.length) return null;
  return (
    <section class="reader-part">
      <div class="reader-part-head"><h2 class="t-label">{t('read.attachments')}</h2><span class="t-micro">{items.length}</span></div>
      <div class="list">
        {items.map((item) => {
          const state = checked[item.partId];
          return (
            <div class="attach" key={item.partId}>
              <Icon name="clip" size={18} class="ink-3" />
              <div class="grow">
                <div class="name">{item.filename || item.contentType}</div>
                <div class="t-micro">
                  {[bytes(item.sizeBytes), state && state !== 'busy' ? (state.ok ? t('read.scan.ok') : t('read.scan.flag', { n: state.n })) : ''].filter(Boolean).join(' · ')}
                </div>
              </div>
              <button
                class="btn small quiet" disabled={state === 'busy'}
                onClick={async () => {
                  setChecked({ ...checked, [item.partId]: 'busy' });
                  try {
                    const report = await call<{ findings?: unknown[] }>('scan_attachment', { account: props.account, messageId: props.id, partId: item.partId });
                    const n = report.findings?.length ?? 0;
                    setChecked((before) => ({ ...before, [item.partId]: { ok: n === 0, n } }));
                  } catch (error) {
                    setChecked((before) => { const { [item.partId]: _gone, ...rest } = before; return rest; });
                    sayFailed(error);
                  }
                }}
              >{state === 'busy' ? <span class="spin" /> : t('read.scan')}</button>
              <a class="btn small" href={attachmentUrl(props.id, item.partId)} download={item.filename || ''}><Icon name="download" size={16} /><span class="sr">{t('read.download')}</span></a>
            </div>
          );
        })}
      </div>
    </section>
  );
}

export function Reader(props: { id: string }): JSX.Element {
  const { id } = props;
  const wide = useWide();
  const [fresh, setFresh] = useState(0);
  const [plain, setPlain] = useState(false);
  const [imagesOnce, setImagesOnce] = useState(false);
  const [cleaned, setCleaned] = useState<Cleaned | null>(null);
  const [later, setLater] = useState(false);
  const [more, setMore] = useState(false);
  const [moving, setMoving] = useState(false);
  const [judged, setJudged] = useState('');
  const moreButton = useRef<HTMLButtonElement>(null);
  const [senders, setSenders] = useState(imageSenders);

  // What is stored paints at once: from the list it was opened in, or asked for by its key.
  const known = overview.value?.queue.find((row) => row.dedupKey === id);
  // Failures stay failures (useLoad's error), never dressed as "found nothing" / "no asks" / "no story".
  const stored = useLoad(
    (signal) => call<{ found?: boolean } & Partial<MailRow>>('get_mail', { messageId: id }, signal).then((found) => (found.found === false ? undefined : found as MailRow)),
    [id], { live: true },
  );
  const live = useLoad((signal) => call<Live>('read_message', { messageId: id, html: true, fresh: fresh > 0 }, signal, { timeoutMs: 60_000 }), [id, fresh]);
  const asks = useLoad((signal) => call<{ proposals: Proposal[] }>('list_proposals', { messageId: id }, signal), [id], { live: true });
  const story = useLoad((signal) => call<{ activity: Entry[] }>('list_activity', { messageId: id }, signal), [id], { live: true });

  const row: MailRow | undefined = stored.data ?? live.data?.record ?? known;
  const message = live.data;
  const account = row?.account ?? message?.account ?? '';
  const subject = message?.subject ?? row?.subject ?? '';
  const from = message?.from ?? (row ? { name: row.senderName ?? '', address: row.sender ?? '' } : null);
  const sender = vouchedSender(from?.address, message?.senderAuthentication);
  const images = imagesOnce || (Boolean(sender) && senders.includes(sender));
  const done = Boolean(row?.handledAt);
  const now = Date.now();
  const taken = row?.takenBy && row.takenUntil && Date.parse(row.takenUntil) > now ? row.takenBy : null;
  const held = row && !taken && !row.handedAt && row.notifyAt && Date.parse(row.notifyAt) > now ? row.notifyAt : null;
  const due = dueWords(row?.deadline);
  const canSend = overview.value?.accounts.find((entry) => entry.address === account)?.canSend ?? false;
  const starred = Boolean(message?.flags?.flagged);
  const target = { dedupKey: id };

  useEffect(() => { setCleaned(null); setImagesOnce(false); setPlain(false); setJudged(''); }, [id]);
  // Shortcuts, for a keyboard: the same things the bar does.
  useEffect(() => {
    const onKey = (event: Event): void => {
      const key = (event as CustomEvent<string>).detail;
      if (!row) return;
      if (key === 'e') void setDone(row, !done);
      else if (key === 'r' && canSend) startCompose({ mode: 'reply', messageId: id });
      else if (key === 'l' && !done) setLater(true);
      else if (key === 'a') void doAct('archive');
    };
    document.addEventListener('ms-key', onKey);
    return () => document.removeEventListener('ms-key', onKey);
  });

  const doAct = async (action: MailAction, destination?: string): Promise<void> => {
    const result = await act(target, action, destination);
    if (!result) return;
    // Filed away, it is no longer what is being read: back to the list. Otherwise read it again as it now is.
    if (action === 'archive' || action === 'trash' || action === 'spam' || action === 'move') closeMessage();
    else setFresh((n) => n + 1);
  };
  const feedback = async (label: 'correct' | 'false_positive' | 'missed'): Promise<void> => {
    try {
      const answer = await call<{ rule?: string; sender?: string }>('record_feedback', { messageId: id, label });
      setJudged(label);
      toast(answer.rule === 'never' ? t('read.fb.ruleNever', { sender: answer.sender ?? '' })
        : answer.rule === 'always' ? t('read.fb.ruleAlways', { sender: answer.sender ?? '' }) : t('read.fb.thanks'));
    } catch (error) { sayFailed(error); }
  };

  const items: Array<MenuItem | 'sep'> = [];
  if (canSend) {
    items.push({ label: t('act.replyAll'), icon: 'replyAll', run: () => startCompose({ mode: 'replyAll', messageId: id }) });
    items.push({ label: t('act.forward'), icon: 'forward', run: () => startCompose({ mode: 'forward', messageId: id }) });
    items.push('sep');
  }
  items.push({ label: t('act.archive'), icon: 'archive', run: () => { void doAct('archive'); } });
  items.push({ label: t('act.move'), icon: 'folder', run: () => setMoving(true) });
  items.push({ label: t(starred ? 'act.unstar' : 'act.star'), icon: 'star', run: () => { void doAct(starred ? 'unstar' : 'star'); } });
  items.push({ label: t(message?.flags?.seen === false ? 'act.mark_read' : 'act.mark_unread'), icon: 'eye', run: () => { void doAct(message?.flags?.seen === false ? 'mark_read' : 'mark_unread'); } });
  items.push('sep');
  items.push((row?.inSpam || /junk|spam|垃圾/i.test(message?.folder ?? ''))
    ? { label: t('act.not_spam'), icon: 'inboxIn', run: () => { void doAct('not_spam'); } }
    : { label: t('act.spam'), icon: 'spam', run: () => { void doAct('spam'); } });
  items.push({ label: t('act.trash'), icon: 'trash', danger: true, run: () => { void doAct('trash'); } });
  if (row?.link) {
    items.push('sep');
    items.push({ label: t('read.openIn', { provider: word('provider', row.provider ?? '') || row.link.label.replace(/^Open (in )?/, '') }), icon: 'external', run: () => { window.open(row.link!.url, '_blank', 'noopener'); } });
  }

  const failure = live.error instanceof ApiError ? live.error : undefined;
  const pending = (asks.data?.proposals ?? []).filter((proposal) => (proposal.status ?? 'pending') === 'pending' || proposal.status === 'failed');
  const lines = (story.data?.activity ?? []).filter((entry) => !(entry.op === 'mark_handled' && entry.actor === 'owner' && entry.outcome === 'done' && story.data!.activity.length === 1));

  if (!row && !message && (stored.loading || live.loading)) return <div class="page"><Spinner /></div>;

  return (
    <article class="page" aria-label={subject}>
      {wide && (
        <div class="between" style="margin-bottom:6px">
          <span />
          <button class="iconbtn" aria-label={t('shell.close')} onClick={closeMessage}><Icon name="close" /></button>
        </div>
      )}
      <h1 class="reader-subject">{subject || '—'}</h1>
      {from && (
        <div class="reader-from">
          <span class="t-strong">{from.name || from.address}</span>
          {from.name && <span class="addr">&lt;{from.address}&gt;</span>}
        </div>
      )}
      {message?.senderAuthentication?.result === 'pass' && (
        <div class="row ok t-meta" style="margin-top:4px;color:var(--ok)"><Icon name="shield" size={15} />{t('read.verified', { domain: message.senderAuthentication.signedBy || from?.address.split('@')[1] || '' })}</div>
      )}
      {message?.senderAuthentication?.result === 'fail' && <div class="row danger t-meta" style="margin-top:4px"><Icon name="warn" size={15} />{t('read.failed')}</div>}
      <div class="reader-facts">
        {message?.to?.length ? <span class="clip" style="max-width:100%">{t('read.to', { who: people(message.to) })}</span> : null}
        {message?.cc?.length ? <span class="clip" style="max-width:100%">{t('read.cc', { who: people(message.cc) })}</span> : null}
      </div>
      <div class="reader-facts">
        <span>{row?.accountLabel || account}</span>
        {(message?.folder || row?.folder) && <span>· {message?.folder || row?.folder}</span>}
        <span title={fullTime(message?.date ?? row?.mailDate ?? row?.createdAt)}>· {stamp(message?.date ?? row?.mailDate ?? row?.createdAt)}</span>
      </div>

      <div class="stack" style="margin-top:14px">
        {row?.handedAt && !done && (
          <Notice tone="agent" icon="hand">
            <div class="t-strong">{t('read.handed', { agent: agentName(row.handedBy) })}</div>
            {row.handedReason && <div style="color:var(--ink);margin-top:2px">{row.handedReason}</div>}
          </Notice>
        )}
        {taken && (
          <Notice tone="agent" icon="sparkle">
            {t('read.takenBy', { agent: agentName(taken), when: clock(row!.takenUntil) })}{' '}
            <Do class="linkbtn" onDo={async () => { await call('release_mail', { messageId: id }); pulse.value += 1; }}>{t('read.takeOver')}</Do>
          </Notice>
        )}
        {held && <Notice tone="agent" icon="clock">{t('read.held', { when: until(held) })}</Notice>}
        {failure && (
          <Notice tone="warn">
            {t(failure.code === 'NOT_FOUND' ? 'read.gone' : 'read.loadFailed')}{' '}
            {failure.code !== 'NOT_FOUND' && <button class="linkbtn" onClick={() => setFresh((n) => n + 1)}>{t('do.retry')}</button>}
          </Notice>
        )}
        {stored.error && !row && <PartFailed onRetry={() => stored.reload()} />}
      </div>

      {pending.map((proposal) => (
        <div style="margin-top:12px" key={proposal.id}>
          <AskCard
            proposal={proposal} onDecided={() => { asks.reload(); story.reload(); }}
            onEdit={(asked) => startCompose({ mode: asked.args?.['forward'] ? 'forward' : asked.args?.['replyAll'] ? 'replyAll' : 'reply', messageId: id, proposal: asked })}
          />
        </div>
      ))}
      {asks.error && <div style="margin-top:12px"><PartFailed onRetry={() => asks.reload()} /></div>}

      {row?.importance && (
        <div class="verdict">
          <div class="verdict-line">
            <span class={`dot ${row.importance}`} />
            <span>{t('read.judged', { level: word('level', row.importance), by: word('by', row.decidedBy ?? 'llm') })}</span>
            {!held && !taken && <span class="ink-3" style="font-weight:500">· {row.pushed ? t('read.told', { when: stamp(row.createdAt) }) : row.withheld ? t('read.withheld') : t('read.notTold')}</span>}
          </div>
          {(row.reason || due) && (
            <dl>
              {row.reason && <><dt>{t('read.why')}</dt><dd>{row.reason}</dd></>}
              {due && <><dt>{t('read.deadline')}</dt><dd class={due.late ? 'danger' : 'warn'}>{row.deadline} · {due.text}</dd></>}
            </dl>
          )}
          {row.decidedBy !== 'rule' && row.decidedBy !== 'local' && !held && !taken && (
            <div class="verdict-ask">
              {judged ? <span>{t('read.fb.thanks')}</span> : (
                <>
                  <span>{t('read.rightCall')}</span>
                  <button class="linkbtn" onClick={() => { void feedback('correct'); }}>{t('read.fb.correct')}</button>
                  <button class="linkbtn" onClick={() => { void feedback(row.pushed ? 'false_positive' : 'missed'); }}>{t(row.pushed ? 'read.fb.false_positive' : 'read.fb.missed')}</button>
                </>
              )}
            </div>
          )}
        </div>
      )}
      {!row && message && !message.stored && <p class="t-meta" style="margin-top:12px">{t('read.notStored')}</p>}

      {lines.length > 0 && (
        <div class="story">
          <h2 class="t-label" style="margin-bottom:2px">{t('read.story')}</h2>
          {lines.map((entry) => <StoryLine key={entry.id} entry={entry} />)}
        </div>
      )}
      {story.error && <div class="story"><PartFailed onRetry={() => story.reload()} /></div>}

      {row?.summary && <p class="reader-summary">{row.summary}</p>}

      <section class="reader-part">
        <div class="reader-part-head">
          <h2 class="t-label">{t('read.message')}</h2>
          {message?.html && <button class="linkbtn t-meta" onClick={() => setPlain(!plain)}>{t(plain ? 'read.formatted' : 'read.plain')}</button>}
        </div>
        {live.loading && !message && <Spinner />}
        {message && cleaned && cleaned.misleading.length > 0 && !plain && (
          <div style="margin-bottom:10px"><Notice tone="warn">{cleaned.misleading.join(' · ')}</Notice></div>
        )}
        {message && cleaned && cleaned.remote > 0 && !plain && (
          <div class="t-meta row" style="margin-bottom:10px;flex-wrap:wrap">
            {images
              ? (sender && senders.includes(sender)
                ? <><span class="grow wrap">{t('read.alwaysOn', { sender })}</span><button class="linkbtn" onClick={() => { neverImages(sender); setSenders(imageSenders()); setImagesOnce(false); }}>{t('read.neverImages')}</button></>
                : null)
              : (
                <>
                  <span>{count('read.images', cleaned.remote)}</span>
                  <button class="linkbtn" onClick={() => setImagesOnce(true)}>{t('read.showImages')}</button>
                  {sender && <button class="linkbtn wrap" style="text-align:left" onClick={() => { if (alwaysImages(sender)) setSenders(imageSenders()); setImagesOnce(true); }}>{t('read.alwaysImages', { sender })}</button>}
                </>
              )}
          </div>
        )}
        {message && (message.html && !plain
          ? <HtmlBody html={message.html} images={images} onCleaned={setCleaned} />
          : (
            <>
              <TextBody text={message.text || row?.summary || ''} />
              {message.quoted && (
                <details style="margin-top:12px">
                  <summary class="linkbtn t-meta" style="cursor:pointer">{t('read.quoted')}</summary>
                  <TextBody text={message.quoted} quoted />
                </details>
              )}
            </>
          ))}
        {message?.truncated && <p class="t-meta" style="margin-top:10px">{t('read.truncated')}</p>}
        {message?.unsubscribe?.url && <p class="t-meta" style="margin-top:10px"><a href={message.unsubscribe.url} target="_blank" rel="noopener noreferrer nofollow">{t('read.unsubscribe')}</a></p>}
      </section>

      {account && <Attachments id={id} account={account} row={row} />}
      {account && message && <Safety id={id} account={account} />}
      {row && <Conversation id={id} current={row.dedupKey} />}

      <div class="back-pad" />
      <div class="actbar fixed">
        {row && <Do class={`btn ${done ? '' : 'primary'}`} onDo={() => setDone(row, !done)}><Icon name="check" size={17} />{t(done ? 'act.notDone' : 'act.done')}</Do>}
        {canSend && <button class="btn" onClick={() => startCompose({ mode: 'reply', messageId: id })}><Icon name="reply" size={17} />{t('act.reply')}</button>}
        {row && !done && <button class="btn" onClick={() => setLater(true)}><Icon name="clock" size={17} />{t('act.later')}</button>}
        <button class="btn more" ref={moreButton} aria-label={t('do.more')} onClick={() => setMore(true)}><Icon name="more" /></button>
      </div>

      <Menu open={more} onClose={() => setMore(false)} items={items} anchor={moreButton.current} />
      <LaterSheet row={later && row ? row : null} onClose={() => setLater(false)} onPicked={closeMessage} />
      {moving && <MoveSheet account={account} onClose={() => setMoving(false)} onPick={(folder) => { setMoving(false); void doAct('move', folder); }} />}
    </article>
  );
}

/** The mailbox's folders, to move a message into one. */
function MoveSheet(props: { account: string; onClose: () => void; onPick: (folder: string) => void }): JSX.Element {
  const [filter, setFilter] = useState('');
  const loaded = useLoad((signal) => call<{ folders: Array<{ path: string; name?: string; role?: string | null; selectable?: boolean }> }>('list_folders', { account: props.account }, signal), [props.account]);
  const folders = (loaded.data?.folders ?? []).filter((folder) => folder.selectable !== false && folder.path.toLowerCase().includes(filter.toLowerCase()));
  return (
    <Sheet open onClose={props.onClose} title={t('act.move')}>
      <div class="searchbox" style="margin-bottom:8px"><Icon name="search" /><input class="input" placeholder={t('folders.filter')} value={filter} onInput={(event) => setFilter((event.target as HTMLInputElement).value)} /></div>
      {loaded.loading && !loaded.data && <Spinner />}
      {loaded.error ? <Notice tone="warn">{t('error.MAILBOX_UNAVAILABLE')}</Notice> : null}
      <div role="menu">
        {folders.map((folder) => (
          <button class="menu-item" role="menuitem" key={folder.path} onClick={() => props.onPick(folder.path)}>
            <Icon name="folder" /><span class="grow clip">{folder.role ? word('folders.role', folder.role) : folder.path}</span>
            {folder.role && <span class="end clip" style="max-width:40%">{folder.path}</span>}
          </button>
        ))}
      </div>
    </Sheet>
  );
}

export type { Key };
export { putOff };
