import { afterEach, describe, expect, it, vi } from 'vitest';
import './setup.js';

import { Client, InMemoryTransport, ProtocolError } from '@modelcontextprotocol/client';
import { createServer } from '../src/mcp.js';
import { StateStore } from '../src/services/state.js';
import * as imap from '../src/imap/client.js';
import { liveHandle } from '../src/imap/mailbox.js';

/**
 * The resource and scan paths read the mailbox through these, not through the
 * page's backend; here they fail as the mailbox's own code fails, so what a
 * caller is told about a file can be checked without a mail server.
 */
vi.mock('../src/imap/client.js', async (original) => {
  const real = await original<typeof import('../src/imap/client.js')>();
  return {
    ...real, fetchAttachmentByMessageId: vi.fn(), scanAttachmentByMessageId: vi.fn(),
    fetchAttachmentManifestByMessageId: vi.fn(), inspectMailSafety: vi.fn(),
    // Read as the reader reads it, for whether a file may go to an agent not granted codes: a plain message.
    fetchReadableByMessageId: vi.fn(async (_account: unknown, messageId: string) => (messageId === '<never@x>' ? {
      folder: 'INBOX', flags: { seen: false, flagged: false, answered: false }, uid: 30, uidValidity: '9',
      readable: {
        html: null, htmlOmitted: false, text: 'Here it is again.', truncated: false,
        quoted: '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZWQyNTUxOQAAACDx\n-----END OPENSSH PRIVATE KEY-----',
        from: { name: 'Ops', address: 'ops@vendor.com' }, to: [], cc: [], replyTo: [], subject: 'Re: the server',
        date: null, messageId, inReplyTo: null, references: [], auth: { result: 'none' }, unsubscribe: null, inlineImages: 0,
      },
    } : {
      folder: 'INBOX', flags: { seen: false, flagged: false, answered: false }, uid: 17, uidValidity: '9',
      readable: {
        html: null, htmlOmitted: false, text: 'The report is attached.', quoted: '', truncated: false,
        from: { name: 'Vendor', address: 'billing@vendor.com' }, to: [], cc: [], replyTo: [], subject: 'Q3 report',
        date: null, messageId, inReplyTo: null, references: [], auth: { result: 'none' }, unsubscribe: null, inlineImages: 0,
      },
    })),
  };
});

const open: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close().catch(() => undefined);
  vi.mocked(imap.fetchAttachmentByMessageId).mockReset();
  vi.mocked(imap.scanAttachmentByMessageId).mockReset();
  vi.mocked(imap.fetchAttachmentManifestByMessageId).mockReset();
  vi.mocked(imap.inspectMailSafety).mockReset();
});

async function connect(place: { uid?: number; uidValidity?: string } = {}): Promise<Client> {
  const state = new StateStore(':memory:');
  state.markSeen('k1', 'me@qq.com', 'Invoice');
  state.recordOutcome('k1', 'warning', true, { messageId: '<inv@x>', sender: 'billing@vendor.com', folder: 'INBOX', ...place });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createServer({ state, client: 'test' });
  const client = new Client({ name: 'mcp-test', version: '0.0.0' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  open.push(async () => { await client.close(); await server.close(); });
  return client;
}

/** The typed body a resource read failed with. */
async function resourceFailure(client: Client, uri: string): Promise<{ rpc: number; code: string; hint?: string }> {
  try {
    await client.readResource({ uri });
  } catch (error) {
    expect(error).toBeInstanceOf(ProtocolError);
    const data = (error as ProtocolError).data as { code: string; hint?: string };
    return { rpc: (error as ProtocolError).code, code: data.code, ...(data.hint ? { hint: data.hint } : {}) };
  }
  throw new Error(`${uri} was read`);
}

describe('a file of a message that cannot be had', () => {
  it('is said to be over the limit, or not there, rather than that the mailbox is down', async () => {
    process.env.MAIL_ACCOUNT_1 = 'qq|me@qq.com|pw';
    const client = await connect();
    const uri = (part: string) => `mailsift://imap/me%40qq.com/%3Cinv%40x%3E/attachment/${part}`;

    vi.mocked(imap.fetchAttachmentByMessageId).mockRejectedValueOnce(new imap.AttachmentTooLargeError(4));
    const large = await resourceFailure(client, uri('2'));
    expect(large).toMatchObject({ code: 'ATTACHMENT_UNSUPPORTED', rpc: -32602 });
    expect(large.hint).not.toMatch(/health/);

    vi.mocked(imap.fetchAttachmentByMessageId).mockRejectedValueOnce(new imap.AttachmentNotFoundError('9'));
    const missing = await resourceFailure(client, uri('9'));
    expect(missing).toMatchObject({ code: 'NOT_FOUND', hint: expect.stringMatching(/list_attachments/) });

    vi.mocked(imap.scanAttachmentByMessageId).mockRejectedValueOnce(new imap.AttachmentNotFoundError('9'));
    const scanned = await client.callTool({ name: 'scan_attachment', arguments: { account: 'me@qq.com', messageId: '<inv@x>', partId: '9' } });
    expect(scanned).toMatchObject({ isError: true });
    expect(JSON.parse((scanned.content as Array<{ text: string }>)[0]!.text)).toMatchObject({ code: 'NOT_FOUND' });

    // A mailbox that really could not be read is still said to be that.
    vi.mocked(imap.fetchAttachmentByMessageId).mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    expect(await resourceFailure(client, uri('2'))).toMatchObject({ code: 'MAILBOX_UNAVAILABLE' });
  });
});

describe('the files of a message that carries a credential', () => {
  it('are kept from an agent not granted codes when the message, never stored, quotes one', async () => {
    process.env.MAIL_ACCOUNT_1 = 'qq|me@qq.com|pw';
    const client = await connect();
    vi.mocked(imap.fetchAttachmentByMessageId).mockResolvedValue({
      metadata: { partId: '2', filename: 'id_ed25519', contentType: 'application/octet-stream', inline: false }, content: Buffer.from('key'),
    });
    const refused = await resourceFailure(client, 'mailsift://imap/me%40qq.com/%3Cnever%40x%3E/attachment/2');
    expect(refused).toMatchObject({ code: 'NOT_GRANTED' });
    expect(vi.mocked(imap.fetchAttachmentByMessageId)).not.toHaveBeenCalled();
    // A plain message, never stored either, gives a plain file; and refuses one that is a key by its name.
    vi.mocked(imap.fetchAttachmentByMessageId).mockResolvedValue({
      metadata: { partId: '2', filename: 'notes.txt', contentType: 'text/plain', inline: false }, content: Buffer.from('agenda'),
    });
    const plain = await client.readResource({ uri: 'mailsift://imap/me%40qq.com/%3Cplain%40x%3E/attachment/2' });
    expect(plain.contents[0]).toMatchObject({ mimeType: 'text/plain' });
    vi.mocked(imap.fetchAttachmentByMessageId).mockResolvedValue({
      metadata: { partId: '2', filename: 'id_ed25519', contentType: 'application/octet-stream', inline: false }, content: Buffer.from('opaque'),
    });
    expect(await resourceFailure(client, 'mailsift://imap/me%40qq.com/%3Cplain%40x%3E/attachment/2')).toMatchObject({ code: 'NOT_GRANTED' });
  });
});

describe('where the files of a message are looked for', () => {
  const answer = async (client: Client, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const result = await client.callTool({ name, arguments: args });
    return JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>;
  };
  const listed = {
    folder: 'Archive',
    manifest: { items: [{ partId: '2', filename: 'a.pdf', contentType: 'application/pdf', sizeBytes: 10, inline: false }], truncated: false },
  };

  it('is exactly where a folder listed it, for a message named by its handle, and nowhere else', async () => {
    process.env.MAIL_ACCOUNT_1 = 'qq|me@qq.com|pw';
    const client = await connect();
    const handle = liveHandle({ account: 'me@qq.com', folder: 'Archive', uidValidity: '5', uid: 9, messageId: '<old@x>' });
    vi.mocked(imap.fetchAttachmentManifestByMessageId).mockResolvedValue(listed);
    const files = await answer(client, 'list_attachments', { account: 'me@qq.com', messageId: handle });
    expect(files).toMatchObject({ found: true, folder: 'Archive', truncated: false, attachments: [{ partId: '2', filename: 'a.pdf' }] });
    // Each file with the address it is read at, which names the message as the caller named it.
    expect((files['attachments'] as Array<{ resourceUri: string }>)[0]!.resourceUri)
      .toBe(`mailsift://imap/me%40qq.com/${encodeURIComponent(handle)}/attachment/2`);
    expect(vi.mocked(imap.fetchAttachmentManifestByMessageId).mock.calls[0]!.slice(1))
      .toEqual(['<old@x>', { folder: 'Archive', uid: 9, uidValidity: '5', exact: true }]);
    // The safety check and the scan of one file look in the same place.
    vi.mocked(imap.inspectMailSafety).mockResolvedValue(undefined);
    expect(await answer(client, 'inspect_mail_safety', { account: 'me@qq.com', messageId: handle })).toMatchObject({ found: false });
    expect(vi.mocked(imap.inspectMailSafety).mock.calls[0]!.slice(1)).toEqual(['<old@x>', { folder: 'Archive', uid: 9, uidValidity: '5', exact: true }]);
    vi.mocked(imap.scanAttachmentByMessageId).mockResolvedValue(undefined);
    expect(await answer(client, 'scan_attachment', { account: 'me@qq.com', messageId: handle, partId: '2' })).toMatchObject({ found: false, partId: '2' });
    expect(vi.mocked(imap.scanAttachmentByMessageId).mock.calls[0]!.slice(1)).toEqual(['<old@x>', '2', { folder: 'Archive', uid: 9, uidValidity: '5', exact: true }]);
  });

  it('is where the record remembers its message, from its own sender, for a stored message named by its key or its Message-ID', async () => {
    process.env.MAIL_ACCOUNT_1 = 'qq|me@qq.com|pw';
    const client = await connect({ uid: 17, uidValidity: '9' });
    vi.mocked(imap.fetchAttachmentManifestByMessageId).mockResolvedValue(listed);
    for (const messageId of ['k1', '<inv@x>']) {
      expect(await answer(client, 'list_attachments', { account: 'me@qq.com', messageId }), messageId).toMatchObject({ found: true });
    }
    for (const call of vi.mocked(imap.fetchAttachmentManifestByMessageId).mock.calls) {
      expect(call.slice(1)).toEqual(['<inv@x>', { folder: 'INBOX', uid: 17, uidValidity: '9', sender: 'billing@vendor.com' }]);
    }
    // An id nothing is stored about is looked for as it is, in the folders that are watched: by its header alone for
    // a caller who may not see codes (this one), since a server's text search could tell whether a code is there.
    vi.mocked(imap.fetchAttachmentManifestByMessageId).mockResolvedValue(undefined);
    expect(await answer(client, 'list_attachments', { account: 'me@qq.com', messageId: '<unknown@x>' })).toMatchObject({ found: false });
    expect(vi.mocked(imap.fetchAttachmentManifestByMessageId).mock.calls.at(-1)!.slice(1)).toEqual(['<unknown@x>', { headerOnly: true }]);
    // And it must be a Message-ID as written: words, or digits, are no message's name.
    const calls = vi.mocked(imap.fetchAttachmentManifestByMessageId).mock.calls.length;
    for (const messageId of ['code is 48', '482913', '<code is 48@x>']) {
      expect(await answer(client, 'list_attachments', { account: 'me@qq.com', messageId }), messageId).toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    expect(vi.mocked(imap.fetchAttachmentManifestByMessageId).mock.calls).toHaveLength(calls);
  });

  it('is nowhere for a mailbox that is not configured, or a handle of another mailbox, and the mailbox is not asked', async () => {
    process.env.MAIL_ACCOUNT_1 = 'qq|me@qq.com|pw';
    const client = await connect();
    expect(await answer(client, 'list_attachments', { account: 'other@x.com', messageId: '<inv@x>' })).toMatchObject({ code: 'ACCOUNT_UNKNOWN' });
    const elsewhere = liveHandle({ account: 'other@x.com', folder: 'INBOX', uidValidity: '1', uid: 1, messageId: '<a@x>' });
    expect(await answer(client, 'list_attachments', { account: 'me@qq.com', messageId: elsewhere })).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await answer(client, 'list_attachments', { account: 'me@qq.com', messageId: 'live:nonsense' })).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(imap.fetchAttachmentManifestByMessageId).not.toHaveBeenCalled();
  });
});
