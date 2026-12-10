/**
 * Agents: who works this mailbox, and the leash.
 *
 * Each agent is shown with what it may do, on which rung, and what it has
 * been doing. Moving a rung holds from the agent's next call. Making an
 * agent, giving it a new token and taking the token away are here and at
 * the server's own command line, and nowhere an agent can reach.
 */
import type { JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { call } from '../lib/api.ts';
import { startCompose } from '../lib/compose.ts';
import { t } from '../lib/i18n.ts';
import type { Key } from '../lib/strings.ts';
import { go, hashOf, openMessage, refreshOverview, route, sayFailed, toast, type Proposal } from '../lib/state.ts';
import { ago, copyText, tick } from '../lib/util.ts';
import { Icon } from '../ui/icons.tsx';
import { Actor, Confirm, Do, Empty, Notice, Seg, Sheet, Spinner, useLoad } from '../ui/kit.tsx';
import { AskCard } from '../ui/mail.tsx';
import type { Entry } from '../ui/story.tsx';
import { fold, Line } from './activity.tsx';

type Mode = 'off' | 'ask' | 'on';
const GRANTS = ['triage', 'organize', 'delete', 'send', 'escalate', 'rules', 'settings', 'codes'] as const;
type Grant = (typeof GRANTS)[number];
const ROLES = ['assistant', 'operator', 'apprentice', 'observer'] as const;

interface Agent {
  name: string; note: string; grants: Record<Grant, Mode>; role: string; active: boolean; wakeUrl: string; wakeTokenSet: boolean;
  createdAt: string; revokedAt: string | null; expiresAt: string | null; lastSeenAt: string | null; lastWakeAt: string | null; lastWakeOk: boolean | null; lastWakeError: string | null;
  listening: boolean; taken: number; proposals: number; week: { done: number; asked: number; refused: number; failed: number; handed: number };
}
interface Listing {
  agents: Agent[]; firstLook: { holdSeconds: number; takenForMinutes: number; held: boolean }; instructions: string;
  roles: Record<string, Record<Grant, Mode>>;
}

function stateWords(agent: Agent): string {
  if (!agent.active) return t('agents.revoked');
  if (agent.listening) return `${t('agents.listening')} · ${agent.lastSeenAt ? t('agents.seen', { when: ago(agent.lastSeenAt) }) : t('agents.notSeen')}`;
  return agent.lastSeenAt ? t('agents.seen', { when: ago(agent.lastSeenAt) }) : t('agents.notSeen');
}

/** A token, shown the one time it can be, with the three ways to hand it to an agent. */
function TokenSheet(props: { made: { name: string; token: string } | null; onClose: () => void }): JSX.Element | null {
  const [copied, setCopied] = useState('');
  if (!props.made) return null;
  const { name, token } = props.made;
  const origin = location.origin;
  const copy = async (what: string, text: string): Promise<void> => {
    if (await copyText(text)) { tick(); setCopied(what); window.setTimeout(() => setCopied(''), 1600); }
  };
  const snippets: Array<[Key, string]> = [
    ['agents.connectMcp', `claude mcp add --transport http mailsift ${origin}/mcp --header "Authorization: Bearer ${token}"`],
    ['agents.connectHttp', `curl -s ${origin}/v1/list_work -H "Authorization: Bearer ${token}" -H "Content-Type: application/json" -d '{}'`],
    ['agents.connectCli', `MAILSIFT_URL=${origin} MAILSIFT_TOKEN=${token} node dist/src/main.js call whoami`],
  ];
  return (
    <Sheet open onClose={props.onClose} title={t('agents.made', { name })} foot={<button class="btn primary grow" onClick={props.onClose}>{t('do.done')}</button>}>
      <Notice tone="warn" icon="key">{t('agents.tokenOnce')}</Notice>
      <label class="field" style="margin-top:14px">
        <span class="field-label">{t('agents.token')}</span>
        <div class="row">
          <input class="input mono" readOnly value={token} onFocus={(event) => (event.target as HTMLInputElement).select()} />
          <button class="btn" onClick={() => { void copy('token', token); }}>{copied === 'token' ? t('do.copied') : t('do.copy')}</button>
        </div>
      </label>
      <h3 class="t-label" style="margin:18px 0 8px">{t('agents.connect')}</h3>
      <div class="stack">
        {snippets.map(([label, text]) => (
          <div key={label}>
            <div class="between" style="margin-bottom:4px">
              <span class="t-meta">{t(label)}</span>
              <button class="linkbtn t-meta" onClick={() => { void copy(label, text); }}>{copied === label ? t('do.copied') : t('do.copy')}</button>
            </div>
            <pre class="snippet">{text}</pre>
          </div>
        ))}
      </div>
    </Sheet>
  );
}

function AddSheet(props: { open: boolean; onClose: () => void; onMade: (made: { name: string; token: string }) => void }): JSX.Element {
  const [name, setName] = useState('');
  const [role, setRole] = useState<string>('assistant');
  const [note, setNote] = useState('');
  const [problem, setProblem] = useState('');
  const valid = /^[a-z0-9][a-z0-9_-]{0,31}$/.test(name);
  return (
    <Sheet
      open={props.open} onClose={props.onClose} title={t('agents.add')}
      foot={<>
        <button class="btn quiet grow" onClick={props.onClose}>{t('do.cancel')}</button>
        <Do
          class="btn primary grow" disabled={!valid}
          onDo={async () => {
            setProblem('');
            try {
              const made = await call<{ token: string; agent: Agent }>('make_agent', { name, role, ...(note.trim() ? { note: note.trim() } : {}) });
              props.onMade({ name: made.agent.name, token: made.token });
              setName(''); setNote('');
            } catch (error) { setProblem((error as Error).message); }
          }}
        >{t('agents.add')}</Do>
      </>}
    >
      <label class="field">
        <span class="field-label">{t('agents.name')}</span>
        <input class="input" value={name} autocapitalize="off" autocorrect="off" spellcheck={false} maxLength={32} placeholder="hermes" onInput={(event) => setName((event.target as HTMLInputElement).value.toLowerCase())} />
        <span class="field-help">{t('agents.nameHelp')}</span>
        {problem && <span class="field-error">{problem}</span>}
      </label>
      <div class="field">
        <span class="field-label">{t('agents.role')}</span>
        <div class="list">
          {ROLES.map((entry) => (
            <button class="setrow tap" style="width:100%" key={entry} aria-pressed={role === entry} onClick={() => setRole(entry)}>
              <span class={`ring${role === entry ? ' done' : ''}`} aria-hidden="true"><Icon name="check" /></span>
              <span class="grow">
                <span class="t-strong">{t(`agents.role.${entry}` as Key)}</span>
                <span class="t-meta" style="display:block">{t(`agents.role.${entry}.help` as Key)}</span>
              </span>
            </button>
          ))}
        </div>
      </div>
      <label class="field">
        <span class="field-label">{t('agents.note')}</span>
        <input class="input" value={note} maxLength={300} placeholder={t('agents.notePlaceholder')} onInput={(event) => setNote((event.target as HTMLInputElement).value)} />
      </label>
    </Sheet>
  );
}

/** What every agent is told first, and how long they have before the owner is told. */
function Standing(props: { listing: Listing; onSaved: () => void }): JSX.Element {
  const { listing } = props;
  const [text, setText] = useState(listing.instructions);
  const [hold, setHold] = useState(String(listing.firstLook.holdSeconds));
  const [kept, setKept] = useState(String(listing.firstLook.takenForMinutes));
  const reset = (): void => {
    setText(listing.instructions); setHold(String(listing.firstLook.holdSeconds)); setKept(String(listing.firstLook.takenForMinutes));
  };
  useEffect(reset, [listing.instructions, listing.firstLook.holdSeconds, listing.firstLook.takenForMinutes]);
  const dirty = text !== listing.instructions || Number(hold) !== listing.firstLook.holdSeconds || Number(kept) !== listing.firstLook.takenForMinutes;
  const listening = listing.agents.filter((agent) => agent.listening).map((agent) => agent.name);
  return (
    <section class="section">
      <div class="card card-pad">
        <label class="field">
          <span class="field-label">{t('agents.instructions')}</span>
          <textarea class="textarea" rows={4} maxLength={4000} value={text} placeholder={t('agents.instructionsPlaceholder')} onInput={(event) => setText((event.target as HTMLTextAreaElement).value)} />
          <span class="field-help">{t('agents.instructionsHelp')}</span>
        </label>
        <label class="field">
          <span class="field-label">{t('agents.firstLook')}</span>
          <div class="row">
            <select class="select" style="max-width:260px" value={hold} onChange={(event) => setHold((event.target as HTMLSelectElement).value)}>
              {[0, 30, 60, 120, 180, 300, 600].concat([0, 30, 60, 120, 180, 300, 600].includes(Number(hold)) ? [] : [Number(hold)]).sort((a, b) => a - b).map((seconds) => (
                <option value={String(seconds)} key={seconds}>{seconds === 0 ? t('agents.firstLookOff') : t('agents.firstLookSeconds', { n: seconds })}</option>
              ))}
            </select>
          </div>
          <span class="field-help">
            {t('agents.firstLookHelp')}{' '}
            {Number(hold) > 0 && (listening.length ? t('agents.firstLookOn', { names: listening.join(', ') }) : t('agents.firstLookIdle'))}
          </span>
        </label>
        <label class="field">
          <span class="field-label">{t('agents.keptFor')}</span>
          <div class="row">
            <select class="select" style="max-width:260px" value={kept} onChange={(event) => setKept((event.target as HTMLSelectElement).value)}>
              {[5, 10, 15, 30, 60, 120, 240].concat([5, 10, 15, 30, 60, 120, 240].includes(Number(kept)) ? [] : [Number(kept)]).sort((a, b) => a - b).map((minutes) => (
                <option value={String(minutes)} key={minutes}>{t('agents.keptMinutes', { n: minutes })}</option>
              ))}
            </select>
          </div>
          <span class="field-help">{t('agents.keptHelp')}</span>
        </label>
        {dirty && (
          <div class="row" style="margin-top:14px">
            <Do
              class="btn primary"
              onDo={async () => {
                await call('update_settings', { values: { AGENT_INSTRUCTIONS: text, AGENT_HOLD_SECONDS: hold, AGENT_TAKEN_MINUTES: kept } });
                toast(t('do.saved'));
                props.onSaved();
              }}
            >{t('do.save')}</Do>
            <button class="btn quiet" onClick={reset}>{t('do.cancel')}</button>
          </div>
        )}
      </div>
    </section>
  );
}

function AgentCard(props: { agent: Agent }): JSX.Element {
  const { agent } = props;
  return (
    <a class="card card-pad" href={hashOf({ place: 'agents', rest: [agent.name] })} style="display:block;color:inherit;text-decoration:none">
      <div class="row">
        <Actor actor={`agent:${agent.name}`} big nameless />
        <div class="grow">
          <div class="row" style="gap:8px;flex-wrap:wrap">
            <span class="t-h2">{agent.name}</span>
            <span class={`chip${agent.active ? ' agent' : ''}`}>{agent.active ? t(`agents.role.${agent.role}` as Key) : t('agents.revoked')}</span>
          </div>
          <div class="t-meta">{agent.listening && <span class="dot ok" style="margin-right:6px" />}{stateWords(agent)}</div>
        </div>
        <Icon name="right" size={17} class="ink-3" />
      </div>
      {agent.note && <p class="t-meta" style="margin-top:8px">{agent.note}</p>}
      {agent.active && (
        <div class="mail-meta" style="margin-top:10px">
          <span>{t('agents.tally', { done: agent.week.done, asked: agent.week.asked, handed: agent.week.handed })}</span>
          <span class="sep">{t('agents.tallyWeek')}</span>
          {agent.taken > 0 && <span class="chip agent">{t('agents.has', { n: agent.taken })}</span>}
          {agent.proposals > 0 && <span class="chip warn">{t('agents.asks', { n: agent.proposals })}</span>}
          {agent.expiresAt && <span class="chip">{t('agents.expires')} {agent.expiresAt.slice(0, 10)}</span>}
        </div>
      )}
    </a>
  );
}

function AgentPage(props: { name: string; listing: Listing; reload: () => void; onToken: (made: { name: string; token: string }) => void }): JSX.Element {
  const agent = props.listing.agents.find((entry) => entry.name === props.name);
  const [asking, setAsking] = useState<'' | 'revoke' | 'token' | 'forget'>('');
  const [wakeUrl, setWakeUrl] = useState(agent?.wakeUrl ?? '');
  const [wakeToken, setWakeToken] = useState('');
  const [expiryDate, setExpiryDate] = useState(agent?.expiresAt?.slice(0, 10) ?? '');
  useEffect(() => { setWakeUrl(agent?.wakeUrl ?? ''); setWakeToken(''); setExpiryDate(agent?.expiresAt?.slice(0, 10) ?? ''); }, [agent?.wakeUrl, agent?.expiresAt, props.name]);
  const expiryIso = expiryDate ? new Date(`${expiryDate}T23:59:59`).toISOString() : null;
  const expiryChanged = expiryIso !== (agent?.expiresAt ?? null);
  const actor = `agent:${props.name}`;
  const recent = useLoad((signal) => call<{ activity: Entry[] }>('list_activity', { actor, limit: 30 }, signal), [props.name], { live: true });
  const asks = useLoad((signal) => call<{ proposals: Proposal[] }>('list_proposals', { status: 'pending' }, signal), [props.name], { live: true });
  if (!agent) return <div class="page"><Empty icon="agents" title={t('error.NOT_FOUND')} /></div>;

  const changed = (): void => { props.reload(); void refreshOverview().catch(() => undefined); };
  const move = async (patch: Partial<Record<Grant, Mode>> | { role: string }): Promise<void> => {
    try {
      const answer = await call<{ released: number }>('set_grants', { name: agent.name, ...('role' in patch ? { role: patch.role } : { grants: patch }) });
      tick();
      if (answer.released) toast(t('agents.released', { n: answer.released }));
      changed();
    } catch (error) { sayFailed(error); }
  };
  const mine = (asks.data?.proposals ?? []).filter((proposal) => proposal.agent === agent.name);

  return (
    <div class="page">
      <div class="row" style="padding:12px 2px 4px">
        <Actor actor={actor} big nameless />
        <div class="grow">
          <h1 class="t-h1">{agent.name}</h1>
          <div class="t-meta">{agent.listening && <span class="dot ok" style="margin-right:6px" />}{stateWords(agent)}</div>
        </div>
      </div>
      {agent.note && <p class="ink-2" style="padding:4px 2px">{agent.note}</p>}

      {!agent.active && (
        <div class="stack" style="margin-top:12px">
          <Notice tone="warn">{t('agents.revoked')}</Notice>
          <div class="row">
            <Do class="btn primary" onDo={async () => { const made = await call<{ token: string }>('make_agent', { name: agent.name }); props.onToken({ name: agent.name, token: made.token }); changed(); }}>{t('agents.restore')}</Do>
            <button class="btn quiet danger" onClick={() => setAsking('forget')}>{t('agents.forget')}</button>
          </div>
        </div>
      )}

      {agent.active && (
        <>
          <section class="section">
            <div class="section-head">
              <h2 class="t-label">{t('agents.grants')}</h2>
              <select class="select" style="width:auto;min-height:32px;padding:4px 30px 4px 10px;font-size:13px" value="" onChange={(event) => { const role = (event.target as HTMLSelectElement).value; if (role) void move({ role }); }}>
                <option value="">{t('agents.setRole')}</option>
                {ROLES.map((role) => <option value={role} key={role}>{t(`agents.role.${role}` as Key)}</option>)}
              </select>
            </div>
            <div class="list">
              {GRANTS.map((grant) => (
                <div class="setrow" key={grant} style="flex-wrap:wrap">
                  <div class="grow" style="min-width:180px">
                    <div class="t-strong">{t(`agents.grant.${grant}` as Key)}</div>
                    <div class="t-meta">{t(`agents.grant.${grant}.help` as Key)}</div>
                  </div>
                  <Seg<Mode>
                    value={agent.grants[grant]} label={t(`agents.grant.${grant}` as Key)}
                    options={(grant === 'codes' ? ['off', 'on'] as Mode[] : ['off', 'ask', 'on'] as Mode[]).map((mode) => ({ value: mode, label: t(`agents.rung.${mode}` as Key), class: mode }))}
                    onChange={(mode) => { void move({ [grant]: mode }); }}
                  />
                </div>
              ))}
            </div>
          </section>

          {mine.length > 0 && (
            <section class="section">
              <div class="section-head"><h2 class="t-label">{t('agents.itsAsks')}</h2><span class="count">{mine.length}</span></div>
              {mine.map((proposal) => (
                <AskCard
                  key={proposal.id} proposal={proposal} onOpenMail={(key) => openMessage(key)} onDecided={() => { asks.reload(); changed(); }}
                  onEdit={(asked) => startCompose({ mode: asked.args?.['forward'] ? 'forward' : asked.args?.['replyTo'] ? 'reply' : 'new', messageId: (asked.args?.['replyTo'] ?? asked.args?.['forward']) as string | undefined, proposal: asked })}
                />
              ))}
            </section>
          )}

          <section class="section">
            <div class="section-head"><h2 class="t-label">{t('agents.wake')}</h2></div>
            <div class="card card-pad">
              <p class="t-meta" style="margin-bottom:12px">{t('agents.wakeHelp')}</p>
              <label class="field">
                <span class="field-label">{t('agents.wakeUrl')}</span>
                <input class="input" type="url" inputMode="url" value={wakeUrl} placeholder="https://agent.example/hooks/mailsift" onInput={(event) => setWakeUrl((event.target as HTMLInputElement).value)} />
              </label>
              <label class="field">
                <span class="field-label">{t('agents.wakeToken')}</span>
                <input class="input" type="password" autocomplete="off" value={wakeToken} placeholder={agent.wakeTokenSet ? t('agents.wakeTokenSet') : ''} onInput={(event) => setWakeToken((event.target as HTMLInputElement).value)} />
              </label>
              <div class="row" style="margin-top:14px;flex-wrap:wrap">
                <Do
                  class="btn primary" disabled={wakeUrl === agent.wakeUrl && !wakeToken}
                  onDo={async () => { await call('update_agent', { name: agent.name, wakeUrl: wakeUrl.trim(), ...(wakeToken ? { wakeToken } : {}) }); toast(t('do.saved')); changed(); }}
                >{t('do.save')}</Do>
                {agent.wakeUrl && (
                  <Do
                    class="btn"
                    onDo={async () => {
                      const answer = await call<{ delivered: boolean; error?: string }>('test_wake', { name: agent.name });
                      toast(answer.delivered ? t('agents.wakeOk') : t('agents.wakeBad', { error: answer.error ?? '' }), answer.delivered ? {} : { bad: true, ms: 6000 });
                      changed();
                    }}
                  >{t('agents.wakeTest')}</Do>
                )}
              </div>
              <p class="t-micro" style="margin-top:10px">
                {agent.wakeUrl
                  ? (agent.lastWakeAt ? `${t('agents.wakeLast', { when: ago(agent.lastWakeAt) })}${agent.lastWakeOk === false ? ` · ${agent.lastWakeError ?? ''}` : ''}` : '')
                  : t('agents.wakeNone')}
              </p>
            </div>
          </section>

          <section class="section">
            <div class="section-head"><h2 class="t-label">{t('agents.expires')}</h2></div>
            <div class="stack" style="gap:10px">
              <p class="t-meta">{t('agents.expiresHelp')}</p>
              <div class="field">
                <span class="field-label">{t('agents.expires')}</span>
                <input class="input" type="date" value={expiryDate} onInput={(event) => setExpiryDate((event.target as HTMLInputElement).value)} />
              </div>
              <div><Do
                class="btn primary" disabled={!expiryChanged}
                onDo={async () => { await call('update_agent', { name: agent.name, expiresAt: expiryIso }); toast(t('do.saved')); changed(); }}
              >{t('do.save')}</Do></div>
            </div>
          </section>

          <section class="section">
            <div class="row" style="flex-wrap:wrap">
              <button class="btn" onClick={() => setAsking('token')}><Icon name="key" size={17} />{t('agents.newToken')}</button>
              <button class="btn line danger" onClick={() => setAsking('revoke')}>{t('agents.revoke')}</button>
            </div>
          </section>
        </>
      )}

      <section class="section">
        <div class="section-head"><h2 class="t-label">{t('agents.recent')}</h2></div>
        {recent.loading && !recent.data && <Spinner />}
        {recent.data && recent.data.activity.length === 0 && <p class="t-meta" style="padding:0 2px">{t('activity.emptyAgents')}</p>}
        {recent.data && recent.data.activity.length > 0 && <div class="list">{fold(recent.data.activity).map((one) => <Line key={one.first.id} fold={one} />)}</div>}
      </section>

      <Confirm
        open={asking === 'revoke'} title={t('agents.revoke')} body={t('agents.revokeAsk', { name: agent.name })} yes={t('agents.revoke')} danger
        onClose={() => setAsking('')} onYes={async () => { await call('revoke_agent', { name: agent.name }); changed(); }}
      />
      <Confirm
        open={asking === 'token'} title={t('agents.newToken')} body={t('agents.newTokenAsk')} yes={t('agents.newToken')}
        onClose={() => setAsking('')} onYes={async () => { const made = await call<{ token: string }>('make_agent', { name: agent.name }); props.onToken({ name: agent.name, token: made.token }); changed(); }}
      />
      <Confirm
        open={asking === 'forget'} title={t('agents.forget')} yes={t('agents.forget')} danger
        onClose={() => setAsking('')} onYes={async () => { await call('forget_agent', { name: agent.name }); go('#/agents', true); changed(); }}
      />
    </div>
  );
}

export function Agents(): JSX.Element {
  const name = route.value.rest[0];
  const [adding, setAdding] = useState(false);
  const [made, setMade] = useState<{ name: string; token: string } | null>(null);
  const loaded = useLoad((signal) => call<Listing>('list_agents', {}, signal), [], { live: true });
  if (!loaded.data) {
    return <div class="page">{loaded.error ? <Notice tone="warn">{t('error.generic', { message: (loaded.error as Error).message })}</Notice> : <Spinner />}</div>;
  }
  const listing = loaded.data;
  if (name) {
    return <><AgentPage name={name} listing={listing} reload={loaded.reload} onToken={setMade} /><TokenSheet made={made} onClose={() => setMade(null)} /></>;
  }
  const active = listing.agents.filter((agent) => agent.active);
  const revoked = listing.agents.filter((agent) => !agent.active);
  return (
    <div class="page">
      <div class="between" style="padding:10px 2px 4px">
        <h1 class="t-h1">{t('place.agents')}</h1>
        <button class="btn primary" onClick={() => setAdding(true)}><Icon name="plus" size={17} />{t('agents.add')}</button>
      </div>
      <p class="t-meta" style="padding:0 2px 14px">{t('agents.lede')}</p>

      {listing.agents.length === 0 && (
        <div class="card card-pad">
          <div class="stack" style="gap:12px">
            {(['agents.explain1', 'agents.explain2', 'agents.explain3'] as const).map((key, index) => (
              <div class="row" style="align-items:flex-start" key={key}>
                <span class="tile agent" aria-hidden="true"><Icon name={index === 0 ? 'key' : index === 1 ? 'settings' : 'hand'} /></span>
                <span class="grow ink-2">{t(key)}</span>
              </div>
            ))}
          </div>
        </div>
      )}
      {active.map((agent) => <AgentCard key={agent.name} agent={agent} />)}

      <Standing listing={listing} onSaved={loaded.reload} />

      {revoked.length > 0 && (
        <section class="section">
          <div class="section-head"><h2 class="t-label">{t('agents.revoked')}</h2></div>
          {revoked.map((agent) => <AgentCard key={agent.name} agent={agent} />)}
        </section>
      )}

      <AddSheet open={adding} onClose={() => setAdding(false)} onMade={(next) => { setAdding(false); setMade(next); loaded.reload(); void refreshOverview().catch(() => undefined); }} />
      <TokenSheet made={made} onClose={() => { const name = made?.name; setMade(null); if (name) go(hashOf({ place: 'agents', rest: [name] })); }} />
    </div>
  );
}
