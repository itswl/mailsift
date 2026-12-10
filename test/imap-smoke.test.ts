import { afterAll, describe, expect, it } from 'vitest';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Account } from '../src/config.js';
import {
  applyWebMailAction, fetchReadableByMessageId, listFolders,
} from '../src/imap/client.js';
import { closeSessions, connect } from '../src/imap/connection.js';
import { FolderListener } from '../src/imap/idle.js';

/**
 * Live IMAP smoke against a real server (GreenMail in CI — see the
 * `imap-smoke` job in .github/workflows/ci.yml). Everything after the fake
 * servers in imap.test.ts goes through the project's own connection and
 * client code here; nothing speaks IMAP by hand.
 *
 * Runs only with MAILSIFT_IMAP_SMOKE=1; skipped (not failed) otherwise, so
 * the ordinary suite never needs a server. Connection settings come from
 * the environment:
 *   MAILSIFT_TEST_IMAP_HOST   (default 127.0.0.1)
 *   MAILSIFT_TEST_IMAP_PORT   (default 3143, GreenMail's IMAP port)
 *   MAILSIFT_TEST_IMAP_USER   (default mailsift-smoke@example.com)
 *   MAILSIFT_TEST_IMAP_PASS   (default smoke-password)
 *   MAILSIFT_TEST_IMAP_SSL=1  for a TLS endpoint (default plain)
 * The mailbox/user must already exist on the server (CI creates it through
 * GreenMail's REST API before running this file).
 *
 * GreenMail advertises STARTTLS with its fixed self-signed test certificate
 * (no SANs), which the project's connection code rightly refuses to trust
 * blindly. The CI job therefore runs this file with
 * NODE_TLS_REJECT_UNAUTHORIZED=0 — acceptable only because the server is a
 * throwaway loopback container with a published, unchangeable certificate;
 * never copy that into a real deployment. Verified locally against
 * greenmail/standalone:2.1.17.
 */

const enabled = process.env.MAILSIFT_IMAP_SMOKE === '1';

const account: Account = {
  name: 'smoke',
  provider: 'custom',
  username: process.env.MAILSIFT_TEST_IMAP_USER ?? 'mailsift-smoke@example.com',
  host: process.env.MAILSIFT_TEST_IMAP_HOST ?? '127.0.0.1',
  port: Number(process.env.MAILSIFT_TEST_IMAP_PORT ?? '3143'),
  auth: 'password',
  password: process.env.MAILSIFT_TEST_IMAP_PASS ?? 'smoke-password',
  folders: ['INBOX'],
  useSsl: process.env.MAILSIFT_TEST_IMAP_SSL === '1',
};

const rawMessage = (messageId: string, subject: string, body: string): Buffer => Buffer.from([
  'From: Smoke Sender <sender@example.com>',
  `To: ${account.username}`,
  `Subject: ${subject}`,
  `Message-ID: ${messageId}`,
  'Date: Thu, 12 Nov 2026 10:00:00 +0000',
  'MIME-Version: 1.0',
  'Content-Type: text/plain; charset=utf-8',
  '',
  body,
  '',
].join('\r\n'));

describe.skipIf(!enabled)('live IMAP smoke (GreenMail)', () => {
  afterAll(async () => {
    closeSessions();
  });

  it('lists folders, retrieves, moves and is woken by IDLE', { timeout: 180_000 }, async () => {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const messageId = `<mailsift-smoke-${stamp}@example.com>`;
    const idleMessageId = `<mailsift-smoke-idle-${stamp}@example.com>`;

    // -- Connect and list, through the project's connection code. ----------
    const client = await connect(account, { purpose: 'smoke test' });
    try {
      const folders = await listFolders(client);
      expect(folders.map((f) => f.path)).toContain('INBOX');

      // A destination the mailbox does not have yet; GreenMail starts with
      // INBOX only for a fresh user.
      const paths = folders.map((f) => f.path);
      if (!paths.includes('Archive')) await client.mailboxCreate('Archive');

      // Seed INBOX over the project's own connection (APPEND via imapflow).
      const appended = await client.append('INBOX', rawMessage(messageId, `Smoke ${stamp}`, 'hello from the smoke test'));
      expect(appended).toBeTruthy();
    } finally {
      await client.logout().catch(() => client.close());
    }

    // -- Retrieve by Message-ID through the live reader path. --------------
    const live = await fetchReadableByMessageId(account, messageId);
    expect(live).toMatchObject({ folder: 'INBOX' });
    expect(live?.readable.messageId).toBe(messageId);
    expect(live?.readable.subject).toBe(`Smoke ${stamp}`);
    expect(live?.readable.text).toContain('hello from the smoke test');

    // -- Move through the project's mail-action path, then re-read there. --
    const moved = await applyWebMailAction(account, messageId, 'move', { destination: 'Archive' });
    expect(moved).toMatchObject({ sourceFolder: 'INBOX', destinationFolder: 'Archive' });
    expect(await fetchReadableByMessageId(account, messageId)).toBeUndefined();
    const there = await fetchReadableByMessageId(account, messageId, 'Archive');
    expect(there).toMatchObject({ folder: 'Archive' });
    expect(there?.readable.subject).toBe(`Smoke ${stamp}`);

    // -- IDLE: listen with the periodic ask disabled, so only a real
    //    notification can wake us; then deliver a second message on a
    //    separate connection, exactly as a sending server would. ----------
    let wakeFolder: string | undefined;
    let notifyWake!: () => void;
    const woke = new Promise<void>((resolve) => { notifyWake = resolve; });
    const listener = new FolderListener(
      account,
      'INBOX',
      async (_acct, folder) => {
        wakeFolder = folder.path;
        notifyWake();
      },
      {
        connect: (acct, purpose) => connect(acct, { idle: true, ...(purpose ? { purpose } : {}) }),
        sleep: (ms) => sleep(ms, undefined, { ref: false }),
        debounceMs: 200,
        checkMs: 0,
      },
    );
    listener.start();
    try {
      // Give the listener time to connect, open INBOX and enter IDLE.
      await sleep(3_000);

      const sender = await connect(account, { purpose: 'smoke delivery' });
      try {
        const delivered = await sender.append('INBOX', rawMessage(idleMessageId, `Idle ${stamp}`, 'wake up'));
        expect(delivered).toBeTruthy();
      } finally {
        await sender.logout().catch(() => sender.close());
      }

      await Promise.race([
        woke,
        sleep(60_000).then(() => { throw new Error('IDLE did not wake the listener within 60s'); }),
      ]);
      expect(wakeFolder).toBe('INBOX');
    } finally {
      await listener.stop();
    }
  });
});
