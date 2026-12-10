/**
 * Settings: the mailboxes, the model, where notifications go, the rules, and
 * the rest. Everything here is the operations an agent granted `settings`
 * also has (get_settings, update_settings, manage_mailbox and the two tests),
 * so a setting can be changed from a conversation as well as from this page.
 * Two things are not: the password and the browser sessions, which are the
 * owner's own, and this device's notifications, which belong to this browser.
 *
 * The fields are drawn from what the server says of each setting (its type,
 * its limits, its choices, its words in the page's language), so a setting
 * added to the server appears here without the page being told.
 */
import type { JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { ApiError, auth, call, readSession } from '../lib/api.ts';
import { count, lang, t, word } from '../lib/i18n.ts';
import type { Key } from '../lib/strings.ts';
import { go, hashOf, overview, refreshOverview, route, sayFailed, session, toast } from '../lib/state.ts';
import { ago, clock, dayKey, dayLabel, isApple, isStandalone, stamp, tick } from '../lib/util.ts';
import { Icon, type IconName } from '../ui/icons.tsx';
import { Confirm, Do, Notice, Seg, Sheet, Spinner, Switch, useLoad } from '../ui/kit.tsx';

interface Field {
  key: string; section: string; type: 'text' | 'secret' | 'number' | 'boolean' | 'textarea' | 'select' | 'url' | 'list'; label: string; help?: string;
  advanced?: boolean; value?: string; set?: boolean; default?: string; example?: string; min?: number; max?: number; maxLength?: number;
  choices?: Array<{ value: string; label: string }>; live?: boolean; sectionTitle: string;
}
interface Mailbox {
  id: string; provider: string; username: string; name: string; host: string; port: number | null; ssl: boolean; folders: string[];
  smtpHost: string; smtpPort: number | null; fromName: string; authservId?: string; enabled: boolean; oauth: boolean; hasPassword: boolean; readiness: string; canSend?: boolean;
}
interface State {
  mode: string; setupComplete: boolean; restart: { pending: boolean; manual: boolean }; mailboxes: Mailbox[]; oauthApps: { gmail: boolean; outlook: boolean };
  timeZone: string; settings: Field[]; providers: Array<{ id: string; auth: string; host?: string }>;
}

const SECTION_ICON: Record<string, IconName> = {
  ai: 'sparkle', decider: 'check', notifications: 'bell', triage: 'filter', schedule: 'clock', privacy: 'shield', sending: 'send', oauth: 'key', access: 'eye', advanced: 'settings',
};
const SECTION_ORDER = ['ai', 'decider', 'notifications', 'triage', 'schedule', 'privacy', 'sending', 'oauth', 'access', 'advanced'];
/** Each section's own test, with the words of its button. */
const SECTION_TEST: Record<string, { op: string; label: Key }> = {
  ai: { op: 'test_model', label: 'settings.testModel' },
  decider: { op: 'test_decider', label: 'settings.testDecider' },
  notifications: { op: 'test_notifications', label: 'settings.testNotify' },
};
const PROVIDER_NAMES: Record<string, string> = {
  gmail: 'Gmail (OAuth)', outlook: 'Outlook (OAuth)', gmail_pw: 'Gmail (app password)', qq: 'QQ', qq_biz: 'Tencent Exmail', '163': '163', '126': '126',
  sina: 'Sina', aliyun: 'Aliyun', feishu: 'Feishu', lark: 'Lark', icloud: 'iCloud', fastmail: 'Fastmail', yahoo: 'Yahoo', zoho: 'Zoho', yandex: 'Yandex', gmx: 'GMX',
  imap: 'IMAP (any server)',
};

/** After a save that restarts the server: wait for the new one, then read everything again. */
async function seeRestartThrough(reload: () => void): Promise<void> {
  const before = session.value?.boot;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    try {
      const now = await readSession();
      if (now.boot !== before) { session.value = now; break; }
    } catch { /* still coming back */ }
  }
  reload();
  void refreshOverview().catch(() => undefined);
}

function said(applied: unknown, reload: () => void): void {
  if (applied === 'scheduled') { toast(t('settings.savedRestart'), { ms: 5000 }); void seeRestartThrough(reload); }
  else if (applied === 'manual') { toast(t('settings.savedManual'), { ms: 6000 }); reload(); }
  else { toast(t('settings.saved')); reload(); }
  void refreshOverview().catch(() => undefined);
}

// ---- One section of fields ----

function FieldRow(props: { field: Field; value: string | undefined; clear: boolean; onChange: (value: string) => void; onClear: (clear: boolean) => void }): JSX.Element {
  const { field } = props;
  const value = props.value ?? field.value ?? '';
  const input = (event: Event): void => props.onChange((event.target as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement).value);
  const hint = [field.help, field.default !== undefined && field.type !== 'boolean' ? t('settings.default', { value: field.default }) : '', field.live ? t('settings.live') : ''].filter(Boolean).join(' ');
  // A choice with no value says in its own words what unset means ("Same as real-time pushes"); where there is none, unset is the default, or nothing.
  const blank = field.choices?.find((choice) => choice.value === '')?.label
    ?? (field.default !== undefined ? t('settings.default', { value: field.choices?.find((choice) => choice.value === field.default)?.label ?? field.default }) : '—');
  if (field.type === 'boolean') {
    const on = (value || field.default || 'false') === 'true';
    return (
      <div class="setrow">
        <div class="grow"><div class="t-strong">{field.label}</div>{hint && <div class="t-meta">{hint}</div>}</div>
        <Switch on={on} label={field.label} onChange={(next) => props.onChange(next ? 'true' : 'false')} />
      </div>
    );
  }
  return (
    <label class="field" style="padding:12px 14px;margin:0">
      <span class="field-label">{field.label}</span>
      {field.type === 'select'
        ? (
          <select class="select" value={value} onChange={input}>
            <option value="">{blank}</option>
            {field.choices?.filter((choice) => choice.value !== '').map((choice) => <option value={choice.value} key={choice.value}>{choice.label}</option>)}
          </select>
        )
        : field.type === 'textarea'
          ? <textarea class="textarea" rows={4} maxLength={field.maxLength} value={value} placeholder={field.example ?? ''} onInput={input} />
          : field.type === 'secret'
            ? (
              <div class="row">
                <input
                  class="input" type="password" autocomplete="off" value={props.value ?? ''} disabled={props.clear}
                  placeholder={props.clear ? '' : field.set ? t('settings.secretSet') : field.example ?? ''} onInput={input}
                />
                {field.set && <button class="btn small quiet" type="button" aria-pressed={props.clear} onClick={() => props.onClear(!props.clear)}>{t('settings.secretClear')}</button>}
              </div>
            )
            : (
              <input
                {...({ type: field.type === 'number' ? 'number' : field.type === 'url' ? 'url' : 'text' } as { type: 'text' })}
                class="input" inputMode={field.type === 'number' ? 'numeric' : undefined}
                min={field.min} max={field.max} maxLength={field.maxLength} value={value} placeholder={field.example ?? field.default ?? ''} onInput={input}
                autocapitalize="off" autocorrect="off" spellcheck={false}
              />
            )}
      {hint && <span class="field-help">{hint}</span>}
    </label>
  );
}

function SectionPage(props: { section: string; state: State; reload: () => void }): JSX.Element {
  const fields = props.state.settings.filter((field) => field.section === props.section);
  const [values, setValues] = useState<Record<string, string>>({});
  const [cleared, setCleared] = useState<string[]>([]);
  const [more, setMore] = useState(false);
  const [problem, setProblem] = useState('');
  const [tested, setTested] = useState<{ ok: boolean; message: string } | null>(null);
  useEffect(() => { setValues({}); setCleared([]); setProblem(''); setTested(null); }, [props.section]);
  const changed = Object.keys(values).filter((key) => {
    const field = fields.find((entry) => entry.key === key);
    return field && (field.type === 'secret' ? values[key] !== '' : values[key] !== (field.value ?? ''));
  });
  const dirty = changed.length > 0 || cleared.length > 0;
  const outgoing = (): Record<string, string | null> => ({
    ...Object.fromEntries(changed.map((key) => [key, values[key]!])), ...Object.fromEntries(cleared.map((key) => [key, null])),
  });
  // The less common settings fold under More options only where something stands above them: a section that is
  // nothing else (Access) shows them as they are, with no fold to open first.
  const plain = fields.filter((field) => !field.advanced);
  const shown = plain.length > 0 ? plain : fields;
  const advanced = plain.length > 0 ? fields.filter((field) => field.advanced) : [];
  const title = fields[0]?.sectionTitle ?? props.section;
  const draw = (list: Field[]): JSX.Element => (
    <div class="list">
      {list.map((field) => (
        <FieldRow
          key={field.key} field={field} value={values[field.key]} clear={cleared.includes(field.key)}
          onChange={(value) => { setValues({ ...values, [field.key]: value }); setProblem(''); }}
          onClear={(clear) => setCleared(clear ? [...cleared, field.key] : cleared.filter((key) => key !== field.key))}
        />
      ))}
    </div>
  );
  const test = SECTION_TEST[props.section];
  return (
    <div class="page">
      <h1 class="t-h1" style="padding:10px 2px 14px">{title}</h1>
      {shown.length > 0 && draw(shown)}
      {advanced.length > 0 && (
        <section class="section">
          <button class="section-head" style="width:100%" aria-expanded={more} onClick={() => setMore(!more)}>
            <h2 class="t-label row"><Icon name={more ? 'down' : 'right'} size={15} />{t('settings.more')}</h2><span class="count">{advanced.length}</span>
          </button>
          {more && draw(advanced)}
        </section>
      )}
      {problem && <p class="field-error" role="alert" style="margin-top:12px">{problem}</p>}
      {tested && <div style="margin-top:12px"><Notice tone={tested.ok ? undefined : 'warn'} icon={tested.ok ? 'check' : 'warn'}>{t(tested.ok ? 'settings.testOk' : 'settings.testBad', { message: tested.message })}</Notice></div>}
      <div class="row" style="margin-top:16px;flex-wrap:wrap">
        <Do
          class="btn primary" disabled={!dirty}
          onDo={async () => {
            try {
              const answer = await call<{ applied?: string }>('update_settings', { values: outgoing() });
              setValues({}); setCleared([]);
              said(answer.applied, props.reload);
            } catch (error) {
              if (error instanceof ApiError && error.code === 'INVALID_ARGUMENT') setProblem(error.message);
              else throw error;
            }
          }}
        >{t('do.save')}</Do>
        {dirty && <button class="btn quiet" onClick={() => { setValues({}); setCleared([]); setProblem(''); }}>{t('do.cancel')}</button>}
        {test && (
          <Do
            class="btn"
            onDo={async () => {
              setTested(null);
              const answer = await call<{ ok?: boolean; delivered?: boolean; message: string }>(test.op, { values: outgoing() });
              setTested({ ok: Boolean(answer.ok ?? answer.delivered), message: answer.message });
            }}
          >{t(test.label)}</Do>
        )}
        {dirty && <span class="t-meta">{t('settings.unsaved')}</span>}
      </div>
      {props.section === 'notifications' && <DeliveryLog />}
      {props.section === 'privacy' && <RecognitionTest />}
    </div>
  );
}

interface Recognition {
  kind: 'code' | 'link' | 'secret' | null;
  code: string | null;
  link: string | null;
  evidence: Array<{ rule: string; points?: number; detail?: string }>;
}

/**
 * The owner's test box: a mail pasted in, the recogniser's judgement out, with
 * the rules it went by. For a mail thought misjudged, so the missing word can
 * be found without reading the code.
 */
function RecognitionTest(): JSX.Element {
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [found, setFound] = useState<Recognition | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <section class="section">
      <div class="section-head"><h2 class="t-label">{t('recog.title')}</h2></div>
      <div class="card card-pad">
        <p class="t-meta" style="margin-bottom:12px">{t('recog.help')}</p>
        <input class="input" value={subject} placeholder={t('recog.subject')} onInput={(event) => setSubject((event.target as HTMLInputElement).value)} />
        <textarea class="textarea" style="margin-top:8px" rows={5} value={body} placeholder={t('recog.body')} onInput={(event) => setBody((event.target as HTMLTextAreaElement).value)} />
        <div class="row" style="margin-top:14px">
          <button
            class="btn primary" disabled={busy || !body.trim()}
            onClick={async () => {
              setBusy(true);
              try { setFound(await call<Recognition>('test_recognition', { subject, body })); } catch (error) { sayFailed(error); } finally { setBusy(false); }
            }}
          >{busy ? <span class="spin" /> : t('recog.run')}</button>
          {body && <button class="btn quiet" onClick={() => { setSubject(''); setBody(''); setFound(null); }}>{t('recog.clear')}</button>}
        </div>
        {found && (
          <div style="margin-top:16px">
            <div class="row" style="gap:8px;flex-wrap:wrap">
              <span class="t-label">{t('recog.result')}</span>
              <span class={`chip ${found.kind === 'code' ? 'ok' : found.kind === 'link' ? 'warn' : found.kind === 'secret' ? 'danger' : ''}`}>
                {t(found.kind ? `recog.kind.${found.kind}` as Key : 'recog.kind.ordinary')}
              </span>
              {found.code && <span class="chip accent">{t('recog.code')}: <span style="font-family:var(--mono)">{found.code}</span></span>}
              {found.link && <span class="chip accent clip" style="max-width:100%">{t('recog.link')}</span>}
            </div>
            <div class="list" style="margin-top:10px;box-shadow:none">
              {found.evidence.map((entry, at) => (
                <div class="setrow" key={at} style={{ padding: '8px 12px', minHeight: 0 }}>
                  <span class="grow t-meta">
                    {t(`recog.rule.${entry.rule}` as Key)}
                    {entry.detail && <span class="ink-3"> · {entry.detail}</span>}
                  </span>
                  {entry.points !== undefined && (
                    <span class={`t-micro tab ${entry.points < 0 ? 'danger' : entry.points > 0 ? 'ok' : 'ink-3'}`}>{entry.points > 0 ? '+' : ''}{entry.points}</span>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

interface Delivery {
  key: string; createdAt: string; deliveredAt: string | null; attempts: number; lastError: string | null; nextAttemptAt: string | null;
  subject: string; from: string; account: string; importance: string; category: string | null;
}

/**
 * What became of the latest notifications, by day: delivered, waiting, or
 * being tried again with when and why. The answer to "did it go out?",
 * without reading the log.
 */
function DeliveryLog(): JSX.Element {
  const log = useLoad((signal) => call<{ deliveries: Delivery[] }>('list_deliveries', { limit: 60 }, signal), [], { live: true });
  const days = new Map<string, Delivery[]>();
  for (const entry of log.data?.deliveries ?? []) {
    const day = dayKey(entry.deliveredAt ?? entry.createdAt);
    days.set(day, [...(days.get(day) ?? []), entry]);
  }
  return (
    <section class="section">
      <div class="section-head"><h2 class="t-label">{t('settings.deliveries')}</h2></div>
      {log.data && !log.data.deliveries.length && <p class="t-meta" style="padding:0 2px">{t('settings.deliveriesNone')}</p>}
      {[...days].map(([day, entries]) => (
        <div key={day} style="margin-bottom:10px">
          <div class="t-micro" style="padding:6px 2px">{dayLabel(entries[0]!.deliveredAt ?? entries[0]!.createdAt)}</div>
          <div class="list">
            {entries.map((entry) => (
              <div class="setrow" key={entry.key} style="align-items:flex-start">
                <span class={`dot ${entry.deliveredAt ? 'ok' : entry.lastError ? 'bad' : ''}`} style="margin-top:7px" />
                <span class="grow" style="min-width:0">
                  <span class="t-strong clip" style="display:block">{entry.subject || '—'}</span>
                  <span class="t-meta" style="display:block">
                    {entry.from} · {word('level', entry.importance)} · {entry.deliveredAt
                      ? t('settings.deliveredAt', { when: clock(entry.deliveredAt) })
                      : entry.lastError
                        ? t('settings.retrying', { n: entry.attempts, when: entry.nextAttemptAt ? clock(entry.nextAttemptAt) : '—' })
                        : t('settings.waiting')}
                  </span>
                  {!entry.deliveredAt && entry.lastError && <span class="t-meta clip" style="display:block;color:var(--bad)">{entry.lastError}</span>}
                </span>
              </div>
            ))}
          </div>
        </div>
      ))}
    </section>
  );
}

// ---- Mailboxes ----

interface Draft {
  provider: string; username: string; name: string; password: string; host: string; port: string; ssl: boolean; smtpHost: string; smtpPort: string;
  fromName: string; folders: string; authservId: string; enabled: boolean;
}

function MailboxSheet(props: { state: State; mailbox: Mailbox | 'new' | null; onClose: () => void; reload: () => void }): JSX.Element | null {
  const existing = props.mailbox && props.mailbox !== 'new' ? props.mailbox : undefined;
  const fresh = (): Draft => ({
    provider: existing?.provider ?? 'gmail', username: existing?.username ?? '', name: existing?.name ?? '', password: '', host: existing?.host ?? '',
    port: existing?.port ? String(existing.port) : '', ssl: existing?.ssl ?? true,
    smtpHost: existing?.smtpHost ?? '', smtpPort: existing?.smtpPort ? String(existing.smtpPort) : '',
    fromName: existing?.fromName ?? '', folders: (existing?.folders ?? []).join(', '), authservId: existing?.authservId ?? '', enabled: existing?.enabled ?? true,
  });
  const [draft, setDraft] = useState<Draft>(fresh);
  const [saved, setSaved] = useState<Mailbox | undefined>(existing);
  const [problem, setProblem] = useState('');
  const [note, setNote] = useState('');
  const [signIn, setSignIn] = useState<{ url: string; mode: string } | null>(null);
  const [pasted, setPasted] = useState('');
  const [more, setMore] = useState(false);
  const [removing, setRemoving] = useState(false);
  useEffect(() => { setDraft(fresh()); setSaved(existing); setProblem(''); setNote(''); setSignIn(null); setPasted(''); }, [props.mailbox]);
  if (!props.mailbox) return null;
  const preset = props.state.providers.find((provider) => provider.id === draft.provider);
  const oauth = preset?.auth !== 'password' && preset !== undefined;
  const app = draft.provider === 'gmail' ? props.state.oauthApps.gmail : draft.provider === 'outlook' ? props.state.oauthApps.outlook : true;
  const set = (patch: Partial<Draft>): void => { setDraft({ ...draft, ...patch }); setProblem(''); setNote(''); };
  const body = (): Record<string, unknown> => ({
    provider: draft.provider, username: draft.username.trim(), name: draft.name.trim(), ...(draft.password ? { password: draft.password } : {}),
    host: draft.host.trim(), port: draft.port ? Number(draft.port) : null, ssl: draft.ssl,
    smtpHost: draft.smtpHost.trim(), smtpPort: draft.smtpPort ? Number(draft.smtpPort) : null,
    fromName: draft.fromName.trim(), folders: draft.folders.split(/[,，]/).map((folder) => folder.trim()).filter(Boolean),
    authservId: draft.authservId.trim(), enabled: draft.enabled,
  });
  const fail = (error: unknown): void => {
    if (error instanceof ApiError) setProblem(error.message.replace(/^[a-z_]+: /, ''));
    else sayFailed(error);
  };
  const save = async (): Promise<Mailbox | undefined> => {
    try {
      const answer = await call<{ mailbox: Mailbox; applied?: string }>('manage_mailbox', { action: 'save', ...(saved ? { id: saved.id } : {}), mailbox: body() });
      setSaved(answer.mailbox);
      said(answer.applied, props.reload);
      return answer.mailbox;
    } catch (error) { fail(error); return undefined; }
  };
  const startSignIn = async (): Promise<void> => {
    const mailbox = saved ?? await save();
    if (!mailbox) return;
    try {
      const answer = await call<{ url: string; mode: string }>('manage_mailbox', { action: 'start_sign_in', id: mailbox.id });
      setSignIn(answer);
      window.open(answer.url, '_blank', 'noopener');
    } catch (error) { fail(error); }
  };
  return (
    <>
      <Sheet
        open onClose={props.onClose} title={t(existing ? 'mb.edit' : 'mb.add')}
        foot={<>
          <button class="btn quiet" onClick={props.onClose}>{t('shell.close')}</button>
          <span class="grow" />
          <Do
            class="btn"
            onDo={async () => {
              setNote(''); setProblem('');
              try {
                const answer = await call<{ connected: boolean; folders?: unknown[]; message?: string }>('manage_mailbox', saved && !draft.password ? { action: 'test', id: saved.id, mailbox: body() } : { action: 'test', mailbox: body() });
                if (answer.connected) setNote(t('mb.testOk', { n: answer.folders?.length ?? 0 }));
                else setProblem(answer.message ?? '');
              } catch (error) { fail(error); }
            }}
          >{t('mb.test')}</Do>
          <Do class="btn primary" onDo={async () => { if (await save()) { if (!oauth) props.onClose(); } }}>{t('do.save')}</Do>
        </>}
      >
        <label class="field">
          <span class="field-label">{t('mb.provider')}</span>
          <select class="select" value={draft.provider} disabled={Boolean(saved)} onChange={(event) => set({ provider: (event.target as HTMLSelectElement).value })}>
            {props.state.providers.map((provider) => <option value={provider.id} key={provider.id}>{PROVIDER_NAMES[provider.id] ?? provider.id}</option>)}
          </select>
        </label>
        <label class="field">
          <span class="field-label">{t('mb.address')}</span>
          <input class="input" type="email" autocapitalize="off" autocorrect="off" spellcheck={false} value={draft.username} placeholder="you@example.com" onInput={(event) => set({ username: (event.target as HTMLInputElement).value })} />
        </label>
        {!oauth && (
          <label class="field">
            <span class="field-label">{t('mb.password')}</span>
            <input class="input" type="password" autocomplete="off" value={draft.password} placeholder={saved?.hasPassword ? t('mb.passwordKeep') : ''} onInput={(event) => set({ password: (event.target as HTMLInputElement).value })} />
          </label>
        )}
        {draft.provider === 'imap' && (
          <div class="row" style="margin-top:16px;align-items:flex-start">
            <label class="field grow" style="margin:0"><span class="field-label">{t('mb.host')}</span><input class="input" value={draft.host} placeholder="imap.example.com" onInput={(event) => set({ host: (event.target as HTMLInputElement).value })} /></label>
            <label class="field" style="margin:0;width:96px"><span class="field-label">{t('mb.port')}</span><input class="input" type="number" value={draft.port} placeholder="993" onInput={(event) => set({ port: (event.target as HTMLInputElement).value })} /></label>
          </div>
        )}
        {oauth && (
          <div class="field">
            {!app && <Notice tone="warn">{t('mb.oauthMissing')} <a class="linkbtn" href="#/settings/oauth" onClick={props.onClose}>{t('do.open')}</a></Notice>}
            {app && (
              <Do class="btn line block" onDo={startSignIn} disabled={!draft.username.trim()}>
                <Icon name="key" size={17} />{t(saved?.readiness === 'ready' ? 'mb.signInAgain' : 'mb.signIn', { provider: draft.provider === 'gmail' ? 'Google' : 'Microsoft' })}
              </Do>
            )}
            {signIn && signIn.mode === 'paste' && (
              <div style="margin-top:12px">
                <p class="t-meta" style="margin-bottom:8px">{t('mb.signInPaste')} <a href={signIn.url} target="_blank" rel="noopener">{t('mb.signInOpen')}</a></p>
                <div class="row">
                  <input class="input mono" value={pasted} placeholder="http://localhost:8765/?code=…" aria-label={t('mb.signInPasteField')} onInput={(event) => setPasted((event.target as HTMLInputElement).value)} />
                  <Do
                    class="btn primary" disabled={!pasted.trim()}
                    onDo={async () => {
                      try {
                        const answer = await call<{ authorized?: boolean; applied?: string }>('manage_mailbox', { action: 'finish_sign_in', url: pasted.trim() });
                        if (answer.authorized) { setNote(t('mb.signInDone')); setSignIn(null); said(answer.applied, props.reload); }
                      } catch (error) { setProblem(t('mb.signInFailed', { message: (error as Error).message })); }
                    }}
                  >{t('mb.signInFinish')}</Do>
                </div>
              </div>
            )}
          </div>
        )}
        <label class="field">
          <span class="field-label">{t('mb.name')}</span>
          <input class="input" value={draft.name} maxLength={160} onInput={(event) => set({ name: (event.target as HTMLInputElement).value })} />
        </label>
        <button class="linkbtn t-meta" style="margin-top:14px" onClick={() => setMore(!more)}>{t('settings.more')}</button>
        {more && (
          <>
            <label class="field"><span class="field-label">{t('mb.fromName')}</span><input class="input" value={draft.fromName} maxLength={160} onInput={(event) => set({ fromName: (event.target as HTMLInputElement).value })} /></label>
            <label class="field">
              <span class="field-label">{t('mb.folders')}</span>
              <input class="input" value={draft.folders} placeholder="INBOX, spam" onInput={(event) => set({ folders: (event.target as HTMLInputElement).value })} />
              <span class="field-help">{t('mb.foldersHelp')}</span>
            </label>
            {draft.provider !== 'imap' && (
              <div class="row" style="margin-top:16px;align-items:flex-start">
                <label class="field grow" style="margin:0"><span class="field-label">{t('mb.host')}</span><input class="input" value={draft.host} placeholder={preset?.host ?? ''} onInput={(event) => set({ host: (event.target as HTMLInputElement).value })} /></label>
                <label class="field" style="margin:0;width:96px"><span class="field-label">{t('mb.port')}</span><input class="input" type="number" value={draft.port} placeholder="993" onInput={(event) => set({ port: (event.target as HTMLInputElement).value })} /></label>
              </div>
            )}
            <div class="row" style="margin-top:16px;align-items:flex-start">
              <label class="field grow" style="margin:0"><span class="field-label">{t('mb.smtpHost')}</span><input class="input" value={draft.smtpHost} onInput={(event) => set({ smtpHost: (event.target as HTMLInputElement).value })} /></label>
              <label class="field" style="margin:0;width:96px"><span class="field-label">{t('mb.smtpPort')}</span><input class="input" type="number" value={draft.smtpPort} placeholder="465" onInput={(event) => set({ smtpPort: (event.target as HTMLInputElement).value })} /></label>
            </div>
            <div class="setrow" style="padding:14px 0 0">
              <span class="grow">{t('mb.ssl')}</span>
              <Switch on={draft.ssl} label={t('mb.ssl')} onChange={(ssl) => set({ ssl })} />
            </div>
            <label class="field">
              <span class="field-label">{t('mb.authserv')}</span>
              <input class="input" value={draft.authservId} maxLength={255} placeholder="mx.example.com" onInput={(event) => set({ authservId: (event.target as HTMLInputElement).value })} />
              <span class="field-help">{t('mb.authservHelp')}</span>
            </label>
          </>
        )}
        <div class="setrow" style="padding:14px 0 0">
          <span class="grow t-strong">{t('mb.enabled')}</span>
          <Switch on={draft.enabled} label={t('mb.enabled')} onChange={(enabled) => set({ enabled })} />
        </div>
        {problem && <p class="field-error" role="alert" style="margin-top:12px">{problem}</p>}
        {note && <p class="ok" style="margin-top:12px">{note}</p>}
        {saved && <button class="btn quiet danger" style="margin-top:18px" onClick={() => setRemoving(true)}>{t('mb.delete')}</button>}
      </Sheet>
      <Confirm
        open={removing} title={t('mb.delete')} body={t('mb.deleteAsk', { address: saved?.username ?? '' })} yes={t('do.remove')} danger
        onClose={() => setRemoving(false)}
        onYes={async () => { const answer = await call<{ applied?: string }>('manage_mailbox', { action: 'delete', id: saved!.id }); props.onClose(); said(answer.applied, props.reload); }}
      />
    </>
  );
}

function MailboxList(props: { state: State; reload: () => void; bare?: boolean }): JSX.Element {
  const [editing, setEditing] = useState<Mailbox | 'new' | null>(null);
  // The poller's word on each mailbox: a mailbox set up right can still stop answering.
  const failing = new Set((overview.value?.mailboxes ?? []).filter((mailbox) => mailbox.failing).map((mailbox) => mailbox.address.toLowerCase()));
  // Back from the provider's sign-in, which sends the browser here with what became of it.
  useEffect(() => {
    const result = new URLSearchParams(location.search).get('oauth');
    if (!result) return;
    toast(result === 'ok' ? t('mb.signInDone') : t('mb.signInFailed', { message: result }), result === 'ok' ? {} : { bad: true });
    history.replaceState(history.state, '', `/${location.hash}`);
    props.reload();
  }, []);
  const list = (
    <>
      {props.state.mailboxes.length > 0 && (
        <div class="list">
          {props.state.mailboxes.map((mailbox) => {
            const bad = mailbox.readiness !== 'ready' && mailbox.readiness !== 'disabled';
            return (
              <button class="setrow tap" style="width:100%" key={mailbox.id} onClick={() => setEditing(mailbox)}>
                <Icon name="mail" size={19} class="ink-3" />
                <span class="grow">
                  <span class="t-strong wrap">{mailbox.name || mailbox.username}</span>
                  <span class="t-meta wrap" style="display:block">{mailbox.username} · {PROVIDER_NAMES[mailbox.provider] ?? mailbox.provider}</span>
                </span>
                {mailbox.readiness === 'ready' && failing.has(mailbox.username.toLowerCase())
                  ? <span class="chip danger">{t('mb.failing')}</span>
                  : <span class={`chip${bad ? ' warn' : mailbox.readiness === 'ready' ? ' ok' : ''}`}>{t(`mb.state.${mailbox.readiness}` as Key)}</span>}
                {mailbox.canSend === false && <span class="chip">{t('mb.cannotSend')}</span>}
                <Icon name="right" size={16} class="ink-3" />
              </button>
            );
          })}
        </div>
      )}
      <button class="btn line" style="margin-top:12px" onClick={() => setEditing('new')}><Icon name="plus" size={17} />{t('mb.add')}</button>
      <MailboxSheet state={props.state} mailbox={editing} onClose={() => setEditing(null)} reload={props.reload} />
    </>
  );
  if (props.bare) return list;
  return <div class="page"><h1 class="t-h1" style="padding:10px 2px 14px">{t('settings.mailboxes')}</h1>{list}</div>;
}

// ---- This device ----

const keyBytes = (key: string): Uint8Array => {
  const padded = key.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (key.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
};
const b64 = (buffer: ArrayBuffer | null): string => (buffer ? btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') : '');

/**
 * What this device is called in the list of devices: where it runs and in
 * what. On an iPhone every browser is WebKit and says Safari, and a Home
 * Screen app has the very user agent of the Safari tab beside it, so those are
 * read first; an iPad presents itself as a Mac, and is known by its touch.
 */
function deviceLabel(): string {
  const agent = navigator.userAgent;
  const ipad = /iPad/.test(agent) || (/Macintosh/.test(agent) && navigator.maxTouchPoints > 1);
  const device = /iPhone/.test(agent) ? 'iPhone' : ipad ? 'iPad' : /Android/.test(agent) ? 'Android' : /Mac/.test(agent) ? 'Mac' : /Windows/.test(agent) ? 'Windows' : /Linux/.test(agent) ? 'Linux' : '';
  const browser = isStandalone() ? t('push.homeScreen')
    : /Edg\/|EdgiOS\//.test(agent) ? 'Edge' : /Firefox\/|FxiOS\//.test(agent) ? 'Firefox' : /Chrome\/|CriOS\//.test(agent) ? 'Chrome' : /Safari\//.test(agent) ? 'Safari' : '';
  return [device, browser].filter(Boolean).join(' · ') || 'Browser';
}

async function currentSubscription(): Promise<PushSubscription | null> {
  try {
    const registration = await navigator.serviceWorker.ready;
    return await registration.pushManager.getSubscription();
  } catch { return null; }
}

function DevicePage(): JSX.Element {
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const [endpoint, setEndpoint] = useState<string | null | undefined>(undefined);
  const [level, setLevel] = useState<'critical' | 'warning'>('warning');
  const [codes, setCodes] = useState(true);
  const [removing, setRemoving] = useState<{ id: string; label: string } | null>(null);
  const state = useLoad(async () => {
    const subscription = supported ? await currentSubscription() : null;
    setEndpoint(subscription?.endpoint ?? null);
    const answer = await call<{ enabled: boolean; publicKey?: string; subscribed?: boolean; level?: 'critical' | 'warning'; codes?: boolean }>('push_state', subscription ? { endpoint: subscription.endpoint } : {});
    if (answer.subscribed) { setLevel(answer.level ?? 'warning'); setCodes(answer.codes !== false); }
    return answer;
  }, []);
  // Asked with this browser's own push address once it is known, so that its own line says so.
  const devices = useLoad((signal) => call<{ devices: Array<{ id: string; label: string | null; since: string; lastOkAt: string | null; level: string; codes: boolean; current?: boolean }> }>(
    'list_push_devices', endpoint ? { endpoint } : {}, signal,
  ).catch(() => ({ devices: [] })), [endpoint], { live: true });
  const [naming, setNaming] = useState<{ id: string; label: string } | null>(null);
  const rename = async (): Promise<void> => {
    if (!naming) return;
    await call('rename_push_device', { id: naming.id, label: naming.label });
    setNaming(null);
    devices.reload();
  };
  const subscribed = Boolean(state.data?.subscribed);
  const subscribe = async (nextLevel = level, nextCodes = codes): Promise<void> => {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') { toast(t('push.blocked'), { bad: true, ms: 6000 }); return; }
    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.getSubscription()
      ?? await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(state.data!.publicKey!) as BufferSource });
    await call('subscribe_push', {
      endpoint: subscription.endpoint, keys: { p256dh: b64(subscription.getKey('p256dh')), auth: b64(subscription.getKey('auth')) },
      level: nextLevel, codes: nextCodes, label: deviceLabel(),
    });
    tick();
    state.reload(); devices.reload();
  };
  const unsubscribe = async (): Promise<void> => {
    const subscription = await currentSubscription();
    if (subscription) {
      await call('unsubscribe_push', { endpoint: subscription.endpoint }).catch(() => undefined);
      await subscription.unsubscribe().catch(() => undefined);
    }
    state.reload(); devices.reload();
  };
  const secure = window.isSecureContext;
  return (
    <div class="page">
      <h1 class="t-h1" style="padding:10px 2px 14px">{t('push.title')}</h1>
      {!supported && <Notice tone="warn">{t(isApple() && !isStandalone() ? 'push.needInstall' : secure ? 'push.unsupported' : 'push.needHttps')}</Notice>}
      {supported && state.data && !state.data.enabled && <Notice>{t('push.off')}</Notice>}
      {supported && state.data?.enabled && (
        <div class="list">
          <div class="setrow">
            <span class="grow t-strong">{t('push.enable')}</span>
            <Switch on={subscribed} label={t('push.enable')} onChange={(on) => { void (on ? subscribe() : unsubscribe()).catch(sayFailed); }} />
          </div>
          {subscribed && (
            <>
              <div class="setrow" style="flex-wrap:wrap">
                <span class="grow t-strong">{t('push.level')}</span>
                <Seg<'critical' | 'warning'>
                  value={level} options={[{ value: 'critical', label: t('push.level.critical') }, { value: 'warning', label: t('push.level.warning') }]}
                  onChange={(next) => { setLevel(next); void subscribe(next, codes).catch(sayFailed); }}
                />
              </div>
              <div class="setrow">
                <span class="grow t-strong">{t('push.codes')}</span>
                <Switch on={codes} label={t('push.codes')} onChange={(next) => { setCodes(next); void subscribe(level, next).catch(sayFailed); }} />
              </div>
              <div class="setrow">
                <span class="grow t-meta">{t('push.alsoHanded')}</span>
                <Do class="btn small" onDo={async () => { if (endpoint) { await call('test_push', { endpoint }); toast(t('push.testSent')); } }}>{t('push.test')}</Do>
              </div>
            </>
          )}
        </div>
      )}
      {(devices.data?.devices.length ?? 0) > 0 && (
        <section class="section">
          <div class="section-head"><h2 class="t-label">{t('push.devices')}</h2></div>
          <div class="list">
            {devices.data!.devices.map((device) => (
              <div class="setrow" key={device.id}>
                <Icon name="device" size={19} class="ink-3" />
                <span class="grow" style="min-width:0">
                  {naming?.id === device.id ? (
                    <input
                      class="input" value={naming.label} maxLength={60} placeholder={device.label || 'Browser'} data-autofocus=""
                      aria-label={t('push.rename')}
                      onInput={(event) => setNaming({ id: device.id, label: (event.target as HTMLInputElement).value })}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') { event.preventDefault(); void rename().catch(sayFailed); }
                        // The line is given back; the page around it stays.
                        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setNaming(null); }
                      }}
                    />
                  ) : (
                    <span class="row" style="gap:8px;flex-wrap:wrap">
                      <span class="t-strong">{device.label || 'Browser'}</span>
                      {device.current && <span class="chip">{t('push.thisDevice')}</span>}
                    </span>
                  )}
                  <span class="t-meta" style="display:block">
                    {t('push.since', { when: stamp(device.since) })}{device.lastOkAt ? ` · ${t('push.lastOk', { when: stamp(device.lastOkAt) })}` : ''}
                  </span>
                </span>
                {naming?.id === device.id
                  ? <Do class="btn small" onDo={rename}>{t('do.save')}</Do>
                  : <button class="btn small quiet" onClick={() => setNaming({ id: device.id, label: device.label ?? '' })}>{t('push.rename')}</button>}
                <button class="btn small quiet danger" onClick={() => setRemoving({ id: device.id, label: device.label || 'Browser' })}>{t('do.remove')}</button>
              </div>
            ))}
          </div>
        </section>
      )}
      <Confirm
        open={Boolean(removing)} title={t('push.removeAsk', { label: removing?.label ?? '' })} yes={t('do.remove')} danger onClose={() => setRemoving(null)}
        onYes={async () => { await call('remove_push_device', { id: removing!.id }); devices.reload(); state.reload(); }}
      />
    </div>
  );
}

// ---- The password, and the system ----

function PasswordPage(): JSX.Element {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [problem, setProblem] = useState('');
  return (
    <div class="page">
      <h1 class="t-h1" style="padding:10px 2px 14px">{t('settings.password')}</h1>
      <div class="card card-pad">
        <label class="field"><span class="field-label">{t('pw.current')}</span><input class="input" type="password" autocomplete="current-password" value={current} onInput={(event) => setCurrent((event.target as HTMLInputElement).value)} /></label>
        <label class="field">
          <span class="field-label">{t('pw.new')}</span>
          <input class="input" type="password" autocomplete="new-password" minLength={10} value={next} onInput={(event) => setNext((event.target as HTMLInputElement).value)} />
          {problem && <span class="field-error" role="alert">{problem}</span>}
        </label>
        <Do
          class="btn primary" disabled={!current || next.length < 10}
          onDo={async () => {
            setProblem('');
            try {
              await auth('/password', { current, next });
              setCurrent(''); setNext('');
              toast(t('pw.changed'), { ms: 5000 });
            } catch (error) {
              const failure = error as ApiError;
              setProblem(failure.status === 401 ? t('pw.wrong') : failure.code === 'too_short' ? t('pw.short', { n: 10 }) : failure.message);
            }
          }}
        ><span>{t('pw.change')}</span></Do>
      </div>
      <section class="section">
        <Do class="btn line" onDo={async () => { const answer = await auth<{ ended: number }>('/sessions/end-others'); toast(t('pw.ended', { n: answer.ended ?? 0 })); }}>{t('pw.endOthers')}</Do>
      </section>
    </div>
  );
}

function SystemPage(): JSX.Element {
  const now = overview.value;
  const dead = useLoad((signal) => call<{ deadLetters: Array<{ deadKey: string; account: string; folder: string; subject: string | null; reason: string; createdAt: string }> }>('list_dead_letters', {}, signal), [], { live: true });
  const health = useLoad((signal) => call<Record<string, unknown>>('health', {}, signal), [], { live: true });
  if (!now) return <div class="page"><Spinner /></div>;
  const llm = health.data?.['llm'] as { configured?: boolean; failing?: boolean } | undefined;
  const rows: Array<[string, string, string?]> = [
    [t('sys.version'), now.version],
    [t('sys.lastPoll'), now.lastPollAt ? `${ago(now.lastPollAt)} · ${t('sys.every', { n: Math.round(now.pollIntervalSeconds / 60) })}` : t('time.never')],
    [t('sys.model'), llm ? t(llm.configured === false ? 'sys.modelNone' : llm.failing ? 'sys.modelFailing' : 'sys.modelOk') : '—', llm?.failing ? 'danger' : ''],
    [t('sys.outbox'), String(now.outboxPending), now.outboxPending ? 'warn' : ''],
    [t('sys.digest'), now.digest.enabled ? `${now.digest.nextAt ? stamp(now.digest.nextAt) : '—'} · ${t('sys.digestPending', { n: now.digest.pending })}` : t('sys.digestOff')],
  ];
  return (
    <div class="page">
      <h1 class="t-h1" style="padding:10px 2px 14px">{t('settings.system')}</h1>
      <div class="list">
        {rows.map(([label, value, tone]) => <div class="setrow" key={label}><span class="grow">{label}</span><span class={`t-strong ${tone ?? ''}`}>{value}</span></div>)}
      </div>
      {(dead.error || health.error) && (
        <div style="margin-top:10px">
          <Notice tone="warn">{(dead.error ?? health.error) instanceof Error ? ((dead.error ?? health.error) as Error).message : t('error.generic', { message: '' })}</Notice>
        </div>
      )}
      <section class="section">
        <div class="section-head"><h2 class="t-label">{t('sys.mailboxes')}</h2></div>
        <div class="list">
          {now.mailboxes.map((mailbox) => (
            <div class="setrow" key={mailbox.address}>
              <span class={`dot ${mailbox.failing ? 'critical' : 'ok'}`} />
              <span class="grow">
                <span class="t-strong wrap">{mailbox.name || mailbox.address}</span>
                {mailbox.failing && mailbox.fix && <span class="t-meta wrap" style="display:block">{t(`mb.fix.${mailbox.fix}` as Key)}</span>}
              </span>
              <span class="t-meta">{mailbox.lastSuccessAt ? ago(mailbox.lastSuccessAt) : ''}</span>
            </div>
          ))}
          {now.mailboxes.length === 0 && <div class="card-pad ink-3">{t('settings.mailboxes.none')}</div>}
        </div>
      </section>
      {(dead.data?.deadLetters.length ?? 0) > 0 && (
        <section class="section">
          <div class="section-head"><h2 class="t-label">{t('sys.deadLetters')}</h2><span class="count">{dead.data!.deadLetters.length}</span></div>
          <div class="list">
            {dead.data!.deadLetters.map((letter) => (
              <div class="setrow" key={letter.deadKey}>
                <span class="grow">
                  <span class="t-strong wrap">{letter.subject || '—'}</span>
                  <span class="t-meta wrap" style="display:block">{letter.account} · {letter.folder} · {letter.reason}</span>
                </span>
                <Do class="btn small" onDo={async () => { await call('retry_dead_letter', { deadKey: letter.deadKey }); dead.reload(); }}>{t('sys.retry')}</Do>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

// ---- The first run ----

function Setup(props: { state: State; reload: () => void }): JSX.Element {
  const ready = props.state.mailboxes.filter((mailbox) => mailbox.readiness === 'ready').length;
  const model = props.state.settings.find((field) => field.key === 'LLM_API_KEY')?.set;
  const notify = props.state.settings.some((field) => (field.key === 'FEISHU_WEBHOOK_URL' || field.key === 'WEBHOOK_URL') && (field.set || field.value));
  const [starting, setStarting] = useState(false);
  const step = (n: number, done: boolean, title: string, help: string, body: JSX.Element | null): JSX.Element => (
    <div class="card card-pad">
      <div class="row" style="align-items:flex-start">
        <span class={`ring${done ? ' done' : ''}`} aria-hidden="true" style={done ? undefined : 'color:var(--ink-3);font-size:12px;font-weight:700'}>{done ? <Icon name="check" /> : n}</span>
        <div class="grow"><div class="t-h2">{title}</div><p class="t-meta" style="margin-top:2px">{help}</p>{body && <div style="margin-top:12px">{body}</div>}</div>
      </div>
    </div>
  );
  return (
    <div class="page">
      <header class="lede"><h1 class="t-display">{t('setup.title')}</h1><p class="lede-sub">{t('setup.intro')}</p></header>
      {step(1, ready > 0, ready > 0 ? count('setup.step.mailboxDone', ready) : t('setup.step.mailbox'), t('setup.step.mailboxHelp'), <MailboxList state={props.state} reload={props.reload} bare />)}
      {step(2, Boolean(model), t(model ? 'setup.step.modelDone' : 'setup.step.model'), t('setup.step.modelHelp'), <a class="btn small line" href="#/settings/ai">{t(model ? 'do.edit' : 'do.add')}</a>)}
      {step(3, notify, t(notify ? 'setup.step.notifyDone' : 'setup.step.notify'), t('setup.step.notifyHelp'), <a class="btn small line" href="#/settings/notifications">{t(notify ? 'do.edit' : 'do.add')}</a>)}
      <div style="margin-top:18px">
        {starting && <Notice>{t('setup.starting')}</Notice>}
        {!starting && (
          <Do
            class="btn primary block" disabled={ready === 0}
            onDo={async () => { await call('finish_setup', {}); setStarting(true); void seeRestartThrough(() => { go('#/'); location.reload(); }); }}
          >{t('setup.start')}</Do>
        )}
        {ready === 0 && <p class="t-meta" style="margin-top:8px;text-align:center">{t('setup.needMailbox')}</p>}
      </div>
    </div>
  );
}

export function Settings(props: { setup?: boolean }): JSX.Element {
  const section = route.value.rest[0];
  const loaded = useLoad((signal) => call<State>('get_settings', { language: lang.value }, signal), [lang.value]);
  if (section === 'device') return <DevicePage />;
  if (section === 'password') return <PasswordPage />;
  if (section === 'system') return <SystemPage />;
  if (!loaded.data) {
    return <div class="page">{loaded.error ? <Notice tone="warn">{t('error.generic', { message: (loaded.error as Error).message })} <button class="linkbtn" onClick={loaded.reload}>{t('do.retry')}</button></Notice> : <Spinner />}</div>;
  }
  const state = loaded.data;
  if (section === 'mailboxes') return <MailboxList state={state} reload={loaded.reload} />;
  if (section && state.settings.some((field) => field.section === section)) return <SectionPage section={section} state={state} reload={loaded.reload} />;
  if (props.setup && !section) return <Setup state={state} reload={loaded.reload} />;

  const now = overview.value;
  const sections = SECTION_ORDER.filter((id) => state.settings.some((field) => field.section === id));
  const problems = state.mailboxes.filter((mailbox) => mailbox.readiness !== 'ready' && mailbox.readiness !== 'disabled').length;
  const row = (href: string, icon: IconName, title: string, sub?: string, tone?: string): JSX.Element => (
    <a class="setrow tap" href={href} style="color:inherit;text-decoration:none" key={href}>
      <Icon name={icon} size={19} class="ink-3" />
      <span class="grow"><span class="t-strong">{title}</span>{sub && <span class={`t-meta ${tone ?? ''}`} style="display:block">{sub}</span>}</span>
      <Icon name="right" size={16} class="ink-3" />
    </a>
  );
  return (
    <div class="page">
      <h1 class="t-h1" style="padding:10px 2px 14px">{t('place.settings')}</h1>
      <div class="list">
        {row(hashOf({ place: 'settings', rest: ['mailboxes'] }), 'mail', t('settings.mailboxes'),
          state.mailboxes.length ? `${count('settings.mailboxes.count', state.mailboxes.length)}${problems ? ` · ${t('settings.mailboxes.problems', { n: problems })}` : ''}` : t('settings.mailboxes.none'), problems ? 'warn' : '')}
        {row('#/agents', 'agents', t('place.agents'), t('agents.lede'))}
        {row(hashOf({ place: 'settings', rest: ['device'] }), 'device', t('settings.device'))}
      </div>
      <section class="section">
        <div class="list">
          {sections.map((id) => row(hashOf({ place: 'settings', rest: [id] }), SECTION_ICON[id] ?? 'settings', state.settings.find((field) => field.section === id)!.sectionTitle))}
        </div>
      </section>
      <section class="section">
        <div class="list">
          {session.value?.password && row(hashOf({ place: 'settings', rest: ['password'] }), 'key', t('settings.password'))}
          {row(hashOf({ place: 'settings', rest: ['system'] }), 'server', t('settings.system'),
            now ? (now.mode === 'setup' ? t('settings.system.setup') : now.mode === 'idle' ? t('settings.system.idle') : t('settings.system.ok', { when: ago(now.lastPollAt) })) : undefined)}
        </div>
      </section>
      {now && <p class="t-micro" style="margin-top:16px;text-align:center">mailsift {now.version}</p>}
    </div>
  );
}
