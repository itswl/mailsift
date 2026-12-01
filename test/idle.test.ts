import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import './setup.js';
import type { ImapFlow, ListResponse } from 'imapflow';
import type { Account } from '../src/config.js';
import {
  FolderListener, IdleSupervisor, idleCheckMs, idleEnabled, idleFolderTokens, reconnectDelayMs, type ListenerDeps,
} from '../src/imap/idle.js';

const ACCOUNT: Account = {
  name: 'qq', provider: 'qq', username: 'me@qq.com', host: 'imap.qq.com', port: 993,
  auth: 'password', password: 'x', folders: ['INBOX', 'spam'], useSsl: true,
};

function entry(path: string, specialUse?: string): ListResponse {
  return {
    path, pathAsListed: path, name: path, delimiter: '/', flags: new Set(['\\HasNoChildren']),
    listed: true, subscribed: true, ...(specialUse ? { specialUse } : {}),
  } as unknown as ListResponse;
}

/** Just enough of ImapFlow for the listener: capabilities, LIST, open, events, logout. */
class FakeClient extends EventEmitter {
  capabilities = new Map<string, boolean | number>([['IDLE', true]]);
  usable = true;
  list = vi.fn(async () => [entry('INBOX'), entry('Junk', '\\Junk'), entry('Archive')]);
  mailboxOpen = vi.fn(async (path: string) => ({ path }));
  logout = vi.fn(async () => this.close());
  close = vi.fn(() => {
    if (!this.usable) return;
    this.usable = false;
    this.emit('close');
  });
  asImapFlow(): ImapFlow {
    return this as unknown as ImapFlow;
  }
}

/**
 * Test doubles for the listener's environment. `sleep` resolves immediately for
 * the first `instantSleeps` calls and then parks forever, so a listener that
 * keeps failing waits in its backoff instead of spinning.
 */
function harness(clients: FakeClient[], instantSleeps = 0): {
  deps: ListenerDeps; sleeps: number[]; connect: ReturnType<typeof vi.fn>;
} {
  const sleeps: number[] = [];
  const connect = vi.fn(async () => {
    const next = clients.shift();
    if (!next) throw new Error('AUTHENTICATE failed');
    return next.asImapFlow();
  });
  const sleep = (ms: number): Promise<void> => {
    sleeps.push(ms);
    return sleeps.length <= instantSleeps ? Promise.resolve() : new Promise(() => undefined);
  };
  return { deps: { connect, sleep, debounceMs: 5 }, sleeps, connect };
}

const settle = (ms = 30): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('IDLE listener', () => {
  it('opens the folder read-only and coalesces a burst of notifications into one wake-up', async () => {
    const client = new FakeClient();
    const onWake = vi.fn(async () => undefined);
    const listener = new FolderListener(ACCOUNT, 'INBOX', onWake, harness([client]).deps);
    listener.start();
    await settle();
    expect(client.mailboxOpen).toHaveBeenCalledWith('INBOX', { readOnly: true });

    for (let count = 11; count <= 13; count += 1) client.emit('exists', { path: 'INBOX', count, prevCount: count - 1 });
    await settle();
    expect(onWake).toHaveBeenCalledTimes(1);
    // The wake-up reuses the listening connection: no second TLS handshake or LOGIN.
    expect(onWake).toHaveBeenCalledWith(ACCOUNT, expect.objectContaining({ path: 'INBOX' }), client);

    await listener.stop();
    expect(client.logout).toHaveBeenCalledTimes(1);
  });

  it('fetches mail the server never announced, found by asking the folder now and then', async () => {
    // QQ's IDLE misses some deliveries: without asking, such a message waits for the next poll.
    const client = new FakeClient();
    let uidNext = 11;
    client.mailboxOpen = vi.fn(async (path: string) => ({ path, uidNext: 11 }));
    const noop = vi.fn(async () => undefined);
    const status = vi.fn(async () => ({ path: 'INBOX', uidNext }));
    Object.assign(client, { noop, status });
    const onWake = vi.fn(async () => undefined);
    const listener = new FolderListener(ACCOUNT, 'INBOX', onWake, { ...harness([client]).deps, checkMs: 20 });
    listener.start();
    await settle(80);
    expect(status).toHaveBeenCalled();
    expect(noop).toHaveBeenCalled();
    expect(onWake).not.toHaveBeenCalled();

    uidNext = 12;
    await settle(80);
    expect(onWake).toHaveBeenCalledTimes(1);
    expect(onWake).toHaveBeenCalledWith(ACCOUNT, expect.objectContaining({ path: 'INBOX' }), client);
    // Once: the folder stands where it was the last time it was asked.
    await settle(80);
    expect(onWake).toHaveBeenCalledTimes(1);
    await listener.stop();
  });

  it('fetches once, when asked to catch up, now if it listens and otherwise as soon as it does', async () => {
    // Listening already: at once.
    const client = new FakeClient();
    const onWake = vi.fn(async () => undefined);
    const listener = new FolderListener(ACCOUNT, 'INBOX', onWake, { ...harness([client]).deps, checkMs: 0 });
    listener.start();
    await settle();
    listener.catchUp();
    await settle();
    expect(onWake).toHaveBeenCalledTimes(1);
    await listener.stop();

    // Not listening yet: once it does, and once only.
    let connected: ((client: ImapFlow) => void) | undefined;
    const later = new FakeClient();
    const slowWake = vi.fn(async () => undefined);
    const slow = new FolderListener(ACCOUNT, 'INBOX', slowWake, {
      connect: () => new Promise<ImapFlow>((resolve) => { connected = resolve; }), sleep: () => new Promise(() => undefined), debounceMs: 5, checkMs: 0,
    });
    slow.start();
    await settle();
    slow.catchUp();
    await settle();
    expect(slowWake).not.toHaveBeenCalled();
    connected!(later.asImapFlow());
    await settle();
    expect(slowWake).toHaveBeenCalledTimes(1);
    await settle();
    expect(slowWake).toHaveBeenCalledTimes(1);
    await slow.stop();
  });

  it('does not ask the folder when the check is off', async () => {
    const client = new FakeClient();
    const status = vi.fn(async () => ({ path: 'INBOX', uidNext: 99 }));
    Object.assign(client, { noop: vi.fn(async () => undefined), status });
    const listener = new FolderListener(ACCOUNT, 'INBOX', vi.fn(async () => undefined), { ...harness([client]).deps, checkMs: 0 });
    listener.start();
    await settle(80);
    expect(status).not.toHaveBeenCalled();
    await listener.stop();
  });

  it('reads how often to ask from IMAP_IDLE_CHECK_SECONDS', () => {
    delete process.env.IMAP_IDLE_CHECK_SECONDS;
    // Unset: a minute for QQ, whose notifications go missing; five for the rest.
    expect(idleCheckMs('qq')).toBe(60_000);
    expect(idleCheckMs('outlook')).toBe(300_000);
    expect(idleCheckMs()).toBe(300_000);
    process.env.IMAP_IDLE_CHECK_SECONDS = '0';
    expect(idleCheckMs()).toBe(0);
    process.env.IMAP_IDLE_CHECK_SECONDS = '5';
    expect(idleCheckMs()).toBe(15_000);
    process.env.IMAP_IDLE_CHECK_SECONDS = '120';
    expect(idleCheckMs()).toBe(120_000);
    expect(idleCheckMs('outlook')).toBe(120_000);
    process.env.IMAP_IDLE_CHECK_SECONDS = 'often';
    expect(idleCheckMs('qq')).toBe(60_000);
    delete process.env.IMAP_IDLE_CHECK_SECONDS;
  });

  it('fetches once more when notifications arrive during a wake-up', async () => {
    const client = new FakeClient();
    let finishFirst: () => void = () => undefined;
    const onWake = vi.fn()
      .mockImplementationOnce(() => new Promise<void>((resolve) => { finishFirst = resolve; }))
      .mockResolvedValue(undefined);
    const listener = new FolderListener(ACCOUNT, 'INBOX', onWake, harness([client]).deps);
    listener.start();
    await settle();

    client.emit('exists', { path: 'INBOX', count: 11, prevCount: 10 });
    await settle();
    expect(onWake).toHaveBeenCalledTimes(1);
    client.emit('exists', { path: 'INBOX', count: 12, prevCount: 11 });
    client.emit('exists', { path: 'INBOX', count: 13, prevCount: 12 });
    finishFirst();
    await settle();
    expect(onWake).toHaveBeenCalledTimes(2);
    await listener.stop();
  });

  it('resolves the spam token like the poll does', async () => {
    const client = new FakeClient();
    const listener = new FolderListener(ACCOUNT, 'spam', vi.fn(), harness([client]).deps);
    listener.start();
    await settle();
    expect(client.mailboxOpen).toHaveBeenCalledWith('Junk', { readOnly: true });
    await listener.stop();
  });

  it('stays on polling when the server does not advertise IDLE', async () => {
    const client = new FakeClient();
    client.capabilities.clear();
    const h = harness([client]);
    const listener = new FolderListener(ACCOUNT, 'INBOX', vi.fn(), h.deps);
    listener.start();
    await settle();
    expect(client.mailboxOpen).not.toHaveBeenCalled();
    expect(client.logout).toHaveBeenCalledTimes(1);
    // No reconnect loop: the folder is simply left to the scheduled poll.
    expect(h.connect).toHaveBeenCalledTimes(1);
    expect(h.sleeps).toEqual([]);
    await listener.stop();
  });

  it('refuses a folder the scheduled poll does not reconcile', async () => {
    const client = new FakeClient();
    const listener = new FolderListener({ ...ACCOUNT, folders: ['INBOX'] }, 'Archive', vi.fn(), harness([client]).deps);
    listener.start();
    await settle();
    expect(client.mailboxOpen).not.toHaveBeenCalled();
    expect(client.logout).toHaveBeenCalledTimes(1);
    await listener.stop();
  });

  it('reconnects with backoff after the server drops the connection', async () => {
    const first = new FakeClient();
    const second = new FakeClient();
    const h = harness([first, second], 1);
    const listener = new FolderListener(ACCOUNT, 'INBOX', vi.fn(), h.deps);
    listener.start();
    await settle();
    first.close();
    await settle();
    expect(h.sleeps).toEqual([2_000]);
    expect(h.connect).toHaveBeenCalledTimes(2);
    expect(second.mailboxOpen).toHaveBeenCalledWith('INBOX', { readOnly: true });
    await listener.stop();
    expect(second.logout).toHaveBeenCalledTimes(1);
  });

  it('backs off for a long time on non-transient failures and still stops promptly', async () => {
    const h = harness([]);
    const listener = new FolderListener(ACCOUNT, 'INBOX', vi.fn(), h.deps);
    listener.start();
    await settle();
    expect(h.connect).toHaveBeenCalledTimes(1);
    expect(h.sleeps).toEqual([5 * 60_000]);
    // stop() must not wait out a 15 minute backoff.
    await expect(Promise.race([listener.stop(), settle(500).then(() => 'timeout')])).resolves.toBeUndefined();
  });

  it('lets a wake-up finish before logging the connection out', async () => {
    // The wake-up runs the deduplicate, triage and deliver pipeline on this very
    // connection. Logging out underneath it abandons messages already marked
    // seen, and the next poll's dedup then drops them for good.
    const client = new FakeClient();
    let finish: () => void = () => undefined;
    const onWake = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const listener = new FolderListener(ACCOUNT, 'INBOX', onWake, harness([client]).deps);
    listener.start();
    await settle();

    client.emit('exists', { path: 'INBOX', count: 11, prevCount: 10 });
    await settle();
    expect(onWake).toHaveBeenCalledTimes(1);

    const stopping = listener.stop();
    await settle();
    expect(client.logout).not.toHaveBeenCalled();

    finish();
    await stopping;
    expect(client.logout).toHaveBeenCalledTimes(1);
  });

  it('escalates the backoff even when the failure itself is slow', async () => {
    // Reaching an unreachable host takes longer than the healthy threshold, so
    // timing the session from before the connect scored every failure as a
    // healthy session and pinned the delay at its 2s floor forever.
    vi.useFakeTimers({ toFake: ['Date'] });
    const sleeps: number[] = [];
    const deps: ListenerDeps = {
      connect: async () => {
        vi.setSystemTime(Date.now() + 90_000);
        throw new Error('ETIMEDOUT');
      },
      sleep: async (ms) => {
        sleeps.push(ms);
        if (sleeps.length >= 3) await new Promise<void>(() => undefined);
      },
      debounceMs: 5,
    };
    const listener = new FolderListener(ACCOUNT, 'INBOX', vi.fn(), deps);
    listener.start();
    await settle();

    expect(sleeps.slice(0, 3)).toEqual([2_000, 4_000, 8_000]);
    await listener.stop();
    vi.useRealTimers();
  });

  it('caps reconnect delays by failure type', () => {
    expect(reconnectDelayMs(1, true)).toBe(2_000);
    expect(reconnectDelayMs(3, true)).toBe(8_000);
    expect(reconnectDelayMs(10, true)).toBe(60_000);
    expect(reconnectDelayMs(1, false)).toBe(5 * 60_000);
    expect(reconnectDelayMs(2, false)).toBe(10 * 60_000);
    expect(reconnectDelayMs(20, false)).toBe(15 * 60_000);
  });
});

describe('IDLE supervisor', () => {
  it('is off unless IMAP_IDLE_ENABLED=true', () => {
    expect(idleEnabled()).toBe(false);
    process.env.IMAP_IDLE_ENABLED = 'true';
    expect(idleEnabled()).toBe(true);
  });

  it('creates one listener per account and folder and rejects the all token', () => {
    process.env.IMAP_IDLE_FOLDERS = 'INBOX, all, spam';
    expect(idleFolderTokens()).toEqual(['INBOX', 'all', 'spam']);
    const supervisor = new IdleSupervisor([ACCOUNT, { ...ACCOUNT, name: 'work', username: 'w@qq.com' }], vi.fn());
    expect(supervisor.listeners.map((l) => `${l.account.name}:${l.token}`).sort()).toEqual([
      'qq:INBOX', 'qq:spam', 'work:INBOX', 'work:spam',
    ]);
  });

  it('changes only the listeners of the mailboxes saved, and leaves the others connected', async () => {
    process.env.IMAP_IDLE_FOLDERS = 'INBOX';
    const WORK: Account = { ...ACCOUNT, name: 'work', username: 'w@qq.com' };
    const OLD: Account = { ...ACCOUNT, name: 'old', username: 'old@qq.com' };
    // Each sign-in gets a client of its own, named by who signed in; the sign-ins and sign-outs are written down in order.
    const clients: Array<{ who: string; client: FakeClient }> = [];
    const events: string[] = [];
    const connect = vi.fn(async (account: Account) => {
      const who = `${account.name}:${account.password}`;
      const client = new FakeClient();
      const logout = client.logout;
      client.logout = vi.fn(async () => { events.push(`out ${who}`); await logout(); });
      clients.push({ who, client });
      events.push(`in ${who}`);
      return client.asImapFlow();
    });
    const supervisor = new IdleSupervisor([ACCOUNT, WORK, OLD], vi.fn(), { connect, sleep: () => new Promise(() => undefined), debounceMs: 5 });
    supervisor.start();
    await settle();
    expect(clients.map((c) => c.who)).toEqual(['qq:x', 'work:x', 'old:x']);

    // One added, one with a new password, one removed, and one saved with only another name.
    const NEW: Account = { ...ACCOUNT, name: 'new', username: 'new@qq.com' };
    await supervisor.reconcile([{ ...ACCOUNT, name: 'renamed' }, { ...WORK, password: 'y' }, NEW]);
    await settle();
    const by = (who: string): FakeClient => clients.find((c) => c.who === who)!.client;
    // The one only renamed keeps its connection, and its listener goes by the new name.
    expect(by('qq:x').logout).not.toHaveBeenCalled();
    expect(clients.filter((c) => c.who.startsWith('qq:') || c.who.startsWith('renamed:'))).toHaveLength(1);
    // The changed one signed out before it signed in again; the removed one signed out; the new one signed in.
    expect(by('work:x').logout).toHaveBeenCalledTimes(1);
    expect(by('old:x').logout).toHaveBeenCalledTimes(1);
    expect(clients.map((c) => c.who).sort()).toEqual(['new:x', 'old:x', 'qq:x', 'work:x', 'work:y']);
    expect(events.indexOf('out work:x')).toBeLessThan(events.indexOf('in work:y'));
    expect(supervisor.listeners.map((l) => `${l.account.name}:${l.account.password}`).sort()).toEqual(['new:x', 'renamed:x', 'work:y']);

    // The same list again changes nothing; signed in to again, a mailbox connects again though nothing else changed.
    await supervisor.reconcile([{ ...ACCOUNT, name: 'renamed' }, { ...WORK, password: 'y' }, NEW]);
    expect(connect).toHaveBeenCalledTimes(5);
    await supervisor.reconcile([{ ...ACCOUNT, name: 'renamed' }, { ...WORK, password: 'y' }, NEW], new Set(['new@qq.com']));
    await settle();
    expect(connect).toHaveBeenCalledTimes(6);
    expect(by('new:x').logout).toHaveBeenCalledTimes(1);

    // Stopped, every listener signs out, and a later change starts nothing.
    await supervisor.stop();
    expect(by('qq:x').logout).toHaveBeenCalledTimes(1);
    expect(by('work:y').logout).toHaveBeenCalledTimes(1);
    await supervisor.reconcile([ACCOUNT, WORK]);
    await settle();
    expect(connect).toHaveBeenCalledTimes(6);
  });

  it('starts a new mailbox\'s listener at once while another mailbox is still signing out', async () => {
    process.env.IMAP_IDLE_FOLDERS = 'INBOX';
    const SLOW: Account = { ...ACCOUNT, name: 'slow', username: 'slow@qq.com' };
    let signedOut: (() => void) | undefined;
    const connect = vi.fn(async (account: Account) => {
      const client = new FakeClient();
      // The slow mailbox's server takes its time to say goodbye to its first listener.
      if (account.name === 'slow' && account.password === 'x') client.logout = vi.fn(() => new Promise<void>((resolve) => { signedOut = () => { client.close(); resolve(); }; }));
      return client.asImapFlow();
    });
    const supervisor = new IdleSupervisor([SLOW], vi.fn(), { connect, sleep: () => new Promise(() => undefined), debounceMs: 5 });
    supervisor.start();
    await settle();
    const NEXT: Account = { ...ACCOUNT, name: 'next', username: 'next@qq.com' };
    void supervisor.reconcile([{ ...SLOW, password: 'changed' }, NEXT]);
    await settle();
    // The new mailbox signed in; the changed one waits for its old listener's goodbye.
    expect(connect.mock.calls.map(([account]) => `${account.name}:${account.password}`)).toEqual(['slow:x', 'next:x']);
    signedOut!();
    await settle();
    expect(connect.mock.calls.map(([account]) => `${account.name}:${account.password}`)).toEqual(['slow:x', 'next:x', 'slow:changed']);
    await supervisor.stop();
  });

  it('starts only the latest of changes saved while a mailbox is signing out, and nothing once stopped', async () => {
    process.env.IMAP_IDLE_FOLDERS = 'INBOX';
    const BOX: Account = { ...ACCOUNT, name: 'box', username: 'box@qq.com' };
    const goodbyes: Array<() => void> = [];
    const connect = vi.fn(async (account: Account) => {
      const client = new FakeClient();
      // Every listener of this mailbox takes its time to say goodbye.
      client.logout = vi.fn(() => new Promise<void>((resolve) => { goodbyes.push(() => { client.close(); resolve(); }); }));
      void account;
      return client.asImapFlow();
    });
    const supervisor = new IdleSupervisor([BOX], vi.fn(), { connect, sleep: () => new Promise(() => undefined), debounceMs: 5 });
    supervisor.start();
    await settle();
    // Changed, and changed again before the first listener has said goodbye.
    void supervisor.reconcile([{ ...BOX, password: 'one' }]);
    void supervisor.reconcile([{ ...BOX, password: 'two' }]);
    await settle();
    expect(connect).toHaveBeenCalledTimes(1);
    goodbyes.shift()!();
    await settle();
    // The listener for the first change never started; only the latest signs in.
    expect(connect.mock.calls.map(([account]) => account.password)).toEqual(['x', 'two']);
    expect(supervisor.listeners.map((l) => l.account.password)).toEqual(['two']);

    // Changed once more and stopped while the old one is still saying goodbye: nothing starts after.
    void supervisor.reconcile([{ ...BOX, password: 'three' }]);
    const stopped = supervisor.stop();
    await settle();
    for (const goodbye of goodbyes.splice(0)) goodbye();
    await stopped;
    await settle();
    expect(connect.mock.calls.map(([account]) => account.password)).toEqual(['x', 'two']);
  });
});
