/**
 * Hand the stored settings to the rest of mailsift.
 *
 * Scalar settings become the environment variables the code reads; the
 * mailboxes that can be checked become config's accounts. A mailbox is left
 * out while it is disabled, or while it signs in with OAuth and has no
 * authorization stored yet: polling it would only fail and raise alerts.
 */
import { mailboxAccount, setSettingsAccounts, type Account } from '../config.js';
import { PROVIDER_PRESETS } from '../config.js';
import { ACCESS_TOKEN_KEYS, FIELD_BY_KEY, LIVE_KEYS } from '../settings-catalog.js';
import type { MailboxSettings, SettingsDocument } from './settings-store.js';

export type MailboxReadiness = 'ready' | 'disabled' | 'needs-authorization' | 'needs-password' | 'invalid';

export function isOAuthProvider(provider: string): boolean {
  const preset = (PROVIDER_PRESETS as Record<string, { auth: string }>)[provider];
  return Boolean(preset && preset.auth !== 'password');
}

export function mailboxReadiness(mailbox: MailboxSettings, authorized: ReadonlySet<string>): MailboxReadiness {
  if (!mailbox.enabled) return 'disabled';
  if (isOAuthProvider(mailbox.provider)) {
    if (!authorized.has(mailbox.username.toLowerCase())) return 'needs-authorization';
  } else if (!mailbox.password) {
    return 'needs-password';
  }
  try {
    mailboxAccount(mailbox);
    return 'ready';
  } catch {
    return 'invalid';
  }
}

export function readyAccounts(doc: SettingsDocument, authorized: ReadonlySet<string>): Account[] {
  return doc.mailboxes
    .filter((mailbox) => mailboxReadiness(mailbox, authorized) === 'ready')
    .map((mailbox) => mailboxAccount(mailbox));
}

/** What the environment held before any stored setting replaced it. */
const original = new Map<string, string | undefined>();
const projected = new Set<string>();

/**
 * Put the document's values into process.env and its ready mailboxes into
 * config. Safe to call again: a value that was removed falls back to what the
 * environment held before mailsift touched it.
 */
export function applySettings(doc: SettingsDocument, authorized: ReadonlySet<string>): Account[] {
  const next = new Map<string, string>();
  for (const [key, value] of Object.entries(doc.values)) {
    if (FIELD_BY_KEY.has(key) || (ACCESS_TOKEN_KEYS as readonly string[]).includes(key)) next.set(key, value);
  }
  for (const key of projected) {
    if (next.has(key)) continue;
    const before = original.get(key);
    if (before === undefined) delete process.env[key];
    else process.env[key] = before;
    projected.delete(key);
  }
  for (const [key, value] of next) {
    if (!projected.has(key)) original.set(key, process.env[key]);
    process.env[key] = value;
    projected.add(key);
  }
  // The server is always reached through its web view and MCP endpoint.
  process.env.MCP_ENABLED = 'true';
  process.env.WEB_UI_ENABLED = 'true';
  process.env.MCP_PORT ||= '8410';
  process.env.MCP_BIND ||= '127.0.0.1';
  const accounts = readyAccounts(doc, authorized);
  setSettingsAccounts(accounts);
  return accounts;
}

/**
 * What the running process loaded, reduced to what a restart would change:
 * the settings it reads and the mailboxes it checks. A save that leaves this
 * as it was (a mailbox added that still waits for authorization, a value set
 * back to what it was) needs no restart.
 */
export function runtimeFingerprint(doc: SettingsDocument, authorized: ReadonlySet<string>): string {
  // What is read where it is used (the agents' hold, their instructions) is put in place as it is saved,
  // and is no part of what the running service was started with.
  const values = Object.entries(doc.values)
    .filter(([key]) => (FIELD_BY_KEY.has(key) && !LIVE_KEYS.has(key)) || (ACCESS_TOKEN_KEYS as readonly string[]).includes(key))
    .sort(([a], [b]) => a.localeCompare(b));
  const accounts = readyAccounts(doc, authorized).map((account) => ({ ...account }));
  return JSON.stringify({ values, accounts, setup: Boolean(doc.setupCompletedAt) });
}

let bootFingerprint: string | undefined;

export function rememberBootState(doc: SettingsDocument, authorized: ReadonlySet<string>): void {
  bootFingerprint = runtimeFingerprint(doc, authorized);
}

/**
 * Put in place the settings that take effect without a restart: each is read
 * from the environment where it is used, so a value saved a moment ago holds
 * from the next message. One that was removed goes back to what the
 * environment held before mailsift touched it.
 */
export function applyLiveSettings(doc: SettingsDocument): void {
  for (const key of LIVE_KEYS) {
    const stored = doc.values[key];
    if (stored !== undefined) {
      if (!projected.has(key)) original.set(key, process.env[key]);
      process.env[key] = stored;
      projected.add(key);
    } else if (projected.has(key)) {
      const before = original.get(key);
      if (before === undefined) delete process.env[key];
      else process.env[key] = before;
      projected.delete(key);
    }
  }
}

/**
 * What a setting will be once the process runs on this document: the value
 * stored for it, or else what the environment gives. A key the document once
 * carried falls back to what the environment held before mailsift touched
 * it; one it never carried was never touched, so the environment still has it.
 */
export function effectiveValue(doc: SettingsDocument, key: string): string {
  const stored = doc.values[key];
  if (stored !== undefined) return stored;
  return (original.has(key) ? original.get(key) : process.env[key]) ?? '';
}

/** Whether the stored settings now differ from what this process started with. */
export function differsFromBoot(doc: SettingsDocument, authorized: ReadonlySet<string>): boolean {
  return bootFingerprint === undefined || runtimeFingerprint(doc, authorized) !== bootFingerprint;
}
