/**
 * The inbox: what needs the owner, said first, in a sentence.
 *
 * Most of the time the sentence is "All clear", and the page says so as the
 * good news it is. When something waits, it is here with the way to deal
 * with it on the spot: a fresh code to copy, a letter an agent wants to
 * send, a message an agent handed over with its reason, mail that was judged
 * to matter. What agents have in hand is listed apart, and asks nothing.
 * Everything that was judged follows as the next stretch of the page on
 * every screen: the shell hands it over as the page's children.
 */
import type { ComponentChildren, JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { call } from '../lib/api.ts';
import { startCompose } from '../lib/compose.ts';
import { count, t } from '../lib/i18n.ts';
import { openMessage, overview, refreshOverview, route, type MailRow } from '../lib/state.ts';
import { ago, agentName, copyText, fullTime, tick } from '../lib/util.ts';
import { Icon } from '../ui/icons.tsx';
import { Empty, Notice, useLoad } from '../ui/kit.tsx';
import { AskCard, bringBack, LaterSheet, Row } from '../ui/mail.tsx';

/** Six or eight digits read as two halves; the gap is drawn, so what is copied is the bare code. */
function Digits(props: { code: string }): JSX.Element {
  const code = props.code;
  const halves = /^\d{6}$/.test(code) ? [code.slice(0, 3), code.slice(3)] : /^\d{8}$/.test(code) ? [code.slice(0, 4), code.slice(4)] : [code];
  return <span class="code-digits">{halves.map((half) => <span key={half}>{half}</span>)}</span>;
}

function CodeLane(props: { rows: MailRow[]; waiting: boolean }): JSX.Element | null {
  const [copied, setCopied] = useState('');
  if (!props.rows.length && !props.waiting) return null;
  return (
    <section class="section" id="codes">
      <div class="section-head"><h2 class="t-label">{t('inbox.codes')}</h2></div>
      {props.rows.length === 0 && <div class="card card-pad row ink-3"><span class="spin" />{t('inbox.codeWaiting')}</div>}
      {props.rows.map((row) => {
        // A code the mail said how long it was good for, and that time is past: kept, said so, and quieter.
        const expired = Boolean(row.codeExpiresAt && Date.parse(row.codeExpiresAt) <= Date.now());
        return (
          <div key={row.dedupKey}>
            <button
              class={`card code${expired ? ' expired' : ''}`}
              onClick={async () => {
                if (!row.verificationCode) { openMessage(row.dedupKey); return; }
                if (await copyText(row.verificationCode)) { tick(); setCopied(row.dedupKey); window.setTimeout(() => setCopied(''), 1800); }
              }}
            >
              <span class="grow">
                <span class="t-meta" style="display:block;margin-bottom:4px">
                  {t('inbox.codeFrom', { sender: row.senderName || row.sender || t('who.unknown'), when: ago(row.createdAt) })}
                </span>
                {row.verificationCode ? <Digits code={row.verificationCode} /> : <span class="t-strong">{t('inbox.codeUnread')}</span>}
              </span>
              {row.verificationCode && <span class="code-copy">{expired ? t('inbox.codeExpired') : copied === row.dedupKey ? t('do.copied') : t('do.copy')}</span>}
            </button>
            {row.senderMismatch && (
              <div style="margin:-4px 0 10px"><Notice tone="warn">{t('inbox.senderMismatch', { brand: row.senderMismatch, domain: (row.sender ?? '').split('@')[1] ?? (row.sender ?? '') })}</Notice></div>
            )}
          </div>
        );
      })}
    </section>
  );
}

/** What was put off, and what was settled lately: the way back to each, asked for only when it is opened. */
function Aside(props: { which: 'later' | 'done'; n: number }): JSX.Element | null {
  const [open, setOpen] = useState(false);
  const loaded = useLoad(
    (signal) => (open ? call<{ snoozed?: MailRow[]; recentlyDone?: MailRow[] }>('needs_you', {
      limit: 1, includeSnoozed: props.which === 'later', includeDone: props.which === 'done',
    }, signal) : Promise.resolve(undefined)),
    [open, props.which], { live: true },
  );
  if (!props.n) return null;
  const rows = (props.which === 'later' ? loaded.data?.snoozed : loaded.data?.recentlyDone) ?? [];
  return (
    <section class="section">
      <button class="section-head" style="width:100%" aria-expanded={open} onClick={() => setOpen(!open)}>
        <h2 class="t-label row"><Icon name={open ? 'down' : 'right'} size={15} />{t(props.which === 'later' ? 'inbox.later' : 'inbox.doneLately')}</h2>
        <span class="count">{props.n}</span>
      </button>
      {open && (
        <div class="list">
          {rows.map((row) => (
            <div key={row.dedupKey} style="position:relative">
              <Row row={row} current={route.value.message === row.dedupKey} onOpen={(opened) => openMessage(opened.dedupKey)} />
              <button class="btn small quiet" style="position:absolute;right:10px;bottom:8px" onClick={() => { void bringBack(row); }}>
                {t(props.which === 'later' ? 'inbox.backNow' : 'inbox.putBack')}
              </button>
            </div>
          ))}
          {!rows.length && <div class="card-pad ink-3">{loaded.loading ? t('state.loading') : t('state.empty')}</div>}
        </div>
      )}
    </section>
  );
}

export function Inbox(props: { children?: ComponentChildren }): JSX.Element {
  const now = overview.value;
  const [later, setLater] = useState<MailRow | null>(null);
  const wantsCode = new URLSearchParams(location.search).get('focus') === 'code';
  const [codeWait, setCodeWait] = useState(wantsCode);

  // Opened from the home screen's "Latest code": ask the mailboxes now, and wait a while for one to come.
  useEffect(() => {
    if (!wantsCode) return undefined;
    void call('refresh', {}).catch(() => undefined).then(() => refreshOverview());
    const stop = window.setTimeout(() => setCodeWait(false), 90_000);
    return () => clearTimeout(stop);
  }, []);
  useEffect(() => {
    if (now?.codes.length) document.getElementById('codes')?.scrollIntoView({ block: 'nearest' });
  }, [now?.codes[0]?.dedupKey]);

  if (!now) return <div class="page"><div class="lede"><div class="skeleton" style="height:28px;width:60%" /><div class="skeleton" style="height:14px;width:70%;margin-top:12px" /></div></div>;

  const at = Date.now();
  const open = (row: MailRow): void => openMessage(row.dedupKey);
  const current = route.value.message;
  const handed = now.queue.filter((row) => row.handedAt && !row.handledAt);
  const taken = now.queue.filter((row) => !row.handedAt && row.takenBy && row.takenUntil && Date.parse(row.takenUntil) > at);
  const needs = now.queue.filter((row) => !handed.includes(row) && !taken.includes(row));
  const total = now.needsYou + now.proposals;
  const judged = Math.max(0, now.needsYou - now.handed - now.taken);
  const failing = now.mailboxes.filter((mailbox) => mailbox.failing);
  const agents = now.agents?.filter((agent) => agent.active) ?? [];

  const parts: string[] = [];
  if (total > 0) {
    if (now.handed) parts.push(t('inbox.sub.handed', { n: now.handed }));
    if (now.proposals) parts.push(t('inbox.sub.asks', { n: now.proposals }));
    if (judged) parts.push(t('inbox.sub.judged', { n: judged }));
  }
  // What the number is made of is said under it; how much was judged and when mail was last checked, more quietly under that.
  const notes: string[] = [];
  if (now.summary.total) notes.push(t('inbox.sub.judgedToday', { n: now.summary.total }));
  notes.push(now.lastPollAt ? t('inbox.sub.checked', { when: ago(now.lastPollAt) }) : t('inbox.sub.neverChecked'));

  const byAgent = new Map<string, number>();
  for (const row of taken) byAgent.set(agentName(row.takenBy), (byAgent.get(agentName(row.takenBy)) ?? 0) + 1);

  return (
    <div class="page">
      <header class="lede">
        <h1 class="t-display hero">
          {total > 0 && <span class="hero-dot" aria-hidden="true" />}
          {total > 0 ? count('inbox.needs', total) : t('inbox.clear')}
        </h1>
        {parts.length > 0 && <p class="lede-sub">{parts.join(' · ')}</p>}
        <p class="lede-sub quiet" title={now.lastPollAt ? fullTime(now.lastPollAt) : undefined}>{notes.join(' · ')}</p>
      </header>

      {(failing.length > 0 || now.outboxPending > 0) && (
        <div class="stack">
          {failing.map((mailbox) => (
            <Notice tone="warn" key={mailbox.address}>
              {t('inbox.health.failing', { name: mailbox.name || mailbox.address })}
              {mailbox.lastSuccessAt ? ` · ${t('inbox.health.failingSince', { when: ago(mailbox.lastSuccessAt) })}` : ''}{' '}
              <a class="linkbtn" href="#/settings/system">{t('inbox.health.open')}</a>
            </Notice>
          ))}
          {now.outboxPending > 0 && (
            <Notice tone="warn">{t('inbox.health.outbox', { n: now.outboxPending })} <a class="linkbtn" href="#/settings/system">{t('inbox.health.open')}</a></Notice>
          )}
        </div>
      )}

      <CodeLane rows={now.codes} waiting={codeWait && now.codes.length === 0} />

      {now.waiting.length > 0 && (
        <section class="section">
          <div class="section-head"><h2 class="t-label">{t('inbox.asks')}</h2><span class="count">{now.proposals}</span></div>
          {now.waiting.map((proposal) => (
            <AskCard
              key={proposal.id} proposal={proposal} onOpenMail={(key) => openMessage(key)}
              onEdit={(asked) => startCompose({
                mode: asked.args?.['forward'] ? 'forward' : asked.args?.['replyTo'] ? (asked.args?.['replyAll'] ? 'replyAll' : 'reply') : 'new',
                messageId: (asked.args?.['replyTo'] ?? asked.args?.['forward']) as string | undefined, proposal: asked,
              })}
            />
          ))}
        </section>
      )}

      {handed.length > 0 && (
        <section class="section">
          <div class="section-head"><h2 class="t-label">{t('inbox.handed')}</h2><span class="count">{handed.length}</span></div>
          <div class="list">
            {handed.map((row) => <Row key={row.dedupKey} row={row} ring current={current === row.dedupKey} onOpen={open} onLater={setLater} />)}
          </div>
        </section>
      )}

      {needs.length > 0 && (
        <section class="section">
          <div class="section-head"><h2 class="t-label">{t('inbox.needsYou')}</h2><span class="count">{needs.length}</span></div>
          <div class="list">
            {needs.map((row) => <Row key={row.dedupKey} row={row} ring current={current === row.dedupKey} onOpen={open} onLater={setLater} />)}
          </div>
        </section>
      )}

      {total === 0 && now.codes.length === 0 && (
        <Empty icon="check" title={t('inbox.emptyTitle')}>
          <p>{t(agents.length ? 'inbox.emptyAgents' : 'inbox.emptyNoAgents')}</p>
          {now.anyAgent === false && <p style="margin-top:14px"><a class="btn line" href="#/agents">{t('inbox.addAgent')}</a></p>}
        </Empty>
      )}

      {taken.length > 0 && (
        <section class="section">
          <div class="section-head">
            <h2 class="t-label">{t('inbox.withAgents')}</h2>
            <span class="count">{[...byAgent].map(([name, n]) => t('inbox.withAgentsLine', { agent: name, n })).join(' · ')}</span>
          </div>
          <div class="list">
            {taken.map((row) => <Row key={row.dedupKey} row={row} current={current === row.dedupKey} onOpen={open} />)}
          </div>
        </section>
      )}

      {/* Everything judged (the shell's children), and after it the quiet lists that are of mail too: what was put off, and what was settled lately. */}
      {props.children}
      <Aside which="later" n={now.snoozed} />
      <Aside which="done" n={now.doneRecently} />

      <LaterSheet row={later} onClose={() => setLater(null)} />
    </div>
  );
}
