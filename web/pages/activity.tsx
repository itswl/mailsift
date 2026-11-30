/**
 * Activity: what the agents, the owner and mailsift did, as one timeline.
 *
 * Newest first, by day. Each line says who, what, to which message and, in
 * their own words, why. What an agent did not do alone reads as that: it
 * asked, or it was refused. Neighbouring lines that say the same thing of
 * different messages fold into one with a count, so a morning of filing is
 * a line and not a page.
 */
import type { JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { call } from '../lib/api.ts';
import { t } from '../lib/i18n.ts';
import type { Key } from '../lib/strings.ts';
import { go, hashOf, overview, route } from '../lib/state.ts';
import { clock, dayKey, dayLabel } from '../lib/util.ts';
import { Actor, Empty, Notice, Spinner, useLoad } from '../ui/kit.tsx';
import { aboutWords, didWords, type Entry } from '../ui/story.tsx';

type Who = 'all' | 'agents' | 'owner' | 'mailsift';

/** Lines that say the same thing, one after another, as one line. */
interface Fold { first: Entry; rest: Entry[]; words: string }

function fold(entries: Entry[]): Fold[] {
  const out: Fold[] = [];
  for (const entry of entries) {
    const words = didWords(entry);
    const last = out[out.length - 1];
    if (last && last.first.actor === entry.actor && last.words === words && last.first.outcome === entry.outcome
      && (last.first.reason ?? '') === (entry.reason ?? '') && dayKey(last.first.at) === dayKey(entry.at) && entry.key && last.first.key) {
      last.rest.push(entry);
    } else out.push({ first: entry, rest: [], words });
  }
  return out;
}

export function Line(props: { fold: Fold }): JSX.Element {
  const { first, rest, words } = props.fold;
  const [open, setOpen] = useState(false);
  const about = aboutWords(first);
  const tone = first.outcome === 'refused' || first.outcome === 'failed' ? 'danger' : first.outcome === 'asked' ? 'warn' : '';
  const all = [first, ...rest];
  return (
    <div class="tl">
      <Actor actor={first.actor} nameless />
      <div class="tl-body">
        <div class="tl-what">
          <span class="t-strong"><Actor actor={first.actor} /></span>
          <span class={tone}>{words}</span>
          {rest.length > 0 && <button class="chip" onClick={() => setOpen(!open)}>{t('activity.times', { n: all.length })}</button>}
          <span class="when">{clock(first.at)}</span>
        </div>
        {rest.length === 0 && about && (first.key
          ? <a class="tl-mail clip" href={hashOf({ place: 'activity', message: first.key })}>{about}</a>
          : <span class="tl-mail clip">{about}</span>)}
        {rest.length === 0 && !about && first.target && !first.key && first.op !== 'manage_mail' && !first.target.startsWith('{') && <span class="tl-mail clip">{first.target}</span>}
        {open && all.map((entry) => (
          entry.key
            ? <a class="tl-mail clip" key={entry.id} href={hashOf({ place: 'activity', message: entry.key })}>{aboutWords(entry) || entry.key}</a>
            : null
        ))}
        {first.detail?.['moved'] && <div class="tl-why">{Object.entries(first.detail['moved'] as Record<string, string>).map(([grant, move]) => `${t(`agents.grant.${grant}` as Key)}: ${move}`).join(' · ')}</div>}
        {first.reason && <div class="tl-why">“{first.reason}”</div>}
      </div>
    </div>
  );
}

export function Activity(): JSX.Element {
  const who = (route.value.query.get('who') ?? 'all') as Who;
  const [older, setOlder] = useState<Entry[]>([]);
  const [next, setNext] = useState<number | undefined>(undefined);
  const actor = who === 'all' ? undefined : who;
  const loaded = useLoad(
    (signal) => call<{ activity: Entry[]; next?: number }>('list_activity', { ...(actor ? { actor } : {}), limit: 100 }, signal),
    [who], { live: true },
  );
  useEffect(() => { setOlder([]); }, [who]);
  useEffect(() => { setNext(loaded.data?.next); }, [loaded.data]);

  const entries = [...(loaded.data?.activity ?? []), ...older];
  const days: Array<{ key: string; label: string; folds: Fold[] }> = [];
  for (const one of fold(entries)) {
    const key = dayKey(one.first.at);
    const last = days[days.length - 1];
    if (last && last.key === key) last.folds.push(one);
    else days.push({ key, label: dayLabel(one.first.at), folds: [one] });
  }
  const choices: Array<[Who, Key]> = [['all', 'activity.all'], ['agents', 'activity.agents'], ['owner', 'activity.owner'], ['mailsift', 'activity.service']];
  const summary = overview.value?.summary;

  return (
    <div class="page">
      <h1 class="t-h1" style="padding:10px 2px 6px">{t('place.activity')}</h1>
      {summary?.total !== undefined && (
        <p class="t-meta" style="padding:0 2px 12px">
          {t('mail.summary', { total: summary.total ?? 0, pushed: summary.pushed ?? 0, critical: summary.critical ?? 0 })}
        </p>
      )}
      <div class="chips">
        {choices.map(([value, label]) => (
          <button key={value} aria-pressed={who === value} onClick={() => go(hashOf({ place: 'activity', query: value === 'all' ? {} : { who: value } }), true)}>{t(label)}</button>
        ))}
      </div>

      {loaded.loading && !loaded.data && <Spinner />}
      {loaded.error && !loaded.data ? <div style="margin-top:14px"><Notice tone="warn">{t('error.generic', { message: (loaded.error as Error).message })}</Notice></div> : null}
      {loaded.data && entries.length === 0 && <Empty icon="activity" title={t(who === 'agents' ? 'activity.emptyAgents' : 'activity.empty')} />}

      {days.map((day) => (
        <section key={day.key}>
          <h2 class="day">{day.label}</h2>
          <div class="list">{day.folds.map((one) => <Line key={one.first.id} fold={one} />)}</div>
        </section>
      ))}
      {next && (
        <button
          class="btn block quiet" style="margin-top:14px"
          onClick={async () => {
            const more = await call<{ activity: Entry[]; next?: number }>('list_activity', { ...(actor ? { actor } : {}), limit: 100, before: next });
            setOlder([...older, ...more.activity]);
            setNext(more.next);
          }}
        >{t('do.loadMore')}</button>
      )}
    </div>
  );
}

export { fold, type Fold };
