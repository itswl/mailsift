import { afterEach, describe, expect, it, vi } from 'vitest';
import './setup.js';
import { makeMessage, makeResult } from './helpers.js';
import { buildCard, FeishuSink, sign } from '../src/services/feishu.js';
import { buildWebhookPayload, CompositeSink, WebhookSink, type PushOutcome, type Sink } from '../src/services/sink.js';
import { buildLink } from '../src/links.js';

function cardBody(card: Record<string, unknown>): string {
  const elements = (card['card'] as { elements: Array<Record<string, unknown>> }).elements;
  return String(elements[0]!['content']);
}
function cardElements(card: Record<string, unknown>): Array<Record<string, unknown>> {
  return (card['card'] as { elements: Array<Record<string, unknown>> }).elements;
}
function cardTitle(card: Record<string, unknown>): string {
  const header = (card['card'] as { header: { title: { content: string } } }).header;
  return header.title.content;
}

afterEach(() => vi.unstubAllGlobals());

describe('self-contained cards', () => {
  it('puts the summary first', () => {
    // The user cannot see the raw message, so the summary must lead.
    const body = cardBody(buildCard(makeMessage(), makeResult()));
    expect(body.split('---')[0]).toContain('Namecheap 通知域名');
    expect(body).toContain('¥88');
  });

  it('shows the deadline separately', () => {
    const body = cardBody(buildCard(makeMessage(), makeResult()));
    expect(body).toContain('Deadline');
    expect(body).toContain('2026-09-20');
  });

  it('omits the deadline row when there is no deadline', () => {
    expect(cardBody(buildCard(makeMessage(), makeResult({ deadline: '' })))).not.toContain('截止');
  });

  it('falls back to the reason when there is no summary', () => {
    expect(cardBody(buildCard(makeMessage(), makeResult({ summary: '' })))).toContain('域名到期');
  });

  it('marks recovered spam in the title', () => {
    expect(cardTitle(buildCard(makeMessage({ inSpam: true, folder: 'Junk' }), makeResult()))).toContain('Recovered from spam');
  });

  it('leads a code title with the code, and ends it with the spam mark', () => {
    const title = cardTitle(buildCard(
      makeMessage({ inSpam: true, folder: 'Junk' }),
      makeResult({ importance: 'warning', sensitiveVerification: true, verificationCode: '208282', deadline: '' }),
    ));
    expect(title).toBe('🟠 208282 验证码邮件 [Recovered from spam]');
  });

  it('colors by importance', () => {
    const color = (imp: 'critical' | 'info'): unknown =>
      (buildCard(makeMessage(), makeResult({ importance: imp }))['card'] as { header: { template: string } }).header.template;
    expect(color('critical')).toBe('red');
    expect(color('info')).toBe('blue');
  });

  it('escapes angle brackets so card Markdown does not swallow addresses', () => {
    expect(cardBody(buildCard(makeMessage({ fromAddr: 'a@b.com' }), makeResult()))).toContain('\\<a@b.com\\>');
  });

  it('escapes backslashes too, so a crafted sender cannot neutralize the escape', () => {
    // `\` + `<` would otherwise render as the escape sequence `\<` and leave a live `<`
    // behind; backslashes must be doubled before the angle brackets are escaped.
    const body = cardBody(
      buildCard(makeMessage({ fromName: 'evil\\<img src=x onerror=alert(1)>', fromAddr: 'x\\<a@b.com' }), makeResult()),
    );
    let slashes = 0;
    let live = false;
    for (const ch of body) {
      if (ch === '\\') { slashes++; continue; }
      if ((ch === '<' || ch === '>') && slashes % 2 === 0) live = true;
      slashes = 0;
    }
    expect(live).toBe(false);
  });

  it('formats timestamps for readability', () => {
    const body = cardBody(buildCard(makeMessage({ date: '2026-09-16T06:32:00.000Z' }), makeResult()));
    expect(body).not.toContain('T06:32:00');
  });

  it('renders the full digest body instead of the summary', () => {
    const long = Array.from({ length: 100 }, (_, i) => `- 第 ${i} 封`).join('\n');
    const card = buildCard(makeMessage({ subject: '每日邮件简报', body: long, extra: { digest: true } }), makeResult({ importance: 'info' }));
    expect(cardBody(card)).toContain('第 50 封');
  });

  it('puts the verification code in the title and repeats it in the body', () => {
    // The title is the largest line on a phone; the body copy stays selectable
    // inside the card, where a long title can be clipped.
    const card = buildCard(
      makeMessage({ subject: '验证码', body: '您的验证码是 227857' }),
      makeResult({ importance: 'warning', sensitiveVerification: true, verificationCode: '227857', deadline: '' }),
    );
    expect(cardTitle(card)).toBe('🟠 227857 验证码邮件');
    const body = cardBody(card);
    expect(body.startsWith('🔐 **验证码** 227857')).toBe(true);
    expect(body).not.toContain('`227857`');
    expect(body).not.toContain('收到验证码邮件。');
    expect(body).toContain('---');
  });

  it('asks the reader to open the message when no code was extracted', () => {
    const card = buildCard(
      makeMessage({ subject: '验证码', body: '请查收' }),
      makeResult({ importance: 'warning', sensitiveVerification: true }),
    );
    expect(cardTitle(card)).toBe('🟠 验证码邮件');
    const body = cardBody(card);
    expect(body.startsWith('未能自动提取验证码，请打开原邮件查看。')).toBe(true);
    expect(body).not.toContain('收到验证码邮件。');
  });

  it('names a credential mail and keeps the key out of the card', () => {
    const card = buildCard(
      makeMessage({ subject: 'Your new API key', body: 'Keep it safe: sk-abcdefghijklmnopqrstuvwx' }),
      makeResult({ importance: 'warning', sensitiveVerification: true, sensitiveKind: 'secret' }),
    );
    expect(cardTitle(card)).toBe('🟠 敏感邮件');
    const body = cardBody(card);
    expect(body).toContain('凭据或密钥');
    expect(body).not.toContain('sk-');
    expect(body).not.toContain('验证码');
  });
});

describe('navigation buttons', () => {
  it('locates Gmail messages precisely by Message-ID', () => {
    const card = buildCard(makeMessage({ provider: 'gmail', account: 'me@gmail.com', messageId: '<CAB=abc@mail.gmail.com>' }), makeResult());
    const action = cardElements(card).at(-1)!;
    const button = (action['actions'] as Array<Record<string, unknown>>)[0]!;
    expect(String(button['url'])).toContain('rfc822msgid');
    expect(button['type']).toBe('primary');
  });

  it('uses the QQ mailbox entry point without claiming to open the message', () => {
    const card = buildCard(makeMessage({ provider: 'qq' }), makeResult());
    const button = (cardElements(card).at(-1)!['actions'] as Array<Record<string, unknown>>)[0]!;
    expect((button['text'] as { content: string }).content).toBe('Open QQ Mail');
    expect(button['type']).toBe('default');
  });

  it('does not offer precise navigation for generated Message-IDs', () => {
    const link = buildLink('gmail', 'me@gmail.com', '<generated-abc@mailsift>');
    expect(link?.exact).toBe(false);
  });

  it('omits buttons for unknown providers', () => {
    const card = buildCard(makeMessage({ provider: 'imap' }), makeResult());
    expect(cardElements(card).every((e) => e['tag'] !== 'action')).toBe(true);
  });
});

describe('signatures and webhook payloads', () => {
  it('generates deterministic signatures', () => {
    expect(sign('secret', 1_700_000_000)).toBe(sign('secret', 1_700_000_000));
    expect(sign('secret', 1_700_000_000)).not.toBe(sign('secret', 1_700_000_001));
  });

  it('includes paths required by the adapter spec', () => {
    // mailsift.yaml detect/identity rules depend on these paths; renaming them silently breaks deduplication.
    const payload = buildWebhookPayload(makeMessage({ inSpam: true }), makeResult());
    expect(payload['mail']).toMatchObject({ message_id: '<m1@example.com>', account: 'me@qq.com', in_spam: true });
    expect(payload['triage']).toMatchObject({ importance: 'critical', category: '账单续费' });
    expect(payload['signal']).toMatchObject({
      schema: 'signal.v1', source: 'mailsift', type: 'email.received',
      source_event_id: '<m1@example.com>', priority: 'critical',
      evidence_ref: { kind: 'mcp', uri: 'mailsift://imap/me%40qq.com/%3Cm1%40example.com%3E' },
    });
    expect((payload['signal'] as Record<string, unknown>)['payload']).not.toHaveProperty('body');
  });

  it('carries a digest whole, instead of cutting it to a mail preview', () => {
    // snippet() bounds a mail preview at 400 characters. A digest run through
    // it arrived as a fragment without the line stating how much was left out,
    // which is exactly the silent truncation the Feishu path was fixed for.
    const body = `${'line of digest text\n'.repeat(120)}_12 more messages not shown_`;
    const payload = buildWebhookPayload(
      makeMessage({ subject: 'Daily digest', body, extra: { digest: true } }),
      makeResult({ importance: 'info' }),
    );
    const carried = String((payload['mail'] as Record<string, unknown>)['snippet']);
    expect(carried.length).toBeGreaterThan(2000);
    expect(carried).toContain('more messages not shown');
  });

  it('still bounds an ordinary message to a preview', () => {
    const payload = buildWebhookPayload(makeMessage({ body: 'x'.repeat(5000) }), makeResult());
    expect(String((payload['mail'] as Record<string, unknown>)['snippet']).length).toBeLessThanOrEqual(600);
  });

  it('keeps the legacy mail / triage shape while adding the source-neutral signal', () => {
    expect(Object.keys(buildWebhookPayload(makeMessage(), makeResult())).sort()).toEqual(['mail', 'signal', 'triage']);
  });
});

describe('delivery semantics', () => {
  const stub = (outcome: PushOutcome): Sink => ({ configured: true, push: async () => outcome });

  it('declines rather than fails a Feishu-filtered message', async () => {
    // A decline is this output's own policy, so no retry can ever change it.
    process.env.FEISHU_MIN_IMPORTANCE = 'critical';
    const sink = new FeishuSink('https://example.invalid/hook');
    expect(await sink.push(makeMessage(), makeResult({ importance: 'warning' }))).toBe('declined');
  });

  it('declines a webhook message under its own threshold, and takes one at it', async () => {
    process.env.WEBHOOK_MIN_IMPORTANCE = 'critical';
    const sink = new WebhookSink('https://example.invalid/hook');
    expect(await sink.push(makeMessage(), makeResult({ importance: 'warning' }))).toBe('declined');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })));
    expect(await sink.push(makeMessage(), makeResult({ importance: 'critical' }))).toBe('delivered');
  });

  it('follows the global threshold when the webhook has none of its own, and exempts the digest', async () => {
    process.env.PUSH_MIN_IMPORTANCE = 'warning';
    const sink = new WebhookSink('https://example.invalid/hook');
    expect(await sink.push(makeMessage(), makeResult({ importance: 'info' }))).toBe('declined');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })));
    expect(await sink.push(makeMessage(), makeResult({ importance: 'warning' }))).toBe('delivered');
    // A digest carries what was not pushed, so it is never declined.
    expect(await sink.push(makeMessage({ extra: { digest: true } }), makeResult({ importance: 'info' }))).toBe('delivered');
  });

  it('compares the spam bonus against its own threshold, as the watcher does', async () => {
    // The watcher pushed spam because of the bonus while this output judged the
    // raw rank, so it refused every such message and the outbox never drained.
    process.env.FEISHU_MIN_IMPORTANCE = 'warning';
    const sink = new FeishuSink('https://example.invalid/hook');
    const spam = makeMessage({ inSpam: true });
    const info = makeResult({ importance: 'info' });
    expect(await sink.push(spam, info)).toBe('declined');

    process.env.SPAM_RANK_BONUS = '1';
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"code":0}', { status: 200 })));
    expect(await sink.push(spam, info)).toBe('delivered');
    // The bonus is for spam only; an ordinary info message is still declined.
    expect(await sink.push(makeMessage(), info)).toBe('declined');
  });

  it('does not let a declined output mask a failed output', async () => {
    expect(await new CompositeSink([stub('declined'), stub('failed')]).push(makeMessage(), makeResult()))
      .toBe('failed');
  });

  it('settles a message only when every output declines it', async () => {
    expect(await new CompositeSink([stub('declined'), stub('declined')]).push(makeMessage(), makeResult()))
      .toBe('declined');
  });

  it('still reports delivery when one output succeeds', async () => {
    expect(await new CompositeSink([stub('failed'), stub('delivered')]).push(makeMessage(), makeResult()))
      .toBe('delivered');
  });
});

describe('sign-in links in every output', () => {
  const token = 'https://medium.com/m/callback/email?token=0123456789abcdefABCDEF_-xyz&operation=login';
  const secret = '0123456789abcdefABCDEF';
  const message = makeMessage({ subject: 'Sign in to Medium', body: `Click to sign in: ${token}` });
  const result = makeResult({
    importance: 'warning', sensitiveVerification: true, sensitiveKind: 'link', summary: '收到登录链接邮件。', decidedBy: 'local',
  });

  it('names the link mail as one and leaves the token behind', async () => {
    const { buildMailSignalEvent } = await import('../src/services/signal.js');
    const { toDigestItem } = await import('../src/services/digest.js');
    const card = JSON.stringify(buildCard(message, result));
    expect(card).toContain('登录链接邮件');
    expect(card).toContain('登录链接已在本地隐藏');
    expect(card).not.toContain('验证码');
    const payload = JSON.stringify(buildWebhookPayload(message, result));
    expect(payload).toContain('登录链接邮件');
    const signal = JSON.stringify(buildMailSignalEvent(message, result));
    const item = JSON.stringify(toDigestItem(message, result));
    for (const output of [card, payload, signal, item]) {
      expect(output).not.toContain(secret);
      expect(output).not.toContain('Sign in to Medium');
    }
  });

  it('hides the link even when the result does not say so', () => {
    // A result from an older outbox entry, or a refactor that loses the flag:
    // the message itself is read again.
    const card = JSON.stringify(buildCard(message, makeResult({ importance: 'warning' })));
    expect(card).not.toContain(secret);
  });

  it('warns rather than invites when the link came from the spam folder', () => {
    const card = JSON.stringify(buildCard({ ...message, inSpam: true, folder: 'Junk' }, result));
    expect(card).toContain('如果不是你刚刚请求的，请勿打开');
    expect(card).not.toContain('请打开原邮件使用');
  });
});

describe('a sign-in link nobody plainly asked for', () => {
  const secret = 'Zx9Yw8Vu7Ts6Rq5Po4Nm';
  const message = makeMessage({
    listUnsubscribe: true, fromAddr: 'news@shop.example', subject: 'Log in to claim your welcome discount',
    body: `https://shop.example/login?token=${secret}`,
  });
  const result = makeResult({
    importance: 'warning', sensitiveVerification: true, sensitiveKind: 'link', sensitiveUnasked: true,
    summary: '收到登录链接邮件（如果不是你刚刚请求的，请勿打开）。', decidedBy: 'rule', actionRequired: false,
  });

  it('warns in every output instead of inviting the reader to use it', async () => {
    const { buildMailSignalEvent } = await import('../src/services/signal.js');
    const { toDigestItem } = await import('../src/services/digest.js');
    const payload = buildWebhookPayload(message, result) as { triage: { summary: string; reason: string; action_required: boolean } };
    expect(payload.triage.summary).toContain('请勿打开');
    expect(payload.triage.reason).toContain('请勿打开');
    expect(payload.triage.action_required).toBe(false);
    expect(buildMailSignalEvent(message, result).summary).toContain('请勿打开');
    const item = toDigestItem(message, result);
    expect(item.summary).toContain('请勿打开');
    expect(item.actionRequired).toBe(false);
    const card = JSON.stringify(buildCard(message, result));
    expect(card).toContain('群发邮件里的登录/重置链接邮件');
    expect(card).not.toContain('请打开原邮件使用');
    for (const output of [JSON.stringify(payload), card, JSON.stringify(item)]) expect(output).not.toContain(secret);
  });
});
