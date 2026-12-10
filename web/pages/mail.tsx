/**
 * Mail: everything that was judged, by day, and the rest of the mailbox live.
 *
 * The list is what mailsift stored: each message with how it was judged and
 * who settled it. A search looks through that first, and then offers the
 * mailbox's own search for what was never stored. Folders are read live from
 * the mailbox, any of them, as far back as it goes, and are a place of their
 * own under the mail's address. The list itself is the inbox's own stretch
 * of page on every screen (JudgedStream), and its window and filters are in
 * the inbox's address, so a view can be kept or sent.
 */
import type { JSX } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { actMany, laterChoices } from '../lib/acts.ts';
import { call } from '../lib/api.ts';
import { count, t, word } from '../lib/i18n.ts';
import type { Key } from '../lib/strings.ts';
import { go, hashOf, openMessage, overview, route, type MailRow } from '../lib/state.ts';
import { dayKey, dayLabel, until, when } from '../lib/util.ts';
import { Icon } from '../ui/icons.tsx';
import { Empty, Menu, Notice, Sheet, Spinner, Switch, useLoad, type MenuItem } from '../ui/kit.tsx';
import { LaterSheet, Row } from '../ui/mail.tsx';

const WINDOWS = [24, 72, 168, 720] as const;

interface Filters { hours: number; importance: string; category: string; account: string; spam: boolean; pushed: boolean; codes: boolean; q: string }

function readFilters(query: URLSearchParams): Filters {
  const hours = Number(query.get('hours'));
  return {
    hours: (WINDOWS as readonly number[]).includes(hours) ? hours : 24,
    importance: query.get('importance') ?? '', category: query.get('category') ?? '', account: query.get('account') ?? '',
    spam: query.get('spam') === '1', pushed: query.get('pushed') === '1', codes: query.get('codes') === '1', q: query.get('q') ?? '',
  };
}

function writeFilters(next: Filters): void {
  const query = new URLSearchParams();
  if (next.hours !== 24) query.set('hours', String(next.hours));
  for (const key of ['importance', 'category', 'account', 'q'] as const) if (next[key]) query.set(key, next[key]);
  for (const key of ['spam', 'pushed', 'codes'] as const) if (next[key]) query.set(key, '1');
  go(hashOf({ place: 'inbox', query }), true);
}

const activeCount = (filters: Filters): number =>
  [filters.importance, filters.category, filters.account].filter(Boolean).length + [filters.spam, filters.pushed, filters.codes].filter(Boolean).length;

function FilterSheet(props: { open: boolean; filters: Filters; onChange: (next: Filters) => void; onClose: () => void }): JSX.Element {
  const { filters } = props;
  const now = overview.value;
  const categories = Object.keys(now?.summary.byCategory ?? {}).sort();
  const set = (patch: Partial<Filters>): void => props.onChange({ ...filters, ...patch });
  return (
    <Sheet
      open={props.open} onClose={props.onClose} title={t('mail.filters')}
      foot={<>
        <button class="btn quiet grow" onClick={() => props.onChange({ ...filters, importance: '', category: '', account: '', spam: false, pushed: false, codes: false })}>{t('mail.filter.clear')}</button>
        <button class="btn primary grow" onClick={props.onClose}>{t('do.done')}</button>
      </>}
    >
      <label class="field">
        <span class="field-label">{t('mail.filter.level')}</span>
        <select class="select" value={filters.importance} onChange={(event) => set({ importance: (event.target as HTMLSelectElement).value })}>
          <option value="">{t('mail.filter.any')}</option>
          {['critical', 'warning', 'info'].map((level) => <option value={level} key={level}>{word('level', level)}</option>)}
        </select>
      </label>
      <label class="field">
        <span class="field-label">{t('mail.filter.category')}</span>
        <select class="select" value={filters.category} onChange={(event) => set({ category: (event.target as HTMLSelectElement).value })}>
          <option value="">{t('mail.filter.any')}</option>
          {categories.map((category) => <option value={category} key={category}>{category}</option>)}
        </select>
      </label>
      {(now?.accounts.length ?? 0) > 1 && (
        <label class="field">
          <span class="field-label">{t('mail.filter.account')}</span>
          <select class="select" value={filters.account} onChange={(event) => set({ account: (event.target as HTMLSelectElement).value })}>
            <option value="">{t('mail.filter.any')}</option>
            {now!.accounts.map((account) => <option value={account.address} key={account.address}>{account.name || account.address}</option>)}
          </select>
        </label>
      )}
      <div class="list" style="margin-top:16px">
        {([['pushed', 'mail.filter.pushed'], ['spam', 'mail.filter.spam'], ['codes', 'mail.filter.codes']] as const).map(([key, label]) => (
          <div class="setrow" key={key}><span class="grow">{t(label)}</span><Switch on={filters[key]} label={t(label)} onChange={(on) => set({ [key]: on })} /></div>
        ))}
      </div>
    </Sheet>
  );
}

/** The model's answer to a question across the stored mail, with the messages it came from. */
function Answer(props: { question: string }): JSX.Element {
  const asked = useLoad(
    (signal) => call<{ answer: string; citations: Array<{ n: number; key: string; row: MailRow }>; considered: number }>('ask_mail', { question: props.question }, signal, { timeoutMs: 120_000 }),
    [props.question],
  );
  return (
    <div class="card card-pad" style="margin-bottom:14px">
      <div class="t-label row" style="margin-bottom:6px"><Icon name="sparkle" size={15} />{t('mail.answer')}</div>
      {asked.loading && <div class="row ink-3"><span class="spin" />{t('mail.asking')}</div>}
      {asked.error ? <div class="field-error">{t('error.generic', { message: (asked.error as Error).message })}</div> : null}
      {asked.data && (
        <>
          <p class="wrap" style="white-space:pre-wrap">{asked.data.answer}</p>
          {asked.data.citations.length > 0 && (
            <div class="stack" style="margin-top:10px;gap:4px">
              {asked.data.citations.map((citation) => (
                <a key={citation.key} href="#" class="t-meta clip" onClick={(event) => { event.preventDefault(); openMessage(citation.key); }}>
                  [{citation.n}] {citation.row.senderName || citation.row.sender} · {citation.row.subject}
                </a>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/**
 * Everything that was judged: the next stretch of the inbox page, under its
 * own heading, on every screen, so nothing is switched to. `g m` comes here.
 */
export function JudgedStream(): JSX.Element {
  return (
    <section class="section" id="mail" style="scroll-margin-top:calc(var(--bar) + 8px)">
      <div class="section-head"><h2 class="t-h2">{t('place.mail')}</h2></div>
      <Judged />
    </section>
  );
}

function Judged(): JSX.Element {
  const filters = readFilters(route.value.query);
  const [typed, setTyped] = useState(filters.q);
  const [filtering, setFiltering] = useState(false);
  const [asking, setAsking] = useState('');
  const [extra, setExtra] = useState<MailRow[]>([]);
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [later, setLater] = useState<MailRow | null>(null);
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [bulkLater, setBulkLater] = useState(false);
  const moreButton = useRef<HTMLButtonElement>(null);
  const [more, setMore] = useState(false);
  const signature = JSON.stringify(filters);

  const loaded = useLoad(async (signal) => {
    const common = { ...(filters.account ? { account: filters.account } : {}), limit: 100 };
    const answer = filters.q
      ? await call<{ mail: MailRow[]; nextCursor?: string }>('search_mail', { query: filters.q, hours: Math.max(filters.hours, 720), ...common }, signal)
      : await call<{ mail: MailRow[]; nextCursor?: string }>('list_mail', {
        hours: filters.hours, ...(filters.importance ? { importance: filters.importance } : {}), ...(filters.category ? { category: filters.category } : {}),
        spamOnly: filters.spam, pushedOnly: filters.pushed, codesOnly: filters.codes, ...common,
      }, signal);
    return answer;
  }, [signature], { live: true });

  useEffect(() => { setExtra([]); setCursor(undefined); setTyped(filters.q); setAsking(''); setPicked([]); }, [signature]);
  useEffect(() => { setCursor(loaded.data?.nextCursor); }, [loaded.data]);

  const rows = [...(loaded.data?.mail ?? []), ...extra.filter((row) => !(loaded.data?.mail ?? []).some((first) => first.dedupKey === row.dedupKey))];
  const days: Array<{ key: string; label: string; rows: MailRow[] }> = [];
  for (const row of rows) {
    const at = row.mailDate ?? row.createdAt;
    const key = dayKey(at);
    const last = days[days.length - 1];
    if (last && last.key === key) last.rows.push(row);
    else days.push({ key, label: dayLabel(at), rows: [row] });
  }
  const current = route.value.message;
  // What the inbox already shows above, as needing the owner: kept in the list, since this is everything judged, but quieter.
  const above = new Set([...(overview.value?.queue ?? []).map((row) => row.dedupKey), ...(overview.value?.codes ?? []).map((row) => row.dedupKey)]);
  const active = activeCount(filters);
  const questionLike = typed.trim().length > 8 && (/[?？]$/.test(typed.trim()) || typed.trim().split(/\s+/).length >= 4);

  // Next and previous, for a keyboard.
  useEffect(() => {
    const onKey = (event: Event): void => {
      const key = (event as CustomEvent<string>).detail;
      if (key !== 'j' && key !== 'k') return;
      const at = rows.findIndex((row) => row.dedupKey === current);
      const next = rows[key === 'j' ? at + 1 : Math.max(0, at - 1)];
      if (next) openMessage(next.dedupKey, Boolean(current));
    };
    document.addEventListener('ms-key', onKey);
    return () => document.removeEventListener('ms-key', onKey);
  });

  const bulk = async (what: Parameters<typeof actMany>[1]): Promise<void> => {
    const ids = picked;
    setPicked([]);
    setPicking(false);
    await actMany(ids, what);
    loaded.reload();
  };
  const bulkItems: Array<MenuItem | 'sep'> = [
    { label: t('act.archive'), icon: 'archive', run: () => { void bulk({ kind: 'mail', action: 'archive' }); } },
    { label: t('act.mark_read'), icon: 'eye', run: () => { void bulk({ kind: 'mail', action: 'mark_read' }); } },
    { label: t('act.spam'), icon: 'spam', run: () => { void bulk({ kind: 'mail', action: 'spam' }); } },
    'sep',
    { label: t('act.trash'), icon: 'trash', danger: true, run: () => { void bulk({ kind: 'mail', action: 'trash' }); } },
  ];

  return (
    <>
      <form
        class="searchbox" role="search"
        onSubmit={(event) => { event.preventDefault(); writeFilters({ ...filters, q: typed.trim() }); }}
      >
        <Icon name="search" />
        <input
          class="input" type="search" enterkeyhint="search" value={typed} placeholder={t(overview.value?.can.assistant ? 'mail.searchAsk' : 'mail.search')}
          onInput={(event) => { const value = (event.target as HTMLInputElement).value; setTyped(value); if (!value && filters.q) writeFilters({ ...filters, q: '' }); }}
        />
      </form>

      <div class="between" style="margin:12px 0 4px">
        <div class="chips">
          {WINDOWS.map((hours) => (
            <button key={hours} aria-pressed={!filters.q && filters.hours === hours} onClick={() => writeFilters({ ...filters, hours, q: '' })}>{t(`mail.window.${hours}` as Key)}</button>
          ))}
        </div>
        <div class="row" style="gap:2px">
          <button class="iconbtn" aria-label={t('mail.folders')} title={t('mail.folders')} onClick={() => go('#/mail/folders')}><Icon name="folder" size={19} /></button>
          <button class="iconbtn" aria-pressed={picking} aria-label={t('mail.select')} title={t('mail.select')} onClick={() => { setPicking(!picking); setPicked([]); }}><Icon name="check" size={19} /></button>
          <button class="iconbtn" aria-pressed={active > 0} aria-label={active ? count('mail.filter.active', active) : t('mail.filters')} title={t('mail.filters')} onClick={() => setFiltering(true)}>
            <Icon name="filter" size={19} />
          </button>
        </div>
      </div>

      {overview.value?.can.assistant && questionLike && typed.trim() !== asking && (
        <button class="btn line block" style="margin:8px 0 12px;justify-content:flex-start" onClick={() => setAsking(typed.trim())}>
          <Icon name="sparkle" size={16} /><span class="clip">{t('mail.ask', { q: typed.trim() })}</span>
        </button>
      )}
      {asking && <Answer question={asking} />}

      {filters.q && loaded.data && (
        <p class="t-meta" style="margin:10px 2px">
          {rows.length ? count('mail.results', rows.length, { q: filters.q }) : t('mail.noResults', { q: filters.q })}{' · '}
          <a href={hashOf({ place: 'mail', rest: ['folders'], query: { q: filters.q } })}>{t('mail.searchMailbox')}</a>
        </p>
      )}

      {loaded.loading && !loaded.data && <Spinner />}
      {loaded.error && !loaded.data ? <Notice tone="warn">{t('error.generic', { message: (loaded.error as Error).message })} <button class="linkbtn" onClick={loaded.reload}>{t('do.retry')}</button></Notice> : null}
      {loaded.data && rows.length === 0 && !filters.q && <Empty icon="mail" title={t(active ? 'mail.emptyFiltered' : 'mail.empty')} />}

      {days.map((day) => (
        <section key={day.key}>
          <h2 class="day">{day.label}</h2>
          <div class="list">
            {day.rows.map((row) => (
              <Row
                key={row.dedupKey} row={row} ring current={current === row.dedupKey} onOpen={(opened) => openMessage(opened.dedupKey, Boolean(current))}
                onLater={setLater} picking={picking} picked={picked.includes(row.dedupKey)} muted={above.has(row.dedupKey)}
                onPick={(one) => setPicked(picked.includes(one.dedupKey) ? picked.filter((key) => key !== one.dedupKey) : [...picked, one.dedupKey])}
              />
            ))}
          </div>
        </section>
      ))}
      {cursor && (
        <button
          class="btn block quiet" style="margin-top:14px"
          onClick={async () => {
            const answer = filters.q
              ? await call<{ mail: MailRow[]; nextCursor?: string }>('search_mail', { query: filters.q, hours: Math.max(filters.hours, 720), cursor, limit: 100 })
              : await call<{ mail: MailRow[]; nextCursor?: string }>('list_mail', {
                hours: filters.hours, ...(filters.importance ? { importance: filters.importance } : {}), ...(filters.category ? { category: filters.category } : {}),
                ...(filters.account ? { account: filters.account } : {}), spamOnly: filters.spam, pushedOnly: filters.pushed, codesOnly: filters.codes, cursor, limit: 100,
              });
            setExtra([...extra, ...answer.mail]);
            setCursor(answer.nextCursor);
          }}
        >{t('do.loadMore')}</button>
      )}

      {picking && (
        <div class="actbar fixed" style="z-index:26">
          <span class="grow t-strong" style="padding-left:4px">{t('mail.selected', { n: picked.length })}</span>
          <button class="btn primary" disabled={!picked.length} onClick={() => { void bulk({ kind: 'done' }); }}><Icon name="check" size={17} />{t('act.done')}</button>
          <button class="btn" disabled={!picked.length} onClick={() => setBulkLater(true)}><Icon name="clock" size={17} /><span class="sr">{t('act.later')}</span></button>
          <button class="btn more" ref={moreButton} disabled={!picked.length} aria-label={t('do.more')} onClick={() => setMore(true)}><Icon name="more" /></button>
        </div>
      )}
      <Menu open={more} onClose={() => setMore(false)} items={bulkItems} anchor={moreButton.current} />
      <Sheet open={bulkLater} onClose={() => setBulkLater(false)} title={t('later.title')}>
        <div role="menu">
          {laterChoices().map((choice) => (
            <button class="menu-item" role="menuitem" key={choice.key} onClick={() => { setBulkLater(false); void bulk({ kind: 'snooze', until: choice.at }); }}>
              <Icon name="clock" /><span class="grow">{t(choice.key)}</span><span class="end">{until(choice.at)}</span>
            </button>
          ))}
        </div>
      </Sheet>
      <FilterSheet open={filtering} filters={filters} onChange={(next) => writeFilters(next)} onClose={() => setFiltering(false)} />
      <LaterSheet row={later} onClose={() => setLater(null)} />
    </>
  );
}

// ---- The rest of the mailbox, live ----

interface LiveItem {
  handle: string; folder: string; messageId: string | null; from: { name: string; address: string }; subject: string | null; date: string | null;
  flags?: { seen?: boolean; flagged?: boolean; answered?: boolean }; attachments?: boolean; key?: string;
  stored?: { importance: string | null; summary: string | null; handledAt: string | null };
}
interface Folder { path: string; name?: string; role?: string | null; messages?: number | null; unseen?: number | null; selectable?: boolean; delimiter?: string }

function LiveRow(props: { item: LiveItem; current: boolean }): JSX.Element {
  const { item } = props;
  const unread = item.flags?.seen === false;
  // A real button for the row's stretch: Enter and Space are the browser's own.
  return (
    <div class="mail-row">
      {item.stored?.importance && item.stored.importance !== 'info' && <span class={`rail-mark ${item.stored.importance}`} />}
      <button
        type="button" class="mail-row-main live" aria-current={props.current ? 'true' : undefined}
        onClick={() => openMessage(item.key ?? item.handle, Boolean(route.value.message))}
      >
        <span class={`dot${unread ? ' agent' : ''}`} style={`margin-top:8px;${unread ? 'background:var(--accent)' : 'background:transparent'}`} />
        <span class="grow">
          <span class="mail-who" style={unread ? undefined : 'font-weight:500;display:flex'}>
            <span class="clip">{item.from.name || item.from.address || t('who.unknown')}</span>
            <span class="when">{when(item.date)}</span>
          </span>
          <span class="mail-what clip" style="display:block">{item.subject || '—'}</span>
          {(item.stored || item.attachments || item.flags?.flagged) && (
            <span class="mail-meta">
              {item.stored && <span class="chip">{t('folders.stored')}</span>}
              {item.flags?.flagged && <Icon name="star" size={14} fill class="warn" />}
              {item.attachments && <Icon name="clip" size={14} />}
            </span>
          )}
        </span>
      </button>
    </div>
  );
}

export function Folders(): JSX.Element {
  const now = route.value;
  const accounts = overview.value?.accounts ?? [];
  const account = now.rest[1] ?? (accounts.length === 1 ? accounts[0]!.address : '');
  const folder = now.rest.slice(2).join('/');
  const q = now.query.get('q') ?? '';
  const [typed, setTyped] = useState(q);
  const [filter, setFilter] = useState('');
  const [older, setOlder] = useState<LiveItem[]>([]);
  const [next, setNext] = useState<string | null | undefined>(undefined);
  useEffect(() => { setOlder([]); setNext(undefined); setTyped(q); }, [account, folder, q]);

  const list = useLoad(
    (signal) => (account ? call<{ folders: Folder[] }>('list_folders', { account }, signal) : Promise.resolve(undefined)),
    [account],
  );
  const page = useLoad(async (signal) => {
    if (!account) return undefined;
    if (q) return call<{ items: LiveItem[]; next?: string | null; limited?: { reason: string; scanned: number } }>('search_mailbox', { account, query: q, ...(folder ? { folder } : {}), limit: 50 }, signal);
    if (!folder) return undefined;
    return call<{ items: LiveItem[]; next?: string | null; total?: number }>('browse_folder', { account, folder, limit: 50 }, signal);
  }, [account, folder, q]);
  useEffect(() => { setNext(page.data?.next); }, [page.data]);

  const base = (rest: string[], query: Record<string, string> = {}): string => hashOf({ place: 'mail', rest: ['folders', ...rest], query });
  const items = [...(page.data?.items ?? []), ...older];
  const shown = (list.data?.folders ?? []).filter((entry) => entry.selectable !== false && entry.path.toLowerCase().includes(filter.toLowerCase()));

  return (
    <div class="page">
      <h1 class="t-h1" style="padding:10px 2px 6px">{folder ? folder : t('folders.title')}</h1>
      <p class="t-meta" style="padding:0 2px 12px">{t('folders.live')}</p>

      {accounts.length > 1 && (
        <div class="chips" style="margin-bottom:12px">
          {accounts.map((entry) => <button key={entry.address} aria-pressed={entry.address === account} onClick={() => go(base([entry.address]))}>{entry.name || entry.address}</button>)}
        </div>
      )}
      {!account && <Empty icon="folder" title={t('folders.pick')} />}

      {account && (
        <form class="searchbox" role="search" style="margin-bottom:12px" onSubmit={(event) => { event.preventDefault(); go(base([account, ...(folder ? folder.split('/') : [])], typed.trim() ? { q: typed.trim() } : {})); }}>
          <Icon name="search" />
          <input
            class="input" type="search" enterkeyhint="search" value={typed} placeholder={t('folders.search', { mailbox: accounts.find((entry) => entry.address === account)?.name || account })}
            onInput={(event) => { const value = (event.target as HTMLInputElement).value; setTyped(value); if (!value && q) go(base([account, ...(folder ? folder.split('/') : [])])); }}
          />
        </form>
      )}

      {account && !folder && !q && (
        <>
          {list.loading && !list.data && <Spinner />}
          {list.error ? <Notice tone="warn">{t('error.MAILBOX_UNAVAILABLE')} <button class="linkbtn" onClick={list.reload}>{t('do.retry')}</button></Notice> : null}
          {(list.data?.folders.length ?? 0) > 12 && (
            <div class="searchbox" style="margin-bottom:8px"><Icon name="filter" /><input class="input" placeholder={t('folders.filter')} value={filter} onInput={(event) => setFilter((event.target as HTMLInputElement).value)} /></div>
          )}
          <div class="list">
            {shown.map((entry) => (
              <a class="setrow tap" key={entry.path} href={base([account, ...entry.path.split('/')])} style="color:inherit;text-decoration:none">
                <Icon name="folder" size={19} class="ink-3" />
                <span class="grow">
                  <span class="t-strong">{entry.role ? word('folders.role', entry.role) : entry.name || entry.path}</span>
                  {entry.role && entry.path.toLowerCase() !== 'inbox' && <span class="t-micro" style="display:block">{entry.path}</span>}
                </span>
                {entry.unseen ? <span class="chip accent">{t('folders.unread', { n: entry.unseen })}</span> : null}
                {typeof entry.messages === 'number' && <span class="t-micro tab">{entry.messages}</span>}
                <Icon name="right" size={16} class="ink-3" />
              </a>
            ))}
          </div>
        </>
      )}

      {account && (folder || q) && (
        <>
          {page.loading && !page.data && <div class="row ink-3" style="padding:18px 2px"><span class="spin" />{q ? t('folders.searching') : t('state.loading')}</div>}
          {page.error ? <Notice tone="warn">{t('error.generic', { message: (page.error as Error).message })} <button class="linkbtn" onClick={page.reload}>{t('do.retry')}</button></Notice> : null}
          {(page.data as { limited?: { scanned: number } } | undefined)?.limited && (
            <div style="margin-bottom:10px"><Notice>{t('folders.limited', { n: (page.data as { limited: { scanned: number } }).limited.scanned })}</Notice></div>
          )}
          {page.data && items.length === 0 && <Empty icon="folder" title={q ? t('mail.noResults', { q }) : t('folders.empty')} />}
          {items.length > 0 && (
            <div class="list">
              {items.map((item) => <LiveRow key={item.handle} item={item} current={route.value.message === (item.key ?? item.handle)} />)}
            </div>
          )}
          {next && (
            <button
              class="btn block quiet" style="margin-top:14px"
              onClick={async () => {
                const more = q
                  ? await call<{ items: LiveItem[]; next?: string | null }>('search_mailbox', { account, query: q, ...(folder ? { folder } : {}), before: next, limit: 50 })
                  : await call<{ items: LiveItem[]; next?: string | null }>('browse_folder', { account, folder, before: next, limit: 50 });
                setOlder([...older, ...more.items]);
                setNext(more.next);
              }}
            >{t('folders.older')}</button>
          )}
        </>
      )}
    </div>
  );
}
