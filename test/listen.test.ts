import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './setup.js';
import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allowMcpRequest, allowWebRequest, clientAddress, healthReport, RATE_TABLE_MAX, rateTableSize } from '../src/listen.js';
import { resetRuntimeControl, setServerMode } from '../src/services/runtime-control.js';
import { closeSettingsStore } from '../src/services/settings-store.js';
import { StateStore } from '../src/services/state.js';
import { HEARTBEAT_KEY } from '../src/services/watcher.js';
import { makeRequest } from './helpers.js';

/**
 * What holds for every request before it reaches a door: whose address it is
 * counted against, and the budget of requests a minute that address has. The
 * listener itself, over a socket, is test/mcp-http.test.ts.
 */

describe('the address a request is counted against', () => {
  const from = (headers: Record<string, string>): IncomingMessage => {
    const req = makeRequest({ headers });
    Object.defineProperty(req, 'socket', { value: { remoteAddress: '172.18.0.5' } });
    return req;
  };

  it('is the socket address unless a proxy is declared', () => {
    expect(clientAddress(from({ 'x-real-ip': '9.9.9.9', 'cf-connecting-ip': '8.8.8.8' }))).toBe('172.18.0.5');
  });

  it('is the real client from the forwarded headers when one is declared', () => {
    // Behind a proxy every request shares the proxy's address, so a per-client
    // limit becomes one shared bucket and a single noisy caller locks everyone
    // else out, this operator's own browser included.
    process.env.TRUSTED_PROXY = 'true';
    expect(clientAddress(from({ 'cf-connecting-ip': '8.8.8.8', 'x-real-ip': '9.9.9.9' }))).toBe('8.8.8.8');
    expect(clientAddress(from({ 'x-real-ip': '9.9.9.9' }))).toBe('9.9.9.9');
    expect(clientAddress(from({ 'x-forwarded-for': '7.7.7.7, 172.18.0.5' }))).toBe('7.7.7.7');
    expect(clientAddress(from({}))).toBe('172.18.0.5');
  });
});

describe('the budget of requests a minute', () => {
  it('gives the page a budget of its own, ten times an agent\'s, so an agent on the same address does not lock it out', () => {
    const at = Date.parse('2026-11-17T00:00:00Z');
    // An agent on the same address uses up its budget...
    for (let n = 0; n < 120; n += 1) expect(allowMcpRequest('shared-address', at + n)).toBe(true);
    expect(allowMcpRequest('shared-address', at + 200)).toBe(false);
    // ...and the page on it reads on, ten times as long.
    expect(Array.from({ length: 1200 }, (_, n) => allowWebRequest('shared-address', at + n)).every(Boolean)).toBe(true);
    expect(allowWebRequest('shared-address', at + 1300)).toBe(false);
    // Each is counted by the minute: when it is over, the budget is whole again.
    expect(allowMcpRequest('shared-address', at + 60_000)).toBe(true);
    expect(allowWebRequest('shared-address', at + 60_000)).toBe(true);
  });

  it('is what the deployment sets it to, for an agent and for the page with it', () => {
    process.env.MCP_RATE_LIMIT_PER_MINUTE = '2';
    const at = Date.parse('2026-11-17T02:00:00Z');
    expect([1, 2, 3].map((n) => allowMcpRequest('a-small-budget', at + n))).toEqual([true, true, false]);
    expect(Array.from({ length: 21 }, (_, n) => allowWebRequest('a-small-budget', at + n))).toEqual([...Array<boolean>(20).fill(true), false]);
    // A setting that is no number is the default, not no budget at all.
    process.env.MCP_RATE_LIMIT_PER_MINUTE = 'plenty';
    expect(Array.from({ length: 121 }, (_, n) => allowMcpRequest('a-default-budget', at + n)).filter(Boolean)).toHaveLength(120);
  });

  it('does not let a stream of addresses grow the budget tables without end', () => {
    const at = Date.parse('2026-11-17T01:00:00Z');
    const before = rateTableSize();
    for (let n = 0; n < RATE_TABLE_MAX * 2; n += 1) allowMcpRequest(`passer-by-${n}`, at + n);
    expect(rateTableSize() - before).toBeLessThanOrEqual(RATE_TABLE_MAX);
    for (let n = 0; n < RATE_TABLE_MAX * 2; n += 1) allowWebRequest(`passer-by-${n}`, at + n);
    expect(rateTableSize()).toBeLessThanOrEqual(RATE_TABLE_MAX * 2);
    // A client still within its minute keeps what it has used.
    for (let n = 0; n < 120; n += 1) allowMcpRequest('busy', at + RATE_TABLE_MAX * 2 + n);
    expect(allowMcpRequest('busy', at + RATE_TABLE_MAX * 2 + 200)).toBe(false);
  });
});

describe('what the health check answers', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mailsift-listen-'));
    process.env.STATE_DB_PATH = join(dir, 'mailsift.db');
    resetRuntimeControl();
  });

  afterEach(() => {
    vi.useRealTimers();
    closeSettingsStore();
    resetRuntimeControl();
    rmSync(dir, { recursive: true, force: true });
  });

  const beat = (at: number): void => {
    const store = new StateStore();
    try {
      store.setMeta(HEARTBEAT_KEY, new Date(at).toISOString());
    } finally {
      store.close();
    }
  };

  it('is healthy while it waits for setup or has no mailbox to check, whatever the last check was', () => {
    beat(Date.now() - 7 * 86_400_000);
    for (const mode of ['setup', 'idle'] as const) {
      setServerMode(mode);
      const report = healthReport();
      expect(report).toMatchObject({ status: 'ok', mode, version: expect.any(String), boot: expect.any(String) });
      expect(report).not.toHaveProperty('lastPollAt');
    }
  });

  it('is stale once mailboxes are being checked and no check has finished for three intervals', () => {
    setServerMode('running');
    process.env.POLL_INTERVAL_SECONDS = '60';
    const started = Date.now();
    // Before the first check of this boot has finished (a large backfill can take a while), still fine.
    expect(healthReport().status).toBe('ok');
    beat(started - 3_600_000);
    expect(healthReport()).toMatchObject({ status: 'ok', lastPollAt: new Date(started - 3_600_000).toISOString() });
    // A quarter of an hour on, with nothing since: the checks have stopped.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(started + 16 * 60_000);
    expect(healthReport().status).toBe('stale');
    // A check that finished within three intervals and a little is health again.
    beat(Date.now() - (3 * 60 + 100) * 1000);
    expect(healthReport().status).toBe('ok');
    beat(Date.now() - (3 * 60 + 130) * 1000);
    expect(healthReport().status).toBe('stale');
  });
});
