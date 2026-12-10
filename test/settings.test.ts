import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import './setup.js';
import { mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage } from 'node:http';
import { createRequire } from 'node:module';
import {
  adminPasswordSet, adminSessionValid, changeAdminPassword, claimAdmin, closeSettingsStore, endOtherAdminSessions,
  issueSetupCode, normalizeSetupCode, readSettings, resetAdmin, savePendingSignIn, settingsKeyPath,
  signInAdmin, SettingsKeyError, startAdminSession, takePendingSignIn, updateSettings,
} from '../src/services/settings-store.js';
import {
  applyLiveSettings, applySettings, differsFromBoot, mailboxReadiness, pendingChange, putMailboxesInPlace, rememberBootState,
} from '../src/services/settings-runtime.js';
import {
  ACCESS_TOKEN_KEYS, checkField, crossFieldProblems, FIELD_BY_KEY, LIVE_KEYS, SECRET_KEYS, SECTION_TITLES, SETTING_FIELDS, TRIAGE_RULE_KEYS,
} from '../src/settings-catalog.js';
import { loadConfig, setSettingsAccounts } from '../src/config.js';
import { requestChannel } from '../src/web-access.js';
import { authorizedUsernames, TokenStore } from '../src/imap/auth.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mailsift-settings-'));
  process.env.STATE_DB_PATH = join(dir, 'data', 'mailsift.db');
  process.env.MAILSIFT_KEY_FILE = join(dir, 'secrets', 'mailsift.key');
});

afterEach(() => {
  closeSettingsStore();
  setSettingsAccounts(undefined);
  rmSync(dir, { recursive: true, force: true });
});

function rawRows(): string {
  const db = new DatabaseSync(process.env.STATE_DB_PATH!, { readOnly: true });
  try {
    return JSON.stringify(db.prepare('SELECT * FROM settings_store').all());
  } finally {
    db.close();
  }
}

describe('the settings document', () => {
  it('completes a decision model address saved as a prefix, once, and leaves a complete address or a gateway\'s own path alone', () => {
    updateSettings((doc) => {
      doc.values['DECIDER_BASE_URL'] = 'https://api.cloudflare.com/client/v4/accounts/acc/ai/run/@cf/cloudflare';
      doc.values['DECIDER_MODEL'] = 'clef-flash';
    });
    const completed = readSettings().values['DECIDER_BASE_URL'];
    expect(completed).toBe('https://api.cloudflare.com/client/v4/accounts/acc/ai/run/@cf/cloudflare/clef-flash');
    // Read again, it is not completed a second time; and written back as it now stands.
    updateSettings((doc) => { doc.values['TZ'] = 'Europe/Berlin'; });
    expect(readSettings().values['DECIDER_BASE_URL']).toBe(completed);
    for (const address of [
      'https://api.cloudflare.com/client/v4/accounts/acc/ai/run/@cf/cloudflare/clef-flash',
      'https://magpie.example/v1/systemone',
      'https://api.cloudflare.com/client/v4/accounts/acc/ai/v1',
    ]) {
      updateSettings((doc) => { doc.values['DECIDER_BASE_URL'] = address; });
      expect(readSettings().values['DECIDER_BASE_URL'], address).toBe(address);
    }
  });

  it('is encrypted at rest under a key kept in its own file', () => {
    updateSettings((doc) => {
      doc.values['LLM_API_KEY'] = 'sk-very-secret-value';
      doc.mailboxes.push({ id: 'a', provider: 'qq', username: 'me@qq.com', password: 'app|pass|with|pipes', enabled: true });
    });
    closeSettingsStore();
    const raw = rawRows();
    expect(raw).not.toContain('sk-very-secret-value');
    expect(raw).not.toContain('app|pass');
    expect(raw).not.toContain('me@qq.com');
    expect(statSync(settingsKeyPath()).mode & 0o777).toBe(0o600);
    expect(readFileSync(settingsKeyPath())).toHaveLength(32);
    const doc = readSettings();
    expect(doc.values['LLM_API_KEY']).toBe('sk-very-secret-value');
    expect(doc.mailboxes[0]!.password).toBe('app|pass|with|pipes');
  });

  it('refuses to start over when the key that wrote it is missing or different', () => {
    updateSettings((doc) => { doc.values['LLM_MODEL'] = 'x'; });
    closeSettingsStore();
    unlinkSync(settingsKeyPath());
    expect(() => readSettings()).toThrow(SettingsKeyError);
    expect(() => readSettings()).toThrow(/missing/);
    closeSettingsStore();
    writeFileSync(settingsKeyPath(), Buffer.alloc(32, 7));
    expect(() => readSettings()).toThrow(/not the key/);
  });

  it('keeps a pending OAuth sign-in across a restart, for one use only', () => {
    savePendingSignIn('state-1', {
      mailboxId: 'm', username: 'a@gmail.com', verifier: 'v', redirectUri: 'http://localhost:8410/', scope: 's',
      returnTo: 'http://127.0.0.1:8410', expiresAt: Date.now() + 60_000,
    });
    closeSettingsStore();
    expect(takePendingSignIn('state-1')?.mailboxId).toBe('m');
    expect(takePendingSignIn('state-1')).toBeUndefined();
    savePendingSignIn('old', {
      mailboxId: 'm', username: 'a@gmail.com', verifier: 'v', redirectUri: 'r', scope: 's', returnTo: '', expiresAt: Date.now() - 1,
    });
    expect(takePendingSignIn('old')).toBeUndefined();
  });
});

// Each password check is a deliberately slow scrypt; give these room under a busy test run.
describe('administrator access', { timeout: 30_000 }, () => {
  it('is claimed once with the setup code, which is then spent', () => {
    expect(adminPasswordSet()).toBe(false);
    const code = issueSetupCode()!;
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
    expect(claimAdmin('WRONG-CODE-0000-0000', 'a long password')).toBeUndefined();
    expect(claimAdmin(code, 'short')).toBeUndefined();
    // Typed loosely: lower case, spaces, O for 0.
    const loose = code.toLowerCase().replace(/-/g, ' ').replace(/0/g, 'o');
    const session = claimAdmin(loose, 'a long password');
    expect(session).toBeTruthy();
    expect(adminSessionValid(session!)).toBe(true);
    expect(adminPasswordSet()).toBe(true);
    expect(claimAdmin(code, 'another long password')).toBeUndefined();
    expect(issueSetupCode()).toBeUndefined();
  });

  it('prints a new code at each start until claimed; the older one stops working', () => {
    const first = issueSetupCode()!;
    const second = issueSetupCode()!;
    expect(second).not.toBe(first);
    expect(claimAdmin(first, 'a long password')).toBeUndefined();
    expect(claimAdmin(second, 'a long password')).toBeTruthy();
  });

  it('signs in with the password; changing it ends every other session', () => {
    const one = claimAdmin(issueSetupCode()!, 'a long password')!;
    expect(signInAdmin('wrong password')).toBeUndefined();
    const two = signInAdmin('a long password')!;
    expect(adminSessionValid(two)).toBe(true);
    expect(changeAdminPassword('wrong password', 'a new long password')).toBe(false);
    expect(adminSessionValid(two)).toBe(true);
    expect(changeAdminPassword('a long password', 'a new long password')).toBe(true);
    expect(adminSessionValid(one)).toBe(false);
    expect(adminSessionValid(two)).toBe(false);
    const three = startAdminSession();
    expect(adminSessionValid(three)).toBe(true);
    const four = signInAdmin('a new long password')!;
    expect(endOtherAdminSessions(four)).toBe(1);
    expect(adminSessionValid(three)).toBe(false);
    expect(adminSessionValid(four)).toBe(true);
  });

  it('can be reset from the server, which signs everyone out', () => {
    const session = claimAdmin(issueSetupCode()!, 'a long password')!;
    const code = resetAdmin();
    expect(adminPasswordSet()).toBe(false);
    expect(adminSessionValid(session)).toBe(false);
    expect(claimAdmin(code, 'a fresh long password')).toBeTruthy();
  });

  it('loses no token of 0.3 still stored to that reset: it waits there to be carried over as an agent', () => {
    updateSettings((doc) => { doc.values['MCP_ADMIN_TOKEN'] = 'ms_admin'; });
    resetAdmin();
    // A reset is for an owner who forgot the password. What an agent may do is taken away after signing
    // back in, by revoking it or moving its grants.
    expect(readSettings().values['MCP_ADMIN_TOKEN']).toBe('ms_admin');
  });

  it('compares setup codes leniently but exactly', () => {
    expect(normalizeSetupCode('ab1o-il22')).toBe('AB10112' + '2');
  });
});

describe('the field catalog', () => {
  it('checks numbers, choices, addresses and lists', () => {
    const field = (key: string) => FIELD_BY_KEY.get(key)!;
    expect(checkField(field('POLL_INTERVAL_SECONDS'), '20')).toHaveProperty('problem');
    expect(checkField(field('POLL_INTERVAL_SECONDS'), ' 600 ')).toEqual({ value: '600' });
    expect(checkField(field('POLL_INTERVAL_SECONDS'), '6e2')).toHaveProperty('problem');
    expect(checkField(field('PUSH_MIN_IMPORTANCE'), 'urgent')).toHaveProperty('problem');
    expect(checkField(field('FEISHU_WEBHOOK_URL'), 'javascript:alert(1)')).toHaveProperty('problem');
    expect(checkField(field('MAIL_ALWAYS_IMPORTANT'), 'a@b.c,\n @boss.com ,')).toEqual({ value: 'a@b.c,@boss.com' });
    expect(checkField(field('TZ'), 'Mars/Olympus')).toHaveProperty('problem');
    expect(checkField(field('TZ'), 'Europe/Berlin')).toEqual({ value: 'Europe/Berlin' });
    expect(checkField(field('DIGEST_HOUR'), '')).toEqual({ value: '' });
  });

  it('says when two settings do not fit together', () => {
    expect(crossFieldProblems({ DECIDER_API_TOKEN: 'k' }).map((p) => p.key)).toEqual(['DECIDER_BASE_URL']);
    expect(crossFieldProblems({ DECIDER_API_TOKEN: 'k', DECIDER_BASE_URL: 'https://gateway.example/v1/systemone' })).toEqual([]);
    expect(crossFieldProblems({ IMAP_IDLE_FOLDERS: 'INBOX,all' }).map((p) => p.key)).toEqual(['IMAP_IDLE_FOLDERS']);
  });

  it('takes a model from an address and a key alone: there is no provider to choose', () => {
    expect(FIELD_BY_KEY.has('LLM_PROVIDER')).toBe(false);
    expect(FIELD_BY_KEY.get('LLM_BASE_URL')).toMatchObject({ section: 'ai', type: 'url' });
    // The decision model has a section of its own, and its address is posted to as it is.
    expect(FIELD_BY_KEY.get('DECIDER_BASE_URL')).toMatchObject({ section: 'decider', type: 'url' });
    expect(FIELD_BY_KEY.get('DECIDER_BASE_URL')!.advanced).toBeUndefined();
    expect(FIELD_BY_KEY.get('DECIDER_API_TOKEN')!.section).toBe('decider');
  });

  it('keeps every credential among the secrets, and the tokens and the rules out of the field list', () => {
    for (const key of ['LLM_API_KEY', 'DECIDER_API_TOKEN', 'FEISHU_WEBHOOK_URL', 'FEISHU_WEBHOOK_SECRET', 'WEBHOOK_URL',
      'WEBHOOK_TOKEN', 'HEARTBEAT_PING_URL', 'GMAIL_CLIENT_SECRET', 'OUTLOOK_CLIENT_SECRET']) {
      expect(SECRET_KEYS.has(key), key).toBe(true);
    }
    // Each token is managed by its own control, never through the field list.
    for (const key of ['MCP_TOKEN', 'MCP_WRITE_TOKEN', 'MCP_ADMIN_TOKEN']) expect(FIELD_BY_KEY.has(key), key).toBe(false);
    // The four settings the rules grant reaches without the settings grant, and no more.
    expect([...TRIAGE_RULE_KEYS].sort()).toEqual(['MAIL_ALWAYS_IMPORTANT', 'MAIL_CONTEXT', 'MAIL_KEYWORDS', 'MAIL_NEVER_IMPORTANT']);
    for (const key of TRIAGE_RULE_KEYS) expect(FIELD_BY_KEY.has(key), key).toBe(true);
  });

  it('has a section for the agents, whose three settings are read where they are used', () => {
    const agents = SETTING_FIELDS.filter((field) => field.section === 'agents');
    expect(agents.map((field) => field.key)).toEqual(['AGENT_INSTRUCTIONS', 'AGENT_HOLD_SECONDS', 'AGENT_TAKEN_MINUTES']);
    expect(agents.every((field) => field.live === true)).toBe(true);
    expect([...LIVE_KEYS].sort()).toEqual(['AGENT_HOLD_SECONDS', 'AGENT_INSTRUCTIONS', 'AGENT_TAKEN_MINUTES']);
    expect(SECTION_TITLES.agents).toEqual({ en: 'Agents', zh: '智能体' });
    const field = (key: string) => FIELD_BY_KEY.get(key)!;
    // The hold may be switched off, and is held to a quarter of an hour; a taking to between five minutes and four hours.
    expect(checkField(field('AGENT_HOLD_SECONDS'), '0')).toEqual({ value: '0' });
    expect(checkField(field('AGENT_HOLD_SECONDS'), '900')).toEqual({ value: '900' });
    expect(checkField(field('AGENT_HOLD_SECONDS'), '901')).toHaveProperty('problem');
    expect(checkField(field('AGENT_TAKEN_MINUTES'), '4')).toHaveProperty('problem');
    expect(checkField(field('AGENT_TAKEN_MINUTES'), '240')).toEqual({ value: '240' });
    expect(checkField(field('AGENT_INSTRUCTIONS'), 'x'.repeat(4001))).toHaveProperty('problem');
    // The three tokens of 0.3 are named so a database from then hands them over once, and are no setting.
    expect(ACCESS_TOKEN_KEYS).toEqual(['MCP_TOKEN', 'MCP_WRITE_TOKEN', 'MCP_ADMIN_TOKEN']);
  });
});

describe('handing the settings to the service', () => {
  it('sets the environment and the ready mailboxes, and puts back what it replaced', () => {
    process.env.LOG_LEVEL = 'error';
    const doc = updateSettings((d) => {
      d.values['LOG_LEVEL'] = 'debug';
      d.values['NOT_A_SETTING'] = 'ignored';
      d.mailboxes.push(
        { id: 'a', provider: 'qq', username: 'me@qq.com', password: 'pw', enabled: true },
        { id: 'b', provider: 'gmail', username: 'me@gmail.com', enabled: true },
        { id: 'c', provider: '163', username: 'off@163.com', password: 'pw', enabled: false },
      );
    });
    const accounts = applySettings(doc, new Set());
    expect(process.env.LOG_LEVEL).toBe('debug');
    expect(process.env.NOT_A_SETTING).toBeUndefined();
    expect(accounts.map((a) => a.username)).toEqual(['me@qq.com']);
    expect(loadConfig().accounts.map((a) => a.username)).toEqual(['me@qq.com']);
    expect(mailboxReadiness(doc.mailboxes[1]!, new Set())).toBe('needs-authorization');
    expect(mailboxReadiness(doc.mailboxes[1]!, new Set(['me@gmail.com']))).toBe('ready');
    expect(mailboxReadiness(doc.mailboxes[2]!, new Set())).toBe('disabled');
    const cleared = updateSettings((d) => { delete d.values['LOG_LEVEL']; });
    applySettings(cleared, new Set());
    expect(process.env.LOG_LEVEL).toBe('error');
  });

  it('hands the process a token of 0.3 that is still stored, in place of the one it was started with', () => {
    process.env.MCP_ADMIN_TOKEN = 'ms_from-the-environment';
    const doc = updateSettings((d) => { d.values['MCP_ADMIN_TOKEN'] = 'ms_rotated'; });
    applySettings(doc, new Set());
    // What the listener reads as it starts, to carry over as an agent, is the one a 0.3 Settings page generated.
    expect(process.env.MCP_ADMIN_TOKEN).toBe('ms_rotated');
    const cleared = updateSettings((d) => { delete d.values['MCP_ADMIN_TOKEN']; });
    applySettings(cleared, new Set());
    expect(process.env.MCP_ADMIN_TOKEN).toBe('ms_from-the-environment');
  });

  it('puts a setting that is read where it is used in place at once, and asks for no restart for it', () => {
    const boot = updateSettings((d) => { d.setupCompletedAt = 'now'; });
    rememberBootState(boot, new Set());
    process.env.AGENT_TAKEN_MINUTES = '45';
    const saved = updateSettings((d) => {
      d.values['AGENT_HOLD_SECONDS'] = '30';
      d.values['AGENT_INSTRUCTIONS'] = 'Archive receipts.';
      d.values['AGENT_TAKEN_MINUTES'] = '10';
      d.values['POLL_INTERVAL_SECONDS'] = '600';
    });
    const interval = process.env.POLL_INTERVAL_SECONDS;
    applyLiveSettings(saved);
    expect(process.env.AGENT_HOLD_SECONDS).toBe('30');
    expect(process.env.AGENT_INSTRUCTIONS).toBe('Archive receipts.');
    expect(process.env.AGENT_TAKEN_MINUTES).toBe('10');
    // Only those: a setting the service read as it started still waits for the restart.
    expect(process.env.POLL_INTERVAL_SECONDS).toBe(interval);
    // Removed again, each goes back to what the environment held before mailsift touched it.
    const cleared = updateSettings((d) => {
      for (const key of LIVE_KEYS) delete d.values[key];
      delete d.values['POLL_INTERVAL_SECONDS'];
    });
    applyLiveSettings(cleared);
    expect(process.env.AGENT_HOLD_SECONDS).toBeUndefined();
    expect(process.env.AGENT_INSTRUCTIONS).toBeUndefined();
    expect(process.env.AGENT_TAKEN_MINUTES).toBe('45');
    delete process.env.AGENT_TAKEN_MINUTES;
    // What is in place already is no part of what the running service was started with.
    const live = updateSettings((d) => { d.values['AGENT_HOLD_SECONDS'] = '300'; });
    expect(differsFromBoot(live, new Set())).toBe(false);
    applyLiveSettings(updateSettings((d) => { delete d.values['AGENT_HOLD_SECONDS']; }));
  });

  it('needs a restart only when what the service runs on changed', () => {
    const doc = updateSettings((d) => { d.values['POLL_INTERVAL_SECONDS'] = '600'; d.setupCompletedAt = 'now'; });
    rememberBootState(doc, new Set());
    // A Gmail mailbox that waits for sign-in changes nothing that runs.
    const waiting = updateSettings((d) => { d.mailboxes.push({ id: 'g', provider: 'gmail', username: 'me@gmail.com', enabled: true }); });
    expect(differsFromBoot(waiting, new Set())).toBe(false);
    expect(differsFromBoot(waiting, new Set(['me@gmail.com']))).toBe(true);
    const changed = updateSettings((d) => { d.values['POLL_INTERVAL_SECONDS'] = '900'; });
    expect(differsFromBoot(changed, new Set())).toBe(true);
  });

  it('tells a change of the mailboxes, which the running service can take in place, from one that needs a restart', () => {
    const boot = updateSettings((d) => {
      d.setupCompletedAt = 'now';
      d.mailboxes.push({ id: 'q', provider: 'qq', username: 'me@qq.com', password: 'pw', enabled: true });
    });
    rememberBootState(boot, new Set());
    expect(pendingChange(boot, new Set())).toBe('none');
    // One added, changed or removed, or signed in: the mailboxes.
    const added = updateSettings((d) => { d.mailboxes.push({ id: 'w', provider: '163', username: 'me@163.com', password: 'pw', enabled: true }); });
    expect(pendingChange(added, new Set())).toBe('mailboxes');
    const gmail = updateSettings((d) => { d.mailboxes.push({ id: 'g', provider: 'gmail', username: 'me@gmail.com', enabled: true }); });
    expect(pendingChange(gmail, new Set(['me@gmail.com']))).toBe('mailboxes');
    // Put in place, the list is what the process checks, and what it runs on.
    const accounts = putMailboxesInPlace(gmail, new Set(['me@gmail.com']));
    expect(accounts.map((account) => account.username)).toEqual(['me@qq.com', 'me@163.com', 'me@gmail.com']);
    expect(loadConfig().accounts.map((account) => account.username)).toEqual(['me@qq.com', 'me@163.com', 'me@gmail.com']);
    expect(pendingChange(gmail, new Set(['me@gmail.com']))).toBe('none');
    // Switched off, or its folders changed: the mailboxes again.
    const off = updateSettings((d) => { d.mailboxes[1]!.enabled = false; });
    expect(pendingChange(off, new Set(['me@gmail.com']))).toBe('mailboxes');
    const folders = updateSettings((d) => { d.mailboxes[1]!.enabled = true; d.mailboxes[0]!.folders = ['INBOX']; });
    expect(pendingChange(folders, new Set(['me@gmail.com']))).toBe('mailboxes');
    // Any other setting the service read as it started is a restart, whatever the mailboxes did.
    const value = updateSettings((d) => { d.values['POLL_INTERVAL_SECONDS'] = '600'; });
    expect(pendingChange(value, new Set(['me@gmail.com']))).toBe('restart');
    // Set back, it is the mailboxes alone once more.
    const back = updateSettings((d) => { delete d.values['POLL_INTERVAL_SECONDS']; });
    expect(pendingChange(back, new Set(['me@gmail.com']))).toBe('mailboxes');
  });

  it('keeps OAuth records encrypted beside the settings, and can forget one', async () => {
    const store = new TokenStore();
    await store.save('me@gmail.com', { refreshToken: '1//refresh-secret', accessToken: 'ya29.token', expiresAt: 1, scope: 's' });
    expect(authorizedUsernames()).toEqual(new Set(['me@gmail.com']));
    expect(rawRows()).not.toContain('refresh-secret');
    await store.remove('me@gmail.com');
    expect(authorizedUsernames()).toEqual(new Set());
  });
});

describe('the channel a request came over', () => {
  const req = (headers: Record<string, string>, encrypted = false, peer = '172.18.0.1'): IncomingMessage =>
    ({ headers, socket: { encrypted, remoteAddress: peer } }) as unknown as IncomingMessage;
  const withTrustedProxy = (run: () => void): void => {
    const before = process.env.TRUSTED_PROXY;
    process.env.TRUSTED_PROXY = 'true';
    try { run(); } finally {
      if (before === undefined) delete process.env.TRUSTED_PROXY;
      else process.env.TRUSTED_PROXY = before;
    }
  };

  it('takes the browser on this machine or through a tunnel, whatever peer Docker shows', () => {
    expect(requestChannel(req({ host: '127.0.0.1:8410' }))).toBe('loopback');
    expect(requestChannel(req({ host: 'localhost:9000' }))).toBe('loopback');
    expect(requestChannel(req({ host: '[::1]:8410' }))).toBe('loopback');
    expect(requestChannel(req({ host: '127.0.0.1:8410', origin: 'http://localhost:8410' }))).toBe('loopback');
  });

  it('refuses plain HTTP under any other name', () => {
    expect(requestChannel(req({ host: '203.0.113.9:8410' }))).toBe('insecure');
    expect(requestChannel(req({ host: 'mail.example.com' }))).toBe('insecure');
    // A proxy that rewrote Host to loopback still shows the browser's origin.
    expect(requestChannel(req({ host: '127.0.0.1:8410', origin: 'http://mail.example.com' }))).toBe('insecure');
    expect(requestChannel(req({}))).toBe('insecure');
    // A trusted proxy that says the browser used plain HTTP.
    withTrustedProxy(() => {
      expect(requestChannel(req({ host: '127.0.0.1:8410', 'x-forwarded-proto': 'http' }))).toBe('insecure');
    });
  });

  it('does not believe forwarding headers nobody declared a proxy for', () => {
    // Anyone can send these; without TRUSTED_PROXY they prove nothing, and a
    // forged loopback Host from a public peer is not the browser on this machine.
    expect(requestChannel(req({ host: 'mail.example.com', 'x-forwarded-proto': 'https' }))).toBe('insecure');
    expect(requestChannel(req({ host: 'mail.example.com', forwarded: 'for=1.2.3.4;proto=https' }))).toBe('insecure');
    expect(requestChannel(req({ host: 'localhost:8410' }, false, '203.0.113.9'))).toBe('insecure');
    expect(requestChannel(req({ host: 'localhost:8410' }, false, '127.0.0.1'))).toBe('loopback');
  });

  it('takes HTTPS, on the socket or from a proxy that terminated it', () => {
    expect(requestChannel(req({ host: 'mail.example.com' }, true))).toBe('https');
    expect(requestChannel(req({ host: '127.0.0.1:8410', origin: 'https://mail.example.com' }))).toBe('https');
    withTrustedProxy(() => {
      expect(requestChannel(req({ host: 'mail.example.com', 'x-forwarded-proto': 'https' }))).toBe('https');
      expect(requestChannel(req({ host: 'mail.example.com', forwarded: 'for=1.2.3.4;proto=https' }))).toBe('https');
    });
  });
});
