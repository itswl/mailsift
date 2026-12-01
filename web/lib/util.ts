/** Small things every page needs: time in words, sizes, a copy to the clipboard. */
import { lang, t } from './i18n.ts';

const pad = (n: number): string => String(n).padStart(2, '0');

export function clock(iso: string | null | undefined): string {
  if (!iso) return '';
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  return `${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

const sameDay = (a: Date, b: Date): boolean =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

/** The date a row shows: the time today, "Yesterday", then the day. */
export function when(iso: string | null | undefined): string {
  if (!iso) return '';
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  const now = new Date();
  if (sameDay(at, now)) return clock(iso);
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (sameDay(at, yesterday)) return t('time.yesterday');
  return dayShort(at, now);
}

function dayShort(at: Date, now: Date): string {
  const zh = lang.value === 'zh-CN';
  if (at.getFullYear() === now.getFullYear()) {
    return zh ? `${at.getMonth() + 1}月${at.getDate()}日` : at.toLocaleDateString('en', { month: 'short', day: 'numeric' });
  }
  return zh ? `${at.getFullYear()}年${at.getMonth() + 1}月${at.getDate()}日` : at.toLocaleDateString('en', { year: 'numeric', month: 'short', day: 'numeric' });
}

/** The heading a day's rows stand under. */
export function dayLabel(iso: string): string {
  const at = new Date(iso);
  const now = new Date();
  if (sameDay(at, now)) return t('time.today');
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (sameDay(at, yesterday)) return t('time.yesterday');
  const zh = lang.value === 'zh-CN';
  const weekday = at.toLocaleDateString(zh ? 'zh-CN' : 'en', { weekday: 'long' });
  return `${weekday} · ${dayShort(at, now)}`;
}

export function dayKey(iso: string): string {
  const at = new Date(iso);
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}

/** When, to the minute: the time today, the day and the time otherwise. */
export function stamp(iso: string | null | undefined): string {
  if (!iso) return '';
  const day = when(iso);
  const time = clock(iso);
  return day === time ? time : `${day} ${time}`;
}

/** A full date and time, for a title or a detail line. */
export function fullTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  return `${dayShort(at, new Date(0))} ${clock(iso)}`;
}

/** How long ago, in the fewest words: "just now", "4 min ago", "3 h ago", then the date. */
export function ago(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return t('time.never');
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (!Number.isFinite(seconds)) return '';
  if (seconds < 50) return t('time.now');
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return t('time.minutes', { n: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 24) return t('time.hours', { n: hours });
  const days = Math.round(hours / 24);
  if (days < 30) return t('time.days', { n: days });
  return when(iso);
}

/** How long until, for a hold or a reminder: "in 40 s", "in 3 min", or the time it comes. */
export function until(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '';
  const seconds = Math.round((Date.parse(iso) - now) / 1000);
  if (!Number.isFinite(seconds)) return '';
  if (seconds <= 0) return t('time.now');
  if (seconds < 90) return t('time.inSeconds', { n: seconds });
  if (seconds < 3600) return t('time.inMinutes', { n: Math.round(seconds / 60) });
  return when(iso) === clock(iso) ? clock(iso) : `${when(iso)} ${clock(iso)}`;
}

export function bytes(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // A page not served securely, or a browser that asks: the old way still works there.
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    let done = false;
    try { done = document.execCommand('copy'); } catch { done = false; }
    area.remove();
    return done;
  }
}

/** A short tick under the thumb when something lands, where the device has one. */
export function tick(): void {
  try { navigator.vibrate?.(8); } catch { /* not a device that ticks */ }
}

export function readStore<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function writeStore(key: string, value: unknown): void {
  try {
    if (value === undefined || value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Private mode, or full: the page works without remembering.
  }
}

/** The name an agent is written with: `agent:hermes` is `hermes`. */
export function agentName(actor: string | null | undefined): string {
  return actor?.startsWith('agent:') ? actor.slice(6) : actor ?? '';
}

export const isPhone = (): boolean => window.matchMedia('(max-width: 899px)').matches;
export const isCoarse = (): boolean => window.matchMedia('(pointer: coarse)').matches;
export const isStandalone = (): boolean =>
  window.matchMedia('(display-mode: standalone)').matches || (navigator as unknown as { standalone?: boolean }).standalone === true;
export const isApple = (): boolean => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
