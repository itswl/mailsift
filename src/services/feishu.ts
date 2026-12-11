/**
 * Direct Feishu bot output.
 *
 * Cards must stand alone because the user may not have a mail client on their phone.
 * Show the summary first, then metadata, then an optional link button.
 */
import { createHmac } from 'node:crypto';
import { envIsTrue, envRaw, envTextOpt } from '../env.js';
import { IMPORTANCE_RANK, type Importance } from '../config.js';
import { buildLink } from '../links.js';
import {
  extractVerificationCode,
  SENSITIVE_WORDS,
  sensitiveKindOf,
  snippet,
  subjectWithoutSecrets,
  type MailMessage, senderMismatch } from '../imap/message.js';
import { effectiveRank, headline, hidesContent, type TriageResult } from './triage.js';
import { deliverWithRetry, isRetryableStatus, type RetryState } from './delivery.js';
import { getLogger } from '../logger.js';

const log = getLogger('feishu');

/** A subject as a log line may carry it: secrets in it are put out of sight first, and it is kept short. */
const subjectForLog = (subject: string): string => subjectWithoutSecrets(subject).slice(0, 80);

/** Returned with HTTP 200 when a custom bot exceeds its request rate. */
const FEISHU_RATE_LIMIT_CODE = 11232;

const TEMPLATE: Record<Importance, string> = { critical: 'red', warning: 'orange', info: 'blue' };
const PREFIX: Record<Importance, string> = { critical: '🔴', warning: '🟠', info: '🔵' };
const MAX_CARD_CHARS = 3000;
/**
 * A digest is long-form, so it gets more room than a single mail card.
 *
 * Feishu accepts a 20 KB request body; even all-CJK text at three bytes a
 * character leaves this well inside that, and renderDigest already fits its
 * own smaller budget, so this is headroom rather than the operative limit.
 */
const MAX_DIGEST_CARD_CHARS = 6000;

/** Truncate visibly. A body that just stops reads as a complete one. */
function fit(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let cut = limit - 40;
  // Never split a surrogate pair; half of one renders as a replacement glyph.
  const last = text.charCodeAt(cut - 1);
  if (cut > 0 && last >= 0xd800 && last <= 0xdbff) cut -= 1;
  return `${text.slice(0, cut)}\n\n_…truncated to fit the card_`;
}

/**
 * Bare angle brackets are swallowed by card Markdown, but addresses contain them.
 *
 * The backslash escape is itself escapable, so any backslash in the text has to be
 * doubled first — otherwise a sender-controlled subject or address ending in `\`
 * turns the following `\<` back into a live `<`.
 */
function esc(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/</g, '\\<').replace(/>/g, '\\>');
}

/** Convert an ISO timestamp to a compact local-time display. */
function formatDate(raw: string): string {
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.valueOf())) return raw;
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
}

export function buildCard(message: MailMessage, result: TriageResult): Record<string, unknown> {
  const isDigest = Boolean(message.extra?.['digest']);
  const isSensitiveVerification = hidesContent(message, result);
  const kind = result.sensitiveKind ?? sensitiveKindOf(message.subject, message.body) ?? 'code';
  const verificationCode = isSensitiveVerification && kind === 'code'
    ? result.verificationCode ?? extractVerificationCode(message.subject, message.body)
    : undefined;
  const template = TEMPLATE[result.importance] ?? 'grey';

  if (isDigest && !isSensitiveVerification) {
    return {
      msg_type: 'interactive',
      card: {
        config: { wide_screen_mode: true },
        header: { title: { tag: 'plain_text', content: `📮 ${message.subject}` }, template },
        elements: [{ tag: 'markdown', content: fit(message.body, MAX_DIGEST_CARD_CHARS) }],
      },
    };
  }

  const spamSuffix = message.inSpam ? ' [Recovered from spam]' : '';
  const subject = isSensitiveVerification ? SENSITIVE_WORDS[kind].subject : message.subject;
  // A verification code leads the title: it is the whole message, and the
  // header is the largest, always-visible line on a phone notification — a
  // clipped title must lose the subject's end, never the code.
  const codePrefix = isSensitiveVerification && verificationCode ? `${verificationCode} ` : '';
  const title = `${PREFIX[result.importance] ?? ''} ${codePrefix}${subject}${spamSuffix}`.slice(0, 200);

  const lines: string[] = [];
  if (isSensitiveVerification) {
    // The header already carries the code; repeating it in the body keeps it
    // readable and selectable inside the card, where the title may be clipped.
    lines.push(
      kind === 'link'
        ? result.sensitiveUnasked || message.inSpam
          ? `🔗 ${message.inSpam ? '来自垃圾箱的' : '群发邮件里的'}登录/重置链接邮件，内容已在本地隐藏。如果不是你刚刚请求的，请勿打开。`
          : '🔗 登录链接已在本地隐藏，请打开原邮件使用。'
        : kind === 'secret'
          ? '🔑 邮件包含凭据或密钥，正文已在本地隐藏；请打开原邮件查看。'
          : verificationCode
            ? `🔐 **验证码** ${verificationCode}`
            : '未能自动提取验证码，请打开原邮件查看。',
    );
  } else {
    lines.push(esc(headline(result)));
  }
  // A code that names one service and comes from another is the commonest phished code.
  const mismatch = isSensitiveVerification ? senderMismatch(message.subject, message.fromAddr) : undefined;
  if (mismatch) lines.push(`⚠️ 主题提到 ${esc(mismatch)}，但发件域名是 ${esc(message.fromAddr.split('@')[1] ?? message.fromAddr)}，使用前请核对。`);
  if (result.deadline) lines.push(`\n⏰ **Deadline** ${esc(result.deadline)}`);
  if (lines.length > 0) lines.push('');
  lines.push(
    '---',
    `**From** ${esc(message.fromName || message.fromAddr)} \\<${esc(message.fromAddr)}\\>`,
    `**Account** ${message.accountLabel} · ${message.folder}`,
    `**Date** ${formatDate(message.date)}`,
    `**Category** ${result.category}${result.actionRequired ? ' · Action required' : ''}`,
  );
  if (message.hasAttachments) lines.push('**Attachments** available');
  const body = isSensitiveVerification ? '' : snippet(message);
  if (body) lines.push('', '---', esc(body));

  const elements: Array<Record<string, unknown>> = [
    { tag: 'markdown', content: fit(lines.join('\n'), MAX_CARD_CHARS) },
  ];

  const link = buildLink(message.provider, message.account, message.messageId);
  if (link) {
    elements.push({
      tag: 'action',
      actions: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: link.label },
          url: link.url,
          type: link.exact ? 'primary' : 'default',
        },
      ],
    });
  }

  return {
    msg_type: 'interactive',
    card: {
      config: { wide_screen_mode: true },
      header: { title: { tag: 'plain_text', content: title }, template },
      elements,
    },
  };
}

/** Sign `{timestamp}\n{secret}` with HMAC-SHA256 over an empty payload. */
export function sign(secret: string, timestamp: number): string {
  return createHmac('sha256', `${timestamp}\n${secret}`).update('').digest('base64');
}

/**
 * What one delivery attempt settled on.
 *
 * `declined` and `failed` have to stay apart. A decline is the output's own
 * policy, so the same message would be declined again on every retry; keeping
 * it queued builds a backlog that never drains and hides a real one. A failure
 * is worth retrying.
 */
export type PushOutcome = 'delivered' | 'declined' | 'failed';

export interface Sink {
  readonly configured: boolean;
  push(message: MailMessage, result: TriageResult): Promise<PushOutcome>;
}

export class FeishuSink implements Sink {
  private readonly retry: RetryState = { exhausted: false };

  constructor(
    private readonly url = envRaw('FEISHU_WEBHOOK_URL', ''),
    private readonly secret = envRaw('FEISHU_WEBHOOK_SECRET', ''),
  ) {}

  get configured(): boolean {
    return Boolean(this.url);
  }

  /** Feishu may be stricter than the global threshold; digests are exempt. */
  private get threshold(): number {
    const level = (envTextOpt('FEISHU_MIN_IMPORTANCE') ||
      envTextOpt('PUSH_MIN_IMPORTANCE') ||
      'warning') as Importance;
    return IMPORTANCE_RANK[level] ?? 1;
  }

  async push(message: MailMessage, result: TriageResult): Promise<PushOutcome> {
    const isDigest = Boolean(message.extra?.['digest']);
    // Feishu may be stricter than the global threshold; digests are exempt.
    // Compare the same effective rank the watcher used, so the spam bonus
    // cannot make the two disagree about one message.
    if (!isDigest && effectiveRank(message, result) < this.threshold) return 'declined';

    if (envIsTrue('DRY_RUN')) {
      log.info(`[dry-run] Would send to Feishu | ${result.importance} | ${message.subject}`);
      return 'delivered';
    }
    if (!this.configured) return 'declined';

    const delivered = await deliverWithRetry(`Feishu | ${message.subject}`, this.retry, async () => {
      // Sign inside the attempt so a retry never reuses a stale timestamp.
      const payload = buildCard(message, result) as Record<string, unknown>;
      if (this.secret) {
        const timestamp = Math.floor(Date.now() / 1000);
        payload['timestamp'] = String(timestamp);
        payload['sign'] = sign(this.secret, timestamp);
      }
      try {
        const response = await fetch(this.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          redirect: 'manual',
          signal: AbortSignal.timeout(30_000),
        });
        if (!response.ok) {
          return { delivered: false, retryable: isRetryableStatus(response.status), detail: `HTTP ${response.status}` };
        }
        // Feishu may return HTTP 200 for business errors; inspect the response code.
        const data = (await response.json()) as { code?: number; msg?: string; StatusCode?: number };
        const code = data.code ?? data.StatusCode ?? 0;
        if (code !== 0) {
          return {
            delivered: false,
            retryable: code === FEISHU_RATE_LIMIT_CODE,
            detail: `code=${code} msg=${data.msg ?? ''}`,
          };
        }
        log.info(
          `Feishu delivered | ${result.importance} | ${subjectForLog(message.subject)}${message.inSpam ? ' (recovered from spam)' : ''}`,
        );
        return { delivered: true, retryable: false, detail: '' };
      } catch (error) {
        return { delivered: false, retryable: true, detail: String(error) };
      }
    });
    return delivered ? 'delivered' : 'failed';
  }
}
