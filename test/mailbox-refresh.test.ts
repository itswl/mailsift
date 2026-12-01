import { describe, expect, it, vi } from 'vitest';
import './setup.js';
import type { Account } from '../src/config.js';
import { MailboxRefresher, type MailboxTargets } from '../src/services/mailbox-refresh.js';

/**
 * A mailbox saved while the service runs (src/services/mailbox-refresh.ts):
 * the poller has the new list at once, the listeners follow straight away,
 * and the mailboxes that are new or changed are checked, side by side.
 */

const account = (name: string, password = 'x'): Account => ({
  name, provider: 'qq', username: `${name}@qq.com`, host: 'imap.qq.com', port: 993,
  auth: 'password', password, folders: ['INBOX'], useSsl: true,
});

/** Targets that write down what was asked of them; a check stays under way until the test ends it. */
function targets(): MailboxTargets & { log: string[]; checks: Map<string, () => void> } {
  const log: string[] = [];
  const checks = new Map<string, () => void>();
  return {
    log,
    checks,
    setAccounts: (accounts) => { log.push(`poller ${accounts.map((a) => a.name).join(',')}`); },
    listen: async (accounts, renew) => {
      log.push(`listen ${accounts.map((a) => `${a.name}:${a.password}`).join(',')}${renew.size ? ` renew ${[...renew].join(',')}` : ''}`);
    },
    forget: (username) => { log.push(`forget ${username}`); },
    poll: (accounts) => {
      const names = accounts.map((a) => `${a.name}:${a.password}`).join(',');
      log.push(`check ${names}`);
      return new Promise<void>((resolve) => checks.set(names, resolve));
    },
  };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

describe('a mailbox saved while the service runs', () => {
  it('gives the poller the list at once, then listens and checks only what is new or changed', async () => {
    const t = targets();
    const refresher = new MailboxRefresher([account('qq'), account('work'), account('old')], t);
    refresher.update([account('qq'), account('work', 'y'), account('new')]);
    // What is gone or changed is let go of, and the poller has the list, before the call returns.
    expect(t.log.slice(0, 3)).toEqual(['forget work@qq.com', 'forget old@qq.com', 'poller qq,work,new']);
    await settle();
    // The listeners are brought to the list, and the two that are new or changed are checked: not qq, nor old.
    expect(t.log.slice(3)).toEqual(['listen qq:x,work:y,new:x', 'check work:y,new:x']);
    t.checks.get('work:y,new:x')!();
    await refresher.settled();
  });

  it('checks a mailbox saved during another one\'s check beside it, and does not wait for it', async () => {
    const t = targets();
    const refresher = new MailboxRefresher([account('qq')], t);
    refresher.update([account('qq'), account('slow')]);
    await settle();
    refresher.update([account('qq'), account('slow'), account('quick')]);
    await settle();
    expect(t.log.filter((line) => line.startsWith('check'))).toEqual(['check slow:x', 'check quick:x']);
    expect(t.log.filter((line) => line.startsWith('listen'))).toEqual(['listen qq:x,slow:x', 'listen qq:x,slow:x,quick:x']);
    t.checks.get('quick:x')!();
    t.checks.get('slow:x')!();
    await refresher.settled();
  });

  it('puts a fix in place for the listeners at once, and checks it once the check of the broken one ends', async () => {
    const t = targets();
    const refresher = new MailboxRefresher([account('qq')], t);
    refresher.update([account('qq'), account('box', 'wrong')]);
    await settle();
    // Put right while its first check is still trying.
    refresher.update([account('qq'), account('box', 'right')]);
    await settle();
    expect(t.log.at(-1)).toBe('listen qq:x,box:right');
    expect(t.log.filter((line) => line.startsWith('check'))).toEqual(['check box:wrong']);
    t.checks.get('box:wrong')!();
    await settle();
    expect(t.log.filter((line) => line.startsWith('check'))).toEqual(['check box:wrong', 'check box:right']);
    t.checks.get('box:right')!();
    await refresher.settled();
  });

  it('changes the listeners on every save, without waiting for an earlier change', async () => {
    const t = targets();
    const calls: string[] = [];
    t.listen = vi.fn((accounts: readonly Account[], renew: ReadonlySet<string>) => {
      calls.push(`${accounts.map((a) => a.name).join(',')}${renew.size ? ` renew ${[...renew].join(',')}` : ''}`);
      // An earlier change still signing out does not hold this one up.
      return new Promise<void>(() => undefined);
    });
    t.poll = async () => undefined;
    const refresher = new MailboxRefresher([account('qq')], t);
    refresher.update([account('qq'), account('a')]);
    refresher.update([account('qq'), account('b')], ['b@qq.com']);
    expect(calls).toEqual(['qq,a', 'qq,b renew b@qq.com']);
  });

  it('keeps a mailbox saved with only another name connected, and does not check it', async () => {
    const t = targets();
    const refresher = new MailboxRefresher([account('qq')], t);
    refresher.update([{ ...account('qq'), name: 'Personal', fromName: 'Me' }]);
    await refresher.settled();
    expect(t.log.filter((line) => line.startsWith('forget') || line.startsWith('check'))).toEqual([]);
    // The poller and the listeners go by the new name all the same.
    expect(t.log).toEqual(['poller Personal', 'listen Personal:x']);
  });

  it('connects again and checks a mailbox signed in to again, though nothing in it changed', async () => {
    const t = targets();
    const refresher = new MailboxRefresher([account('qq'), account('mail')], t);
    refresher.update([account('qq'), account('mail')], ['Mail@QQ.com']);
    await settle();
    expect(t.log).toEqual(['forget mail@qq.com', 'poller qq,mail', 'listen qq:x,mail:x renew mail@qq.com', 'check mail:x']);
    t.checks.get('mail:x')!();
    await refresher.settled();
  });

  it('does not check a mailbox that was only removed, nor one saved as it was', async () => {
    const t = targets();
    const refresher = new MailboxRefresher([account('qq'), account('old')], t);
    refresher.update([account('qq')]);
    refresher.update([account('qq')]);
    await refresher.settled();
    expect(t.log.filter((line) => line.startsWith('check'))).toEqual([]);
    expect(t.log).toContain('listen qq:x');
  });

  it('has the listeners of the mailboxes checked fetch what came in since, and not after a check that could not run', async () => {
    const t = targets();
    const caught: string[] = [];
    t.checked = (accounts) => { caught.push(accounts.map((a) => a.name).join(',')); };
    const refresher = new MailboxRefresher([account('qq')], t);
    refresher.update([account('qq'), account('new')]);
    await settle();
    expect(caught).toEqual([]);
    t.checks.get('new:x')!();
    await refresher.settled();
    expect(caught).toEqual(['new']);
    t.poll = async () => { throw new Error('IMAP down'); };
    refresher.update([account('qq'), account('new'), account('down')]);
    await refresher.settled();
    expect(caught).toEqual(['new']);
  });

  it('goes on when the listeners or the check fail, and leaves the mailbox to the next poll', async () => {
    const t = targets();
    t.listen = vi.fn(async () => { throw new Error('IMAP down'); });
    t.poll = vi.fn(async () => { throw new Error('IMAP down'); });
    const refresher = new MailboxRefresher([account('qq')], t);
    refresher.update([account('qq'), account('new')]);
    await expect(refresher.settled()).resolves.toBeUndefined();
    expect(t.poll).toHaveBeenCalledTimes(1);
  });

  it('takes no change once stopped, and lets the one under way finish', async () => {
    const t = targets();
    const refresher = new MailboxRefresher([account('qq')], t);
    refresher.update([account('qq'), account('new')]);
    await settle();
    const stopped = refresher.stop();
    let over = false;
    void stopped.then(() => { over = true; });
    await settle();
    expect(over).toBe(false);
    t.checks.get('new:x')!();
    await stopped;
    refresher.update([account('qq'), account('new'), account('late')]);
    expect(t.log.some((line) => line.includes('late'))).toBe(false);
  });
});
