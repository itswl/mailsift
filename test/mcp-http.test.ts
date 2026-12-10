import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './setup.js';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import type { AddressInfo, Server } from 'node:net';
import { Client, StreamableHTTPClientTransport, type VersionNegotiationOptions } from '@modelcontextprotocol/client';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';
import { CLIENT_CAPABILITIES_META_KEY, PROTOCOL_VERSION_META_KEY } from '@modelcontextprotocol/server';
import { MCP_MAX_REQUEST_BODY_BYTES } from '../src/mcp.js';
import { startHttp as startMcpHttp } from '../src/listen.js';
import { forgetBudgets } from '../src/listen.js';
import { SKILL_URI, skillCatalogOrNone } from '../src/mcp-skills.js';
import { StateStore } from '../src/services/state.js';
import { getAgent, listAgents, makeAgent, revokeAgent } from '../src/agents/registry.js';
import { closeSettingsStore, readSettings, updateSettings } from '../src/services/settings-store.js';
import { setSettingsAccounts } from '../src/config.js';
import { resetRuntimeControl } from '../src/services/runtime-control.js';
import { sendBodyLimit } from '../src/web-actions.js';

/**
 * The skill is read as the endpoint starts. It reads the same here as there;
 * through this it can be made to come to nothing, to see what the endpoint
 * does without it.
 */
vi.mock('../src/mcp-skills.js', async (original) => {
  const real = await original<typeof import('../src/mcp-skills.js')>();
  return { ...real, skillCatalogOrNone: vi.fn(real.skillCatalogOrNone) };
});

/**
 * Who a caller is lives in the HTTP layer, not in createServer.
 *
 * createServer is handed a principal, so a unit test of it proves only that
 * the grants it is given are honoured. Whether a presented bearer token names
 * an agent, which one, and that nothing else in a request can, is decided
 * here and is the part a leak would exploit. The three tokens of 0.3 are
 * what these tests present: as the listener starts they are carried over as
 * the agents `reader` (reads), `operator` (the mailbox) and `admin` (the
 * settings besides), so a client connected before the upgrade keeps exactly
 * what it had.
 */
const READ = 'r'.repeat(64);
const WRITE = 'w'.repeat(64);
const ADMIN = 'a'.repeat(64);

/** The skill as the repository has it, which is what the endpoint serves. */
const skillFile = (): string => readFileSync(new URL('../.agents/skills/mailsift/SKILL.md', import.meta.url), 'utf8');

let server: Server | undefined;
let dir: string;

beforeEach(() => {
  // Each test is a server of its own: whatever an earlier one spent, and whoever its tokens named, is not this one's.
  forgetBudgets();
  dir = mkdtempSync(join(tmpdir(), 'mailsift-mcp-http-'));
  process.env.STATE_DB_PATH = join(dir, 'state.db');
  process.env.MAILSIFT_KEY_FILE = join(dir, 'mailsift.key');
  process.env.MCP_BIND = '127.0.0.1';
  process.env.MCP_PORT = '0';
});

afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
  closeSettingsStore();
  setSettingsAccounts(undefined);
  resetRuntimeControl();
  rmSync(dir, { recursive: true, force: true });
});

async function start(options: Parameters<typeof startMcpHttp>[0] = {}): Promise<string> {
  server = await startMcpHttp(options);
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}/mcp`;
}

/** One call, as a client makes it. Stateless Streamable HTTP answers a single call as one SSE event. */
async function rpc(url: string, token: string, method: string, params: Record<string, unknown> = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!res.ok) return { status: res.status, body: {} };
  const text = await res.text();
  const payload = text.startsWith('event:') || text.startsWith('data:')
    ? text.split('\n').find((line) => line.startsWith('data:'))!.slice('data:'.length)
    : text;
  return { status: res.status, body: JSON.parse(payload) as Record<string, unknown> };
}

async function listTools(url: string, token: string): Promise<{ status: number; names: string[] }> {
  const { status, body } = await rpc(url, token, 'tools/list');
  const result = body['result'] as { tools?: Array<{ name: string }> } | undefined;
  return { status, names: (result?.tools ?? []).map((t) => t.name) };
}

/** A tool's answer over the endpoint: its first block, as the JSON the tools answer with. */
async function tool(url: string, token: string, name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const { body } = await rpc(url, token, 'tools/call', { name, arguments: args });
  const result = body['result'] as { isError?: boolean; content?: Array<{ type: string; text: string }> } | undefined;
  expect(result?.isError ?? false, JSON.stringify(body)).toBe(false);
  return JSON.parse(result!.content![0]!.text) as Record<string, unknown>;
}

/** A tool's refusal over the endpoint. */
async function refusal(url: string, token: string, name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const { body } = await rpc(url, token, 'tools/call', { name, arguments: args });
  const result = body['result'] as { isError?: boolean; content?: Array<{ type: string; text: string }> } | undefined;
  expect(result?.isError, JSON.stringify(body)).toBe(true);
  return JSON.parse(result!.content![0]!.text) as Record<string, unknown>;
}

/** What the write token's agent is offered beyond the read token's: everything that changes mail, the queue or the rules. */
const WRITE_TOOLS = [
  'hand_to_owner', 'manage_mail', 'mark_handled', 'record_feedback', 'release_mail', 'retry_dead_letter', 'send_mail',
  'set_signature', 'set_triage_rules', 'snooze', 'take_mail',
];
/** What the admin token's agent is offered on top of those: the settings. */
const ADMIN_TOOLS = [
  'get_settings', 'manage_mailbox', 'remove_push_device', 'test_model', 'test_notifications', 'update_settings',
];

/** The agents there are, read from the database the listener wrote them to. */
function agents(): Array<{ name: string; active: boolean; role: string }> {
  const store = new StateStore();
  try {
    return listAgents(store).map((agent) => ({ name: agent.name, active: agent.active, role: agent.role }));
  } finally {
    store.close();
  }
}

describe('bearer credentials decide the tool set', () => {
  it('gives a read token everything except the tools that change something', async () => {
    process.env.MCP_TOKEN = READ;
    process.env.MCP_WRITE_TOKEN = WRITE;
    const url = await start();

    const { status, names } = await listTools(url, READ);
    expect(status).toBe(200);
    expect(names).toContain('list_mail');
    expect(names).toContain('read_message');
    // What the page only shows, the page has here too.
    expect(names).toEqual(expect.arrayContaining(['get_conversation', 'list_push_devices']));
    // A check of the mailboxes needs the server's poller: a bare endpoint does not offer it.
    expect(names).not.toContain('refresh');
    // Nothing that changes a mailbox, sends mail, or changes how mail is judged.
    for (const name of WRITE_TOOLS) expect(names, name).not.toContain(name);
    for (const name of ADMIN_TOOLS) expect(names, name).not.toContain(name);
    // Each token was carried over as an agent of its own, named for what it was.
    expect(agents()).toEqual([
      { name: 'operator', active: true, role: 'operator' }, { name: 'reader', active: true, role: 'observer' },
    ]);
    expect((await tool(url, READ, 'whoami'))).toMatchObject({ you: 'agent:reader', kind: 'agent', grants: { triage: 'off', send: 'off', settings: 'off' } });
    expect((await tool(url, WRITE, 'whoami'))).toMatchObject({ you: 'agent:operator', grants: { triage: 'on', send: 'on', delete: 'on', settings: 'off', codes: 'off' } });
  });

  it('gives the write token the full surface, sending included, and none of the settings', async () => {
    process.env.MCP_TOKEN = READ;
    process.env.MCP_WRITE_TOKEN = WRITE;
    process.env.MCP_ADMIN_TOKEN = ADMIN;
    const url = await start({ adminAuth: true });

    const { names } = await listTools(url, WRITE);
    for (const name of WRITE_TOOLS) expect(names, name).toContain(name);
    for (const name of ADMIN_TOOLS) expect(names, name).not.toContain(name);
    // Not listed, and not reachable by name either: refused for the grant it lacks.
    expect(await refusal(url, WRITE, 'get_settings')).toMatchObject({ code: 'NOT_GRANTED' });
    // What only the owner does is refused to it whatever it holds, and what 0.3 did with a token is no operation at all.
    expect(await refusal(url, WRITE, 'make_agent', { name: 'another' })).toMatchObject({ code: 'OWNER_ONLY' });
    expect(await refusal(url, WRITE, 'rotate_token', { kind: 'admin' })).toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('gives the admin token everything an agent can be granted, the settings included, and nothing of the leash', async () => {
    process.env.MCP_TOKEN = READ;
    process.env.MCP_WRITE_TOKEN = WRITE;
    process.env.MCP_ADMIN_TOKEN = ADMIN;
    const url = await start({ adminAuth: true });

    const { names } = await listTools(url, ADMIN);
    for (const name of [...WRITE_TOOLS, ...ADMIN_TOOLS]) expect(names, name).toContain(name);
    expect(names).toContain('list_mail');
    // The settings answer it, and say nothing of tokens: those are agents now.
    const settings = await tool(url, ADMIN, 'get_settings', { keys: ['DIGEST_HOUR'] });
    expect(settings).toMatchObject({ mode: 'setup', settings: [{ key: 'DIGEST_HOUR' }] });
    expect(settings).not.toHaveProperty('tokens');
    expect(await refusal(url, ADMIN, 'update_settings', { values: {} })).toMatchObject({ code: 'INVALID_ARGUMENT' });
    // Who the agents are and what each may do is the owner's alone: no token reaches it, this one included.
    for (const name of ['list_agents', 'make_agent', 'set_grants', 'revoke_agent', 'decide_proposal']) {
      expect(names, name).not.toContain(name);
      expect(await refusal(url, ADMIN, name, { name: 'admin', grants: { codes: 'on' }, id: 1, decision: 'approve' }), name)
        .toMatchObject({ code: 'OWNER_ONLY' });
    }
    // The other two tokens get nothing of the settings, with this one issued beside them.
    for (const token of [READ, WRITE]) {
      for (const name of ADMIN_TOOLS) expect((await listTools(url, token)).names, name).not.toContain(name);
    }
  });

  it('answers to the tokens of 0.3 as agents, and keeps them stored, so a server rolled back to 0.3 keeps its clients', async () => {
    // As a database from 0.3 has them: stored in the settings, and handed to the process as it starts.
    updateSettings((doc) => { doc.values['MCP_TOKEN'] = READ; doc.values['MCP_WRITE_TOKEN'] = WRITE; doc.values['DIGEST_HOUR'] = '8'; });
    process.env.MCP_TOKEN = READ;
    process.env.MCP_WRITE_TOKEN = WRITE;
    const url = await start({ adminAuth: true });
    expect(readSettings().values).toEqual({ MCP_TOKEN: READ, MCP_WRITE_TOKEN: WRITE, DIGEST_HOUR: '8' });
    expect((await listTools(url, WRITE)).names).toContain('send_mail');
    // A token is kept only as its digest: neither value is anywhere in the agents' table.
    const store = new StateStore();
    try {
      const kept = JSON.stringify(store.testSql.prepare('SELECT * FROM agents').all());
      expect(kept).not.toContain(READ);
      expect(kept).not.toContain(WRITE);
      // Revoked, or given a new token, an agent takes its 0.3 token with it: a rollback must not bring it back.
      revokeAgent(store, 'operator');
      expect(readSettings().values).toEqual({ MCP_TOKEN: READ, DIGEST_HOUR: '8' });
      makeAgent(store, { name: 'reader' });
      expect(readSettings().values).toEqual({ DIGEST_HOUR: '8' });
    } finally {
      store.close();
    }
  });

  it('registers no write tool when no write token is configured', async () => {
    // The default deployment: one token, strictly read-only.
    process.env.MCP_TOKEN = READ;
    delete process.env.MCP_WRITE_TOKEN;
    const url = await start();

    const { names } = await listTools(url, READ);
    for (const name of WRITE_TOOLS) expect(names, name).not.toContain(name);
  });

  it('has no settings tool for a value nobody was issued, whoever presents it', async () => {
    process.env.MCP_TOKEN = READ;
    process.env.MCP_WRITE_TOKEN = WRITE;
    delete process.env.MCP_ADMIN_TOKEN;
    // No admin token was issued: the value in the header is anybody's, and names no agent.
    const issued = await start({ adminAuth: true });
    expect((await listTools(issued, ADMIN)).status).toBe(401);
    for (const name of ADMIN_TOOLS) expect((await listTools(issued, WRITE)).names, name).not.toContain(name);
    expect(agents().map((agent) => agent.name)).toEqual(['operator', 'reader']);
  });

  it('carries a token over once: an agent the owner revoked is not put back to work by the next start', async () => {
    process.env.MCP_TOKEN = READ;
    process.env.MCP_WRITE_TOKEN = WRITE;
    const first = await start();
    expect((await listTools(first, WRITE)).status).toBe(200);
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
    // The owner takes the operator's token away. The environment still holds the value.
    const store = new StateStore();
    try {
      revokeAgent(store, 'operator');
    } finally {
      store.close();
    }
    const again = await start();
    expect((await listTools(again, WRITE)).status).toBe(401);
    expect((await listTools(again, READ)).status).toBe(200);
    expect(agents()).toEqual([
      { name: 'reader', active: true, role: 'observer' }, { name: 'operator', active: false, role: 'operator' },
    ]);
  });

  it('answers to an agent the owner made, by its own token, from its very next call after a grant is moved', async () => {
    const url = await start();
    const store = new StateStore();
    try {
      const { token } = makeAgent(store, { name: 'hermes' });
      // An assistant: it works the queue, and asks before it sends or bins.
      const names = (await listTools(url, token)).names;
      expect(names).toEqual(expect.arrayContaining(['take_mail', 'mark_handled', 'manage_mail', 'send_mail', 'hand_to_owner']));
      for (const name of ADMIN_TOOLS) expect(names, name).not.toContain(name);
      expect(await tool(url, token, 'whoami')).toMatchObject({ you: 'agent:hermes', grants: { triage: 'on', send: 'ask', delete: 'ask' } });
      // Being there to take mail is written beside it.
      expect(getAgent(store, 'hermes')?.lastSeenAt).toEqual(expect.any(String));
      // Revoked, it is refused from its next call.
      revokeAgent(store, 'hermes');
      expect((await listTools(url, token)).status).toBe(401);
    } finally {
      store.close();
    }
  });

  it('rejects a token that is neither', async () => {
    process.env.MCP_TOKEN = READ;
    process.env.MCP_WRITE_TOKEN = WRITE;
    const url = await start();

    expect((await listTools(url, 'x'.repeat(64))).status).toBe(401);
    expect((await listTools(url, '')).status).toBe(401);
  });

  it('carries one value used for two of them over as one agent, with the lesser of what the two had', async () => {
    // Sharing the value must not hand every reader the write tools, or either of them the settings. A token names
    // one agent, so the value is carried over once, as the first and least of the kinds it was given for.
    process.env.MCP_TOKEN = READ;
    process.env.MCP_WRITE_TOKEN = READ;
    process.env.MCP_ADMIN_TOKEN = WRITE;
    const url = await start({ adminAuth: true });
    expect(agents()).toEqual([
      { name: 'admin', active: true, role: 'custom' }, { name: 'reader', active: true, role: 'observer' },
    ]);
    const shared = (await listTools(url, READ)).names;
    for (const name of [...WRITE_TOOLS, ...ADMIN_TOOLS]) expect(shared, name).not.toContain(name);
  });

  it('offers a check of the mailboxes when the server has a poller to run, to a reader too', async () => {
    process.env.MCP_TOKEN = READ;
    let polls = 0;
    const url = await start({
      onRefresh: async () => { polls += 1; return { accountsOk: 1, accountsFailed: 0, fetched: 3, fresh: 1, pushed: 0, queued: 1, spamRescued: 0, failures: [] }; },
    });
    expect((await listTools(url, READ)).names).toContain('refresh');
    expect(await tool(url, READ, 'refresh')).toMatchObject({ accountsOk: 1, fetched: 3 });
    expect(polls).toBe(1);
  });

  it('records a rejected attempt without storing what was presented', async () => {
    process.env.MCP_TOKEN = READ;
    const url = await start();
    await listTools(url, 'x'.repeat(64));

    const store = new StateStore();
    try {
      const rejected = store.mcpAuditByAction().find((row) => row.action === 'unauthorized');
      expect(rejected).toMatchObject({ calls: 1, failures: 1 });
      // Only the outcome and a hash of the caller address are kept.
      expect(JSON.stringify(store.mcpAuditByAction())).not.toContain('x'.repeat(64));
    } finally {
      store.close();
    }
  });
});

describe('a server reached under a name', () => {
  /** A request under a chosen Host, which fetch does not let a caller set. */
  function under(
    port: number, host: string, path = '/mcp', extra: Record<string, string> = {}, method = 'POST',
  ): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1', port, path, method,
        headers: { host, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...extra },
      }, (res) => {
        let body = '';
        res.on('data', (chunk: Buffer) => { body += chunk.toString(); });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      });
      req.on('error', reject);
      req.end(method === 'POST' ? JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) : undefined);
    });
  }

  it('turns away a request that arrived under another site’s name, and takes nobody for an agent without a token', async () => {
    // What DNS rebinding looks like from here: a page elsewhere pointed a host
    // name of its own at 127.0.0.1, and the browser sends that name in Host.
    delete process.env.MCP_TOKEN;
    delete process.env.MCP_WRITE_TOKEN;
    delete process.env.MCP_ADMIN_TOKEN;
    delete process.env.MCP_ALLOWED_HOSTS;
    await start();
    const { port } = server!.address() as AddressInfo;
    // Refused before anything else: a name that is not this machine's, over plain HTTP.
    const rebound = await under(port, `evil.example:${port}`);
    expect(rebound.status).toBe(403);
    expect(rebound.body).toContain('https_required');
    expect(rebound.body).not.toContain('list_mail');
    expect((await under(port, 'evil.example', '/v1/overview', {}, 'GET')).status).toBe(403);
    // MCP answers an agent's token and nothing else, at this machine's own names too: with no agent there is nobody.
    const local = await under(port, `127.0.0.1:${port}`);
    expect(local.status).toBe(401);
    expect(local.body).not.toContain('list_mail');
    expect((await under(port, `localhost:${port}`)).status).toBe(401);
  });

  it('takes a request at a localhost name for the owner only where no settings store stands behind the page', async () => {
    delete process.env.MCP_ALLOWED_HOSTS;
    // The TLS proxy these requests simulate is a declared one: forwarding
    // headers are believed only when the deployment says a proxy is in front.
    process.env.TRUSTED_PROXY = 'true';
    // The preview and the tests: no password to sign in with, so the owner is whoever asks at this machine's own name.
    await start();
    const { port } = server!.address() as AddressInfo;
    const open = await under(port, `127.0.0.1:${port}`, '/v1/whoami', {}, 'GET');
    expect(open.status).toBe(200);
    expect(JSON.parse(open.body)).toMatchObject({ ok: true, result: { you: 'owner', kind: 'owner' } });
    // Behind a TLS proxy under a public name it is nobody, unless the deployment lists that name as its own.
    const proxied = { 'x-forwarded-proto': 'https' };
    expect((await under(port, 'mail.example.org', '/v1/whoami', proxied, 'GET')).status).toBe(401);
    process.env.MCP_ALLOWED_HOSTS = 'mail.example.org';
    expect((await under(port, 'mail.example.org', '/v1/whoami', proxied, 'GET')).status).toBe(200);
    delete process.env.MCP_ALLOWED_HOSTS;
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
    // The server itself: the owner is a browser signed in with the password, at any name, this machine's included.
    await start({ adminAuth: true });
    const served = (server!.address() as AddressInfo).port;
    const closed = await under(served, `127.0.0.1:${served}`, '/v1/whoami', {}, 'GET');
    expect(closed.status).toBe(401);
    expect(closed.body).not.toContain('owner');
    delete process.env.TRUSTED_PROXY;
  });

  it('takes a public name only over HTTPS, and then asks for the token', async () => {
    process.env.TRUSTED_PROXY = 'true'; // the TLS proxy simulated below is a declared one
    process.env.MCP_TOKEN = READ;
    delete process.env.MCP_WRITE_TOKEN;
    delete process.env.MCP_ADMIN_TOKEN;
    await start();
    const { port } = server!.address() as AddressInfo;
    // Plain HTTP under a public name would carry the token in the clear.
    expect((await under(port, 'mail.example.org')).status).toBe(403);
    // Behind a TLS proxy it is refused for the missing token, not for the name.
    expect((await under(port, 'mail.example.org', '/mcp', { 'x-forwarded-proto': 'https' })).status).toBe(401);
    // With it, the agent is answered under that name: on /mcp, and under /v1 by the same token.
    const bearer = { 'x-forwarded-proto': 'https', authorization: `Bearer ${READ}` };
    expect((await under(port, 'mail.example.org', '/mcp', bearer)).status).toBe(200);
    const called = await under(port, 'mail.example.org', '/v1/whoami', bearer);
    expect(called.status).toBe(200);
    expect(JSON.parse(called.body)).toMatchObject({ ok: true, result: { you: 'agent:reader' } });
    // A token that names no agent is refused there too, and is never taken for the owner's browser.
    const wrong = await under(port, `127.0.0.1:${port}`, '/v1/whoami', { authorization: `Bearer ${'x'.repeat(64)}` });
    expect(wrong.status).toBe(401);
    delete process.env.TRUSTED_PROXY;
  });
});

describe('a letter from the page is one large request', () => {
  it('is given long enough to arrive over a slow uplink, not the five minutes Node gives every request', async () => {
    process.env.MCP_TOKEN = READ;
    await start();
    // The largest letter at a modest 64 KiB a second (about half a megabit).
    const need = Math.ceil(sendBodyLimit() / (64 * 1024)) * 1000;
    expect(need).toBeGreaterThan(300_000);
    expect((server as unknown as { requestTimeout: number }).requestTimeout).toBeGreaterThanOrEqual(need);
    // Raised to its ceiling, the limit on files raises the time with it.
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    process.env.SMTP_ATTACHMENT_MAX_BYTES = String(35 * 1024 * 1024);
    await start();
    expect((server as unknown as { requestTimeout: number }).requestTimeout).toBeGreaterThanOrEqual(Math.ceil(sendBodyLimit() / (64 * 1024)) * 1000);
    expect(sendBodyLimit()).toBeGreaterThan(40 * 1024 * 1024);
  });
});

describe('one request to /mcp has a size of its own', () => {
  it('is refused by its size alone before anything in it is parsed, says the limit, and is read whole just inside it', async () => {
    process.env.MCP_TOKEN = READ;
    const url = await start();
    const limit = MCP_MAX_REQUEST_BODY_BYTES;
    // The same call, padded past what a whole request may carry, and again just inside it.
    const call = (padding: number) => JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_mail', arguments: { note: 'x'.repeat(padding) } },
    });
    const send = (body: string) => fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${READ}` },
      body,
    });
    const over = await send(call(limit));
    expect(over.status).toBe(413);
    const refused = JSON.parse(await over.text()) as { error: { code: number; message: string } };
    // The transport's own answer, in the protocol's reserved range for it.
    expect(refused.error.code).toBe(-32000);
    expect(refused.error.message).toContain(String(limit));
    // Just inside the limit the call is read to its end and answered like any other.
    const { status, body } = await rpc(url, READ, 'tools/call', { name: 'list_mail', arguments: { note: 'x'.repeat(limit - 4096) } });
    expect(status).toBe(200);
    expect(body['result']).toBeDefined();
    expect(body['error']).toBeUndefined();
  });

  it('has its refusal reach a caller that is still sending, every time it asks', async () => {
    process.env.MCP_TOKEN = READ;
    const url = await start();
    // A caller learns the limit from the answer, so the answer has to get past what it is still sending.
    const body = JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_mail', arguments: { note: 'x'.repeat(MCP_MAX_REQUEST_BODY_BYTES) } },
    });
    for (let ask = 1; ask <= 8; ask += 1) {
      const refused = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${READ}` },
        body,
      }).catch((error: Error) => {
        throw new Error(`ask ${ask} was cut off: ${error.message}, ${(error.cause as Error | undefined)?.message ?? ''}`);
      });
      expect(refused.status, `ask ${ask}`).toBe(413);
      expect(((await refused.json()) as { error: { message: string } }).error.message).toContain(String(MCP_MAX_REQUEST_BODY_BYTES));
    }
  });

  it('waits for a caller that is still sending before it refuses it, so that the caller reads the refusal', async () => {
    process.env.MCP_TOKEN = READ;
    await start();
    const { port } = server!.address() as AddressInfo;
    // Declared one byte over the limit and sent in two pieces with a pause between: the server has
    // its reason to answer after the first. A caller that uploads for minutes is this, for longer.
    const declared = MCP_MAX_REQUEST_BODY_BYTES + 1;
    const first = 'x'.repeat(1024);
    const answer = await new Promise<string>((resolve, reject) => {
      const socket = connect(port, '127.0.0.1');
      let heard = Buffer.alloc(0);
      let finished = false;
      socket.setTimeout(10_000, () => socket.destroy(new Error('no answer')));
      socket.on('error', reject);
      socket.on('data', (chunk: Buffer) => { heard = Buffer.concat([heard, chunk]); });
      socket.on('close', () => {
        // Closed before the caller was done: that is an answer sent while the rest was still coming.
        if (finished) resolve(heard.toString('utf8'));
        else reject(new Error(`the line was closed while the caller was still sending; it had heard: ${heard.toString('utf8').slice(0, 60)}`));
      });
      socket.on('connect', () => {
        socket.write(
          `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\ncontent-type: application/json\r\naccept: application/json, text/event-stream\r\n` +
            `authorization: Bearer ${READ}\r\ncontent-length: ${declared}\r\n\r\n${first}`,
        );
        setTimeout(() => {
          // Answered now, the answer would be followed by a close with the rest still coming, and
          // what the caller reads of that is a reset.
          if (heard.length > 0) {
            socket.destroy();
            reject(new Error(`answered while the caller was still sending: ${heard.toString('utf8').slice(0, 60)}`));
            return;
          }
          finished = true;
          socket.end('x'.repeat(declared - first.length));
        }, 700);
      });
    });
    expect(answer.split('\r\n')[0]).toBe('HTTP/1.1 413 Payload Too Large');
    // The answer comes in chunks: its JSON is from the first brace to the last.
    const body = JSON.parse(answer.slice(answer.indexOf('{'), answer.lastIndexOf('}') + 1)) as { error: { code: number; message: string } };
    expect(body.error.code).toBe(-32000);
    expect(body.error.message).toContain(String(MCP_MAX_REQUEST_BODY_BYTES));
  });
});

describe('the revision a client is served on', () => {
  /** The SDK's own client at the endpoint with the read credential, asked for a revision the way a client asks. */
  async function connected(url: string, negotiation?: VersionNegotiationOptions): Promise<Client> {
    const client = new Client(
      { name: 'mcp-test', version: '0.0.0' },
      negotiation ? { versionNegotiation: negotiation } : {},
    );
    await client.connect(new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { authorization: `Bearer ${READ}` } },
    }));
    return client;
  }

  it('is 2026-07-28 for a client that asks for it, and the skill is on it', async () => {
    process.env.MCP_TOKEN = READ;
    const url = await start();
    // The second is a client that asks what is on offer and takes the newest; the first takes nothing else.
    for (const negotiation of [{ mode: { pin: '2026-07-28' } }, { mode: 'auto' }] as const) {
      const client = await connected(url, negotiation);
      try {
        expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28');
        const skills = new SkillsClient(client);
        expect(skills.supported).toBe(true);
        expect((await skills.list()).skills.map((one) => one.uri)).toEqual([SKILL_URI]);
        const { skill } = await skills.get(SKILL_URI);
        expect((await skills.read(skill)).text).toBe(skillFile());
        // What a client has always come for answers on the same revision.
        expect((await client.listTools()).tools.map((one) => one.name)).toContain('list_mail');
      } finally {
        await client.close();
      }
    }
    // Each read of it is written down, once; the listing and the asking are not.
    const store = new StateStore();
    try {
      expect(store.mcpAuditByAction().find((row) => row.action === 'resource:skill')).toMatchObject({ calls: 2, failures: 0 });
    } finally {
      store.close();
    }
  });

  it('is 2025-11-25 for a client that asks for nothing, as before, and the skill is on it all the same', async () => {
    process.env.MCP_TOKEN = READ;
    const url = await start();
    const client = await connected(url);
    try {
      expect(client.getNegotiatedProtocolVersion()).toBe('2025-11-25');
      const skills = new SkillsClient(client);
      expect((await skills.list()).skills.map((one) => one.uri)).toEqual([SKILL_URI]);
      const { skill } = await skills.get(SKILL_URI);
      expect((await skills.read(skill)).text).toBe(skillFile());
    } finally {
      await client.close();
    }
  });

  it('answers a client listening for changes with what it would be told of, on a line the client holds', async () => {
    process.env.MCP_TOKEN = READ;
    const url = await start();
    const revision = '2026-07-28';
    const listening = new AbortController();
    const answer = await fetch(url, {
      method: 'POST', signal: listening.signal,
      headers: {
        'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${READ}`,
        'mcp-protocol-version': revision, 'mcp-method': 'subscriptions/listen',
      },
      // A client on this revision says which changes it wants told of, in the envelope it says its revision in.
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'subscriptions/listen',
        params: {
          notifications: { toolsListChanged: true, resourcesListChanged: true, resourceSubscriptions: ['mailsift://search-syntax'] },
          _meta: { [PROTOCOL_VERSION_META_KEY]: revision, [CLIENT_CAPABILITIES_META_KEY]: {} },
        },
      }),
    });
    expect(answer.status).toBe(200);
    expect(answer.headers.get('content-type')).toContain('text/event-stream');
    const reader = answer.body!.getReader();
    const decoder = new TextDecoder();
    let heard = '';
    // The first event says which of those this server undertakes to tell of.
    while (!heard.includes('\n\n')) heard += decoder.decode((await reader.read()).value, { stream: true });
    listening.abort();
    const acknowledged = JSON.parse(heard.split('\n').find((line) => line.startsWith('data:'))!.slice('data:'.length)) as {
      method: string; params: { notifications: Record<string, unknown> };
    };
    expect(acknowledged.method).toBe('notifications/subscriptions/acknowledged');
    // It takes no subscription for one resource: it has no way to say that a letter arrived.
    expect(acknowledged.params.notifications).toEqual({ toolsListChanged: true, resourcesListChanged: true });
    // Nothing waits on the line once the client has let go of it: the server closes without being asked twice.
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  });

  it('has nothing to say to a GET, and says so with the one method it takes', async () => {
    process.env.MCP_TOKEN = READ;
    const url = await start();
    // Each call is a server of its own: there is no session whose changes a standing line could carry.
    const asked = await fetch(url, { headers: { authorization: `Bearer ${READ}` } });
    expect(asked.status).toBe(405);
    expect(asked.headers.get('allow')).toBe('POST');
    // The credential is asked for first, whatever the method.
    expect((await fetch(url)).status).toBe(401);
  });
});

describe('the skill over the endpoint', () => {
  it('is served to each credential alike, as the file itself, and to no one without one', async () => {
    process.env.MCP_TOKEN = READ;
    process.env.MCP_WRITE_TOKEN = WRITE;
    process.env.MCP_ADMIN_TOKEN = ADMIN;
    const url = await start({ adminAuth: true });
    for (const token of [READ, WRITE, ADMIN]) {
      const read = await rpc(url, token, 'resources/read', { uri: SKILL_URI });
      expect(read.status, 'read').toBe(200);
      expect(read.body['error']).toBeUndefined();
      expect((read.body['result'] as { contents: unknown }).contents).toMatchObject([{ uri: SKILL_URI, mimeType: 'text/markdown', text: skillFile() }]);
      const listed = await rpc(url, token, 'skills/list');
      expect((listed.body['result'] as { skills: Array<{ uri: string }> }).skills.map((one) => one.uri)).toEqual([SKILL_URI]);
    }
    for (const token of ['', 'x'.repeat(64)]) {
      expect((await rpc(url, token, 'resources/read', { uri: SKILL_URI })).status).toBe(401);
      expect((await rpc(url, token, 'skills/list')).status).toBe(401);
    }
  });

  it('is said at every start: served, or not there', async () => {
    process.env.MCP_TOKEN = READ;
    // Through the logger now, which writes to stderr itself.
    const said = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await start();
      expect(said.mock.calls.flat().some((line) => String(line).includes(` · skill: served at ${SKILL_URI}`))).toBe(true);
    } finally {
      said.mockRestore();
    }
  });

  it('does not keep the endpoint from starting, or from answering mail, when it could not be read', async () => {
    process.env.MCP_TOKEN = READ;
    vi.mocked(skillCatalogOrNone).mockResolvedValueOnce(undefined);
    const url = await start();
    const { body } = await rpc(url, READ, 'initialize', {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'mcp-test', version: '0.0.0' },
    });
    expect((body['result'] as { capabilities: Record<string, unknown> }).capabilities['extensions']).toBeUndefined();
    expect((await listTools(url, READ)).names).toContain('list_mail');
    expect((await rpc(url, READ, 'resources/read', { uri: SKILL_URI })).body['error']).toMatchObject({ code: -32602 });
  });
});

describe('the page on the same port', () => {
  it('has a budget of its own, apart from an agent’s, and its shell and its mark are outside it', async () => {
    process.env.MCP_TOKEN = READ;
    process.env.MCP_RATE_LIMIT_PER_MINUTE = '2';
    // An address of its own, so no other test's budget is touched.
    process.env.TRUSTED_PROXY = 'true';
    const mcp = await start();
    const base = mcp.replace(/\/mcp$/, '');
    const from = { 'x-real-ip': '198.51.100.7' };
    const tools = () => fetch(mcp, {
      method: 'POST', headers: { ...from, 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${READ}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect((await tools()).status).toBe(200);
    expect((await tools()).status).toBe(200);
    expect((await tools()).status).toBe(429);
    // A caller with a token is an agent wherever it calls: under /v1 it is held to the same spent budget.
    const byToken = await fetch(`${base}/v1/whoami`, { headers: { ...from, authorization: `Bearer ${READ}` } });
    expect(byToken.status).toBe(429);
    // The page on the same address is not locked out by its agent: twenty a minute here (ten times an agent's two).
    const page = () => fetch(`${base}/v1/session`, { headers: from });
    for (let n = 0; n < 20; n += 1) expect((await page()).status, `request ${n + 1}`).toBe(200);
    const spent = await page();
    expect(spent.status).toBe(429);
    expect(spent.headers.get('retry-after')).toBe('60');
    expect(spent.headers.get('cache-control')).toBe('no-store');
    // Said in the shape every failure of this server has, which the page words itself.
    expect(await spent.json()).toMatchObject({ ok: false, error: { code: 'ACTION_REFUSED' } });
    // The shell, its mark and its worker come from memory and are not refused by the spent budget,
    // so the page still opens and says so in its own words.
    const shell = await fetch(`${base}/`, { headers: from });
    expect(shell.status).toBe(200);
    expect(shell.headers.get('content-type')).toContain('text/html');
    const mark = await fetch(`${base}/icon-192.png?v=3`, { headers: from });
    expect(mark.status).toBe(200);
    expect(mark.headers.get('content-type')).toBe('image/png');
    expect((await fetch(`${base}/sw.js`, { headers: from })).status).toBe(200);
  });

  it('answers the health check to anyone, with what is running and nothing about the mail', async () => {
    const mcp = await start();
    const health = await fetch(mcp.replace(/\/mcp$/, '/healthz'));
    expect(health.status).toBe(200);
    expect(health.headers.get('cache-control')).toBe('no-store');
    expect(Object.keys(await health.json() as Record<string, unknown>).sort()).toEqual(['boot', 'mode', 'status', 'version']);
  });
});
