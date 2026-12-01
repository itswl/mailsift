/**
 * The page: one shell, five places, and whoever is at it.
 *
 * The inbox is the root: what needs the owner, said first, in a sentence.
 * Mail is everything that was judged; Activity is what the agents and
 * mailsift did; Agents is who works the mailbox and how far each may go;
 * Settings is the rest. A phone has no bar of tabs: the other places are in
 * the menu, and what waits for the owner is said in the bar of every place
 * but the inbox. A wide window has a rail.
 */
import './app.css';
import { render, type JSX } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { auth } from './lib/api.ts';
import { composing, startCompose } from './lib/compose.ts';
import { count, lang, setLang, t } from './lib/i18n.ts';
import type { Key } from './lib/strings.ts';
import {
  boot, closeLive, closeMessage, go, hashOf, look, newerBuild, offline, openLive, overview, overviewAt, refreshOverview, route, session,
  setLook, start, type Look, type Place,
} from './lib/state.ts';
import { ago, isApple, isStandalone } from './lib/util.ts';
import { Claim, SignIn } from './pages/auth.tsx';
import { Activity } from './pages/activity.tsx';
import { Agents } from './pages/agents.tsx';
import { Compose } from './pages/compose.tsx';
import { Inbox } from './pages/inbox.tsx';
import { MailPlace } from './pages/mail.tsx';
import { Reader } from './pages/reader.tsx';
import { Settings } from './pages/settings.tsx';
import { Icon, type IconName } from './ui/icons.tsx';
import { Menu, Notice, Seg, Sheet, Toasts, useWide } from './ui/kit.tsx';

const PLACE_ICON: Record<Place, IconName> = { inbox: 'inbox', mail: 'mail', activity: 'activity', agents: 'agents', settings: 'settings' };
const PLACE_ORDER: Place[] = ['inbox', 'mail', 'activity', 'agents', 'settings'];

function Brand(): JSX.Element {
  return <a class="brand" href="#/"><img src="/icon-192.png?v=3" alt="" width="26" height="26" />mailsift</a>;
}

/** What waits for the owner, in the bar of every place but the inbox, and only while something does. */
function NeedsPill(): JSX.Element | null {
  const now = overview.value;
  const n = (now?.needsYou ?? 0) + (now?.proposals ?? 0);
  const wide = useWide();
  // On the inbox the sentence says it; so does the list beside a message that is open on a wide window.
  if (!n || (route.value.place === 'inbox' && (wide || !route.value.message))) return null;
  return <a class="pill" href="#/"><span class="dot" />{count('shell.needs', n)}</a>;
}

const LOOKS: Look[] = ['system', 'light', 'dark'];

function nextLook(): void {
  setLook(LOOKS[(LOOKS.indexOf(look.value) + 1) % LOOKS.length]!);
}

async function signOut(): Promise<void> {
  try {
    await auth('/signout');
  } catch { /* the cookie is this device's to drop either way */ }
  try {
    // What this device kept of the mail goes with the session: the last overview, the drafts, and whose
    // pictures load. How the page looks and which language it speaks are the device's, and stay.
    for (const key of Object.keys(localStorage)) {
      if (key === 'ms-overview' || key.startsWith('ms-draft:') || key === 'ms-images-from' || key === 'imagesFrom') localStorage.removeItem(key);
    }
    const registration = await navigator.serviceWorker?.getRegistration();
    registration?.active?.postMessage({ type: 'signout' });
  } catch { /* nothing kept */ }
  location.href = '/';
}

function Rail(props: { onKeys: () => void }): JSX.Element {
  const now = overview.value;
  const place = route.value.place;
  const needs = (now?.needsYou ?? 0) + (now?.proposals ?? 0);
  return (
    <nav class="rail" aria-label={t('shell.menu')}>
      <Brand />
      <button class="btn primary rail-write" onClick={() => startCompose({ mode: 'new' })} disabled={now ? !now.can.send : false}>
        <Icon name="pencil" size={17} />{t('shell.write')}
      </button>
      {PLACE_ORDER.map((entry) => (
        <a class="rail-link" href={hashOf({ place: entry })} aria-current={place === entry ? 'page' : undefined} key={entry}>
          <Icon name={PLACE_ICON[entry]} size={19} />{t(`place.${entry}` as Key)}
          {entry === 'inbox' && needs > 0 && <span class="count">{needs}</span>}
        </a>
      ))}
      <div class="rail-foot">
        <button class="rail-link" onClick={nextLook}>
          <Icon name={look.value === 'dark' ? 'moon' : 'sun'} size={19} />{t('shell.look')}
          <span class="count" style="color:var(--ink-3);font-weight:500">{t(`shell.look.${look.value}` as Key)}</span>
        </button>
        <button class="rail-link" onClick={() => setLang(lang.value === 'en' ? 'zh-CN' : 'en')}>
          <Icon name="globe" size={19} />{lang.value === 'en' ? '中文' : 'English'}
        </button>
        <button class="rail-link" onClick={props.onKeys}><Icon name="info" size={19} />{t('shell.keys')}</button>
        {session.value?.password && <button class="rail-link" onClick={() => { void signOut(); }}><Icon name="logout" size={19} />{t('shell.signout')}</button>}
      </div>
    </nav>
  );
}

/** The phone's menu: the five places, and what belongs to the whole page. */
function MenuSheet(props: { open: boolean; onClose: () => void }): JSX.Element | null {
  const now = overview.value;
  const needs = (now?.needsYou ?? 0) + (now?.proposals ?? 0);
  const [installHint, setInstallHint] = useState(false);
  return (
    <Sheet open={props.open} onClose={props.onClose} title="mailsift">
      <div role="menu">
        {PLACE_ORDER.map((entry) => (
          <a
            class="menu-item" role="menuitem" href={hashOf({ place: entry })} key={entry} aria-current={route.value.place === entry ? 'page' : undefined}
            onClick={() => props.onClose()}
          >
            <Icon name={PLACE_ICON[entry]} />{t(`place.${entry}` as Key)}
            {entry === 'inbox' && needs > 0 && <span class="end danger t-strong">{needs}</span>}
          </a>
        ))}
        <div class="menu-sep" />
        <button class="menu-item" role="menuitem" onClick={nextLook}>
          <Icon name={look.value === 'dark' ? 'moon' : 'sun'} />{t('shell.look')}<span class="end">{t(`shell.look.${look.value}` as Key)}</span>
        </button>
        <button class="menu-item" role="menuitem" onClick={() => setLang(lang.value === 'en' ? 'zh-CN' : 'en')}>
          <Icon name="globe" />{t('shell.language')}<span class="end">{lang.value === 'en' ? 'English' : '中文'}</span>
        </button>
        {!isStandalone() && isApple() && (
          <button class="menu-item" role="menuitem" onClick={() => setInstallHint(true)}><Icon name="download" />{t('shell.install')}</button>
        )}
        {installHint && <p class="t-meta" style="padding:4px 12px 8px">{t('shell.installHint')}</p>}
        {session.value?.password && (
          <>
            <div class="menu-sep" />
            <button class="menu-item" role="menuitem" onClick={() => { void signOut(); }}><Icon name="logout" />{t('shell.signout')}</button>
          </>
        )}
      </div>
    </Sheet>
  );
}

/**
 * ⌘K: one field to go anywhere. Typing narrows the places and the things to
 * do; what is typed can also be searched for in the mail, or asked of the
 * mail, from here.
 */
function Palette(props: { open: boolean; onClose: () => void }): JSX.Element | null {
  const [q, setQ] = useState('');
  const [at, setAt] = useState(0);
  useEffect(() => { if (props.open) { setQ(''); setAt(0); } }, [props.open]);
  if (!props.open) return null;
  const text = q.trim();
  const items: Array<{ label: string; icon: IconName; run: () => void }> = [
    ...PLACE_ORDER.map((entry) => ({ label: t(`place.${entry}` as Key), icon: PLACE_ICON[entry], run: () => go(hashOf({ place: entry })) })),
    { label: t('shell.write'), icon: 'pencil' as IconName, run: () => startCompose({ mode: 'new' }) },
    { label: t('mail.folders'), icon: 'folder' as IconName, run: () => go('#/mail/folders') },
    { label: t('settings.mailboxes'), icon: 'mail' as IconName, run: () => go('#/settings/mailboxes') },
    { label: t('agents.add'), icon: 'plus' as IconName, run: () => go('#/agents') },
  ].filter((item) => !text || item.label.toLowerCase().includes(text.toLowerCase()));
  if (text) {
    items.push({ label: `${t('do.search')}: “${text}”`, icon: 'search', run: () => go(hashOf({ place: 'mail', query: { q: text } })) });
    items.push({ label: t('mail.searchMailbox'), icon: 'folder', run: () => go(hashOf({ place: 'mail', rest: ['folders'], query: { q: text } })) });
  }
  const pick = (index: number): void => { const item = items[index]; if (!item) return; props.onClose(); item.run(); };
  return (
    <Sheet open onClose={props.onClose} label={t('shell.palette')} head={
      <div class="searchbox grow">
        <Icon name="search" />
        <input
          class="input" value={q} placeholder={t('shell.palette')} data-autofocus aria-label={t('shell.palette')}
          onInput={(event) => { setQ((event.target as HTMLInputElement).value); setAt(0); }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') { event.preventDefault(); setAt(Math.min(items.length - 1, at + 1)); }
            else if (event.key === 'ArrowUp') { event.preventDefault(); setAt(Math.max(0, at - 1)); }
            else if (event.key === 'Enter') { event.preventDefault(); pick(at); }
          }}
        />
      </div>
    }>
      <div role="listbox">
        {items.map((item, index) => (
          <button class="menu-item" role="option" aria-selected={index === at} aria-current={index === at ? 'page' : undefined} key={item.label} onClick={() => pick(index)}>
            <Icon name={item.icon} /><span class="grow clip">{item.label}</span>
          </button>
        ))}
      </div>
    </Sheet>
  );
}

const KEYS: Array<[string, Key]> = [
  ['⌘K', 'keys.palette'], ['j / k', 'keys.move'], ['Enter', 'keys.open'], ['e', 'keys.done'], ['r', 'keys.reply'], ['l', 'keys.later'], ['a', 'keys.archive'],
  ['c', 'keys.write'], ['g i', 'keys.goInbox'], ['g m', 'keys.goMail'], ['g a', 'keys.goActivity'], ['Esc', 'keys.close'],
];

function KeysSheet(props: { open: boolean; onClose: () => void }): JSX.Element {
  return (
    <Sheet open={props.open} onClose={props.onClose} title={t('keys.title')}>
      <div class="list">
        {KEYS.map(([key, words]) => (
          <div class="setrow" key={key}><span class="grow">{t(words)}</span><span class="kbd">{key}</span></div>
        ))}
      </div>
    </Sheet>
  );
}

/** A check of every mailbox, asked for by hand: the freshness of the page, as one control. */
function Freshness(): JSX.Element | null {
  const now = overview.value;
  const [busy, setBusy] = useState(false);
  if (!now?.can.refresh) return null;
  return (
    <button
      class="iconbtn" aria-label={t('shell.refresh')} title={`${t('shell.refresh')} · ${t('inbox.sub.checked', { when: ago(now.lastPollAt) })}`} disabled={busy}
      onClick={async () => {
        setBusy(true);
        try {
          const { call } = await import('./lib/api.ts');
          await call('refresh', {});
        } catch { /* the line under the sentence says how fresh it is */ } finally {
          setBusy(false);
          void refreshOverview();
        }
      }}
    >{busy ? <span class="spin" /> : <Icon name="refresh" size={19} />}</button>
  );
}

function Bar(props: { onMenu: () => void }): JSX.Element {
  const now = route.value;
  const [scrolled, setScrolled] = useState(false);
  const deep = Boolean(now.message) || now.rest.length > 0;
  const wide = useWide();
  // On a wide window a message opens beside its list: the bar belongs to the place, not to the message.
  // On a phone the folders are one of the three surfaces under the bar, not a level below the mail.
  const foldersRoot = !wide && !now.message && now.place === 'mail' && now.rest.length === 1 && now.rest[0] === 'folders';
  const back = deep && !foldersRoot && !(wide && now.message && now.rest.length === 0);
  // The row of surfaces says how many things need you on its first pill: the bar does not say it twice.
  const surfaces = !wide && !now.message && now.place === 'mail';
  useEffect(() => {
    const onScroll = (): void => setScrolled(window.scrollY > 6);
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);
  const title = t(`place.${now.place}` as Key);
  return (
    <header class={`bar${scrolled ? ' scrolled' : ''}${back || scrolled ? ' titled' : ''}`}>
      {back
        ? (
          <button
            class="iconbtn" aria-label={t('shell.back')}
            onClick={() => { if (now.message) closeMessage(); else go(hashOf({ place: now.place, rest: now.rest.slice(0, -1) })); }}
          ><Icon name="back" /></button>
        )
        : now.place === 'inbox' ? <Brand /> : null}
      {!back && now.place !== 'inbox' && <span style="width:6px" />}
      <span class="bar-title clip">{back && now.message ? '' : title}</span>
      <span class="grow" />
      {!surfaces && <NeedsPill />}
      <Freshness />
      {(now.place === 'inbox' || now.place === 'mail') && !now.message && (
        <button class="iconbtn bar-write" aria-label={t('shell.write')} onClick={() => startCompose({ mode: 'new' })}><Icon name="pencil" /></button>
      )}
      <button class="iconbtn bar-menu" aria-label={t('shell.menu')} onClick={props.onMenu}><Icon name="menu" /></button>
    </header>
  );
}

type Surface = 'inbox' | 'mail' | 'folders';

/**
 * On a phone, the three ways into mail one tap apart, under the bar: the
 * inbox with how many things need you, everything judged, and the folders.
 * A wide window has them in its rail and needs no second row. Shown while a
 * list is on screen, not over a message.
 */
function Surfaces(): JSX.Element | null {
  const now = route.value;
  const wide = useWide();
  if (wide || now.message || (now.place !== 'inbox' && now.place !== 'mail')) return null;
  const at: Surface = now.place === 'inbox' ? 'inbox' : now.rest[0] === 'folders' ? 'folders' : 'mail';
  const needs = (overview.value?.needsYou ?? 0) + (overview.value?.proposals ?? 0);
  const to: Record<Surface, string> = { inbox: '#/', mail: hashOf({ place: 'mail' }), folders: '#/mail/folders' };
  return (
    <nav class="surfaces" aria-label={t('shell.surfaces')}>
      <Seg<Surface>
        value={at}
        options={[
          { value: 'inbox', label: needs ? `${t('place.inbox')} ${needs}` : t('place.inbox') },
          { value: 'mail', label: t('place.mail') },
          { value: 'folders', label: t('mail.folders') },
        ]}
        onChange={(next) => go(to[next])}
      />
    </nav>
  );
}

/** A list beside what is open in it. On a phone the message takes the screen, and the list is as it was left behind it. */
function Split(props: { list: JSX.Element }): JSX.Element {
  const wide = useWide();
  const message = route.value.message;
  const left = useRef(0);
  const was = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (wide) return;
    // Where the list was when the message opened, and back there when it closes: in one frame, as it was left.
    if (message && !was.current) {
      left.current = window.scrollY;
      window.scrollTo(0, 0);
    } else if (!message && was.current) {
      window.scrollTo(0, left.current);
    }
    was.current = message;
  }, [message, wide]);
  if (wide) {
    return (
      <div class="split">
        <div class="split-list">{props.list}</div>
        <div class="split-read">{message ? <Reader id={message} key={message} /> : null}</div>
      </div>
    );
  }
  return (
    <>
      <div hidden={Boolean(message)}>{props.list}</div>
      {message && <Reader id={message} key={message} />}
    </>
  );
}

function PlaceView(): JSX.Element {
  const now = route.value;
  // Until setup is finished there is no mail to show: every place is the setup, and its settings.
  if (overview.value && !overview.value.setupFinished) return <Settings setup />;
  switch (now.place) {
    case 'mail': return <Split list={<MailPlace />} />;
    case 'activity': return now.message ? <Reader id={now.message} key={now.message} /> : <Activity />;
    case 'agents': return now.message ? <Reader id={now.message} key={now.message} /> : <Agents />;
    case 'settings': return <Settings />;
    default: return <Split list={<Inbox />} />;
  }
}

function useKeys(openKeys: () => void, openPalette: () => void): void {
  useEffect(() => {
    let leader = 0;
    const onKey = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); openPalette(); return; }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return;
      if (document.querySelector('.sheet, .popover')) return;
      const key = event.key;
      if (leader && Date.now() - leader < 1200) {
        leader = 0;
        if (key === 'i') go('#/');
        else if (key === 'm') go('#/mail');
        else if (key === 'a') go('#/activity');
        return;
      }
      if (key === 'g') { leader = Date.now(); return; }
      if (key === '?') { openKeys(); return; }
      if (key === 'c') { event.preventDefault(); startCompose({ mode: 'new' }); return; }
      if (key === 'Escape' && route.value.message) { closeMessage(); return; }
      // The rest belong to the list and the reader, which listen for them where they are.
      document.dispatchEvent(new CustomEvent('ms-key', { detail: key }));
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);
}

function Shell(): JSX.Element {
  const [menu, setMenu] = useState(false);
  const [keys, setKeys] = useState(false);
  const [palette, setPalette] = useState(false);
  useKeys(() => setKeys(true), () => setPalette(true));
  useEffect(() => {
    void refreshOverview().catch(() => undefined);
    openLive();
    const onVisible = (): void => {
      if (document.hidden) { closeLive(); return; }
      openLive();
      void refreshOverview().catch(() => undefined);
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onVisible);
      closeLive();
    };
  }, []);
  // A page opened from the home screen's "Latest code" shortcut, or from a notification's link.
  useEffect(() => {
    const onMessage = (event: MessageEvent): void => {
      const data = event.data as { type?: string; url?: string } | null;
      if (data?.type !== 'open' || !data.url) return;
      const hash = data.url.includes('#') ? data.url.slice(data.url.indexOf('#')) : '#/';
      go(hash);
    };
    navigator.serviceWorker?.addEventListener('message', onMessage);
    return () => navigator.serviceWorker?.removeEventListener('message', onMessage);
  }, []);
  const now = overview.value;
  const restarting = now?.restart.pending;
  return (
    <div class="shell">
      <Rail onKeys={() => setKeys(true)} />
      <div class="main">
        <Bar onMenu={() => setMenu(true)} />
        <Surfaces />
        {(newerBuild.value || offline.value || restarting || now?.restart.manual) && (
          <div class="page" style="padding-bottom:0;padding-top:6px">
            <div class="stack">
              {newerBuild.value && <Notice icon="refresh">{t('shell.update')} <button class="linkbtn" onClick={() => location.reload()}>{t('shell.updateDo')}</button></Notice>}
              {offline.value && (
                <Notice tone="warn">
                  {t('shell.offline', { when: overviewAt.value ? ago(new Date(overviewAt.value).toISOString()) : ago(now?.now) })}{' '}
                  <button class="linkbtn" onClick={() => { void refreshOverview(); }}>{t('shell.retry')}</button>
                </Notice>
              )}
              {restarting && <Notice>{t('shell.restarting')}</Notice>}
              {!restarting && now?.restart.manual && <Notice tone="warn">{t('shell.restartManual')}</Notice>}
            </div>
          </div>
        )}
        <PlaceView />
      </div>
      <MenuSheet open={menu} onClose={() => setMenu(false)} />
      <KeysSheet open={keys} onClose={() => setKeys(false)} />
      <Palette open={palette} onClose={() => setPalette(false)} />
      {composing.value && <Compose start={composing.value} onClose={() => { composing.value = null; }} />}
      <Toasts />
    </div>
  );
}

function App(): JSX.Element {
  // Read so that a change of language draws every word again.
  void lang.value;
  switch (boot.value) {
    case 'loading':
      return <div class="auth"><span class="spin" style="width:22px;height:22px;color:var(--ink-4)" /></div>;
    case 'offline':
      return (
        <div class="auth"><div class="auth-card">
          <div class="brand"><img src="/icon-192.png?v=3" alt="" />mailsift</div>
          <p class="ink-2">{t('error.OFFLINE')}</p>
          <button class="btn primary block" style="margin-top:16px" onClick={() => { boot.value = 'loading'; void start(); }}>{t('shell.retry')}</button>
        </div></div>
      );
    case 'claim': return <><Claim /><Toasts /></>;
    case 'signin': return <><SignIn /><Toasts /></>;
    default: return <Shell />;
  }
}

render(<App />, document.getElementById('app')!);
void start();

// The worker keeps the shell for when the network does not answer, and receives notifications while the page is closed.
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
  window.addEventListener('load', () => { void navigator.serviceWorker.register('/sw.js').catch(() => undefined); });
}
