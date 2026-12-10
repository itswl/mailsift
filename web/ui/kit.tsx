/**
 * The page's vocabulary: the handful of pieces every screen is built from.
 * A screen that needs a sheet, a menu, a toast or the mark of who did
 * something takes it from here rather than drawing another.
 */
import type { ComponentChildren, JSX } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { t } from '../lib/i18n.ts';
import { dismissToast, pulse, sayFailed, toasts } from '../lib/state.ts';
import { agentName } from '../lib/util.ts';
import { Icon, type IconName } from './icons.tsx';

// ---- What is open over the page ----

/**
 * Sheets and menus sit over the page, and on a phone the way out of one is
 * the back gesture. While any is open, one extra step stands in the
 * browser's history; walking back closes the top one instead of leaving the
 * place. Closed from the page itself, the step is taken away again.
 */
const layers: Array<() => void> = [];
let dropping = false;

window.addEventListener('popstate', () => {
  if (dropping) { dropping = false; return; }
  const top = layers.pop();
  if (!top) return;
  top();
  if (layers.length) history.pushState({ layer: true }, '');
});

function pushLayer(close: () => void): () => void {
  if (layers.length === 0) history.pushState({ layer: true }, '');
  layers.push(close);
  return () => {
    const at = layers.lastIndexOf(close);
    if (at < 0) return;
    layers.splice(at, 1);
    if (layers.length === 0 && history.state?.layer) {
      dropping = true;
      history.back();
    }
  };
}

/** Keep a layer registered for as long as it is shown. */
export function useLayer(open: boolean, close: () => void): void {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!open) return undefined;
    const release = pushLayer(() => latest.current());
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && layers[layers.length - 1]) {
        event.stopPropagation();
        latest.current();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      release();
    };
  }, [open]);
}

/**
 * Something worked in: a sheet from the foot of a phone's screen, a dialog
 * in the middle of a wider one. `full` is for writing: the whole screen on a
 * phone, a panel at the foot of the window on a desk.
 */
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([type=hidden]):not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** The sheets currently open, innermost last: only the innermost traps the tab key. */
const openSheets: object[] = [];

export function Sheet(props: {
  open: boolean; onClose: () => void; title?: string; full?: boolean; children: ComponentChildren; foot?: ComponentChildren;
  head?: ComponentChildren; label?: string;
}): JSX.Element | null {
  useLayer(props.open, props.onClose);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!props.open) return undefined;
    const before = document.activeElement as HTMLElement | null;
    // The first thing to type into, or the sheet itself, so a keyboard is inside it from the start.
    const first = box.current?.querySelector<HTMLElement>('[data-autofocus], input:not([type=hidden]), textarea, select');
    (first ?? box.current)?.focus({ preventScroll: true });
    // Tab stays inside while the sheet is open (Esc closing is useLayer's, whatever sheet is on top):
    // from the last control it wraps to the first, and from the first back to the last.
    const token = {};
    openSheets.push(token);
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Tab' || event.defaultPrevented) return;
      if (openSheets[openSheets.length - 1] !== token) return;
      const root = box.current;
      if (!root) return;
      const items = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((entry) => entry.tabIndex >= 0 && entry.getClientRects().length > 0);
      if (!items.length) { event.preventDefault(); root.focus({ preventScroll: true }); return; }
      const at = items.indexOf(document.activeElement as HTMLElement);
      if (event.shiftKey) {
        if (at <= 0) { event.preventDefault(); items[items.length - 1]!.focus({ preventScroll: true }); }
      } else if (at === -1 || at === items.length - 1) {
        event.preventDefault();
        items[0]!.focus({ preventScroll: true });
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      const at = openSheets.indexOf(token);
      if (at >= 0) openSheets.splice(at, 1);
      if (before?.isConnected) before.focus?.({ preventScroll: true });
    };
  }, [props.open]);
  if (!props.open) return null;
  return (
    <>
      <div class={`scrim${props.full ? ' light' : ''}`} onClick={props.onClose} />
      <div class={`sheet${props.full ? ' full' : ''}`} role="dialog" aria-modal="true" aria-label={props.label ?? props.title} tabIndex={-1} ref={box}>
        {!props.full && <div class="sheet-grip" />}
        {(props.title || props.head) && (
          <div class="sheet-head">
            {props.head ?? <h2 class="t-h2 clip">{props.title}</h2>}
            <button class="iconbtn" aria-label={t('shell.close')} onClick={props.onClose}><Icon name="close" /></button>
          </div>
        )}
        <div class="sheet-body">{props.children}</div>
        {props.foot && <div class="sheet-foot">{props.foot}</div>}
      </div>
    </>
  );
}

/** A question with two answers. The answer that cannot be taken back is never the filled button. */
export function Confirm(props: {
  open: boolean; title: string; body?: string; yes: string; danger?: boolean; onYes: () => void | Promise<void>; onClose: () => void;
}): JSX.Element | null {
  const [busy, setBusy] = useState(false);
  return (
    <Sheet
      open={props.open} onClose={props.onClose} title={props.title}
      foot={<>
        <button class="btn quiet grow" onClick={props.onClose}>{t('do.cancel')}</button>
        <button
          class={`btn grow ${props.danger ? 'line danger' : 'primary'}`} disabled={busy} data-autofocus
          onClick={async () => {
            setBusy(true);
            try { await props.onYes(); props.onClose(); } catch (error) { sayFailed(error); } finally { setBusy(false); }
          }}
        >{busy ? <span class="spin" /> : props.yes}</button>
      </>}
    >
      {props.body && <p class="ink-2">{props.body}</p>}
    </Sheet>
  );
}

export interface MenuItem { label: string; icon?: IconName; run: () => void; danger?: boolean; end?: string; current?: boolean }

/**
 * A short list of things to do, opened from a control. On a phone it is a
 * sheet from the foot of the screen, where a thumb is; on a desk it hangs
 * from the control that opened it.
 */
export function Menu(props: { open: boolean; onClose: () => void; items: Array<MenuItem | 'sep'>; anchor?: HTMLElement | null; title?: string }): JSX.Element | null {
  const wide = window.matchMedia('(min-width: 700px)').matches && props.anchor;
  const box = useRef<HTMLDivElement>(null);
  useLayer(Boolean(props.open && wide), props.onClose);
  useLayoutEffect(() => {
    if (!props.open || !wide || !box.current || !props.anchor) return;
    const anchor = props.anchor.getBoundingClientRect();
    const size = box.current.getBoundingClientRect();
    const left = Math.max(8, Math.min(anchor.right - size.width, window.innerWidth - size.width - 8));
    const below = anchor.bottom + 6;
    const top = below + size.height > window.innerHeight - 8 ? Math.max(8, anchor.top - size.height - 6) : below;
    box.current.style.left = `${left}px`;
    box.current.style.top = `${top}px`;
  }, [props.open]);
  // On a desk the menu takes the keyboard: first item focused on opening, arrows move between items,
  // and closing (Esc is useLayer's) puts the focus back on the control that opened it.
  useEffect(() => {
    if (!props.open || !wide) return undefined;
    const before = document.activeElement as HTMLElement | null;
    box.current?.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])')?.focus({ preventScroll: true });
    return () => { if (before?.isConnected) before.focus?.({ preventScroll: true }); };
  }, [props.open, wide]);
  const onMenuKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return;
    const items = Array.from(box.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])') ?? []);
    if (!items.length) return;
    event.preventDefault();
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next = event.key === 'Home' ? 0
      : event.key === 'End' ? items.length - 1
        : event.key === 'ArrowDown' ? (at + 1) % items.length
          : (at <= 0 ? items.length : at) - 1;
    items[next]!.focus({ preventScroll: true });
  };
  const list = props.items.map((item, index) => item === 'sep'
    ? <div class="menu-sep" key={`sep-${index}`} />
    : (
      <button
        key={item.label} class={`menu-item${item.danger ? ' danger' : ''}`} role="menuitem" aria-current={item.current ? 'page' : undefined}
        onClick={() => { props.onClose(); item.run(); }}
      >
        {item.icon && <Icon name={item.icon} />}<span class="grow clip">{item.label}</span>{item.end && <span class="end">{item.end}</span>}
      </button>
    ));
  if (!props.open) return null;
  if (!wide) return <Sheet open onClose={props.onClose} title={props.title ?? t('do.more')}><div role="menu">{list}</div></Sheet>;
  return (
    <>
      <div style="position:fixed;inset:0;z-index:61" onClick={props.onClose} />
      <div class="popover" role="menu" ref={box} onKeyDown={onMenuKeyDown}>{list}</div>
    </>
  );
}

export function Toasts(): JSX.Element {
  return (
    <div class="toasts" role="status" aria-live="polite">
      {toasts.value.map((entry) => (
        <div class={`toast${entry.bad ? ' bad' : ''}`} key={entry.id}>
          <span class="grow">{entry.text}</span>
          {entry.action && <button onClick={() => { entry.action!.run(); dismissToast(entry.id); }}>{entry.action.label}</button>}
        </div>
      ))}
    </div>
  );
}

// ---- Small controls ----

export function Seg<T extends string>(props: { value: T; options: Array<{ value: T; label: string; class?: string }>; onChange: (value: T) => void; label?: string; disabled?: boolean }): JSX.Element {
  return (
    <div class="seg" role="group" aria-label={props.label}>
      {props.options.map((option) => (
        <button
          key={option.value} class={option.class} aria-pressed={props.value === option.value} disabled={props.disabled}
          onClick={() => { if (props.value !== option.value) props.onChange(option.value); }}
        >{option.label}</button>
      ))}
    </div>
  );
}

export function Switch(props: { on: boolean; onChange: (on: boolean) => void; label: string; disabled?: boolean }): JSX.Element {
  return <button class="switch" role="switch" aria-checked={props.on} aria-label={props.label} disabled={props.disabled} onClick={() => props.onChange(!props.on)} />;
}

export function Spinner(props: { label?: string }): JSX.Element {
  return <div class="empty" role="status"><span class="spin" style="display:inline-block" /><div class="sr">{props.label ?? t('state.loading')}</div></div>;
}

export function Empty(props: { icon?: IconName; title: string; children?: ComponentChildren }): JSX.Element {
  return (
    <div class="empty">
      {props.icon && <Icon name={props.icon} size={34} />}
      <div class="t-h2">{props.title}</div>
      {props.children && <div>{props.children}</div>}
    </div>
  );
}

export function Notice(props: { tone?: 'warn' | 'danger' | 'agent'; icon?: IconName; children: ComponentChildren }): JSX.Element {
  return (
    <div class={`notice${props.tone ? ` ${props.tone}` : ''}`}>
      <Icon name={props.icon ?? (props.tone === 'danger' || props.tone === 'warn' ? 'warn' : 'info')} size={17} />
      <div class="grow">{props.children}</div>
    </div>
  );
}

/**
 * Who did something. An agent is a tile with the agent's mark and its name,
 * never a person's initial; the owner is "You"; what the service did by
 * itself is mailsift's.
 */
export function Actor(props: { actor: string | null | undefined; big?: boolean; nameless?: boolean }): JSX.Element {
  const actor = props.actor ?? '';
  const kind = actor.startsWith('agent:') ? 'agent' : actor === 'owner' ? 'owner' : 'service';
  const name = kind === 'agent' ? agentName(actor) : kind === 'owner' ? t('who.you') : t('who.service');
  return (
    <span class={`actor${kind === 'agent' ? ' agent' : ''}`}>
      <span class={`tile ${kind}${props.big ? ' big' : ''}`} aria-hidden="true">
        {kind === 'agent' ? <Icon name="sparkle" fill /> : kind === 'owner' ? <Icon name="check" /> : <Icon name="server" />}
      </span>
      {!props.nameless && <span>{kind === 'agent' ? <><span class="sr">{t('who.agent', { name: '' })}</span>{name}</> : name}</span>}
    </span>
  );
}

/** The ring that ticks a message off, in the colour of how it was judged. */
export function Ring(props: { level?: string | null; done?: boolean; onClick: (event: MouseEvent) => void; label: string }): JSX.Element {
  return (
    <button
      class={`ring ${props.done ? 'done' : props.level === 'critical' ? 'critical' : props.level === 'warning' ? 'warning' : ''}`}
      aria-label={props.label} aria-pressed={props.done} onClick={(event) => { event.stopPropagation(); props.onClick(event); }}
    ><Icon name="check" /></button>
  );
}

/** A button that shows it is working, and says so if it fails. */
export function Do(props: {
  class?: string; onDo: () => Promise<unknown> | unknown; children: ComponentChildren; disabled?: boolean; label?: string; title?: string;
}): JSX.Element {
  const [busy, setBusy] = useState(false);
  return (
    <button
      class={props.class ?? 'btn'} disabled={props.disabled || busy} aria-label={props.label} title={props.title}
      onClick={async (event) => {
        event.stopPropagation();
        setBusy(true);
        try { await props.onDo(); } catch (error) { sayFailed(error); } finally { setBusy(false); }
      }}
    >{busy ? <span class="spin" /> : props.children}</button>
  );
}

// ---- Reading from the server ----

export interface Loaded<T> { data: T | undefined; error: unknown; loading: boolean; reload: () => void; set: (next: T) => void }

/**
 * Read something, and read it again when what it depends on changes or the
 * server says something happened. What was read stays on screen while the
 * next reading is under way, so a list never blinks empty.
 */
export function useLoad<T>(read: (signal: AbortSignal) => Promise<T>, deps: unknown[], options: { live?: boolean } = {}): Loaded<T> {
  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState<unknown>(undefined);
  const [loading, setLoading] = useState(true);
  const [again, setAgain] = useState(0);
  const beat = options.live ? pulse.value : 0;
  const first = useRef(JSON.stringify(deps));
  useEffect(() => {
    const control = new AbortController();
    // A new question clears the old answer; the same question asked again keeps it in view.
    const question = JSON.stringify(deps);
    if (question !== first.current) { first.current = question; setData(undefined); }
    setLoading(true);
    read(control.signal).then(
      (value) => { if (!control.signal.aborted) { setData(value); setError(undefined); setLoading(false); } },
      (failure) => { if (!control.signal.aborted && (failure as Error)?.name !== 'AbortError') { setError(failure); setLoading(false); } },
    );
    return () => control.abort();
  }, [...deps, again, beat]);
  return { data, error, loading, reload: () => setAgain((n) => n + 1), set: setData };
}

/** Whether the window is wide enough for a list and what is open in it side by side. */
export function useWide(query = '(min-width: 900px)'): boolean {
  const [wide, setWide] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const onChange = (): void => setWide(media.matches);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, [query]);
  return wide;
}
