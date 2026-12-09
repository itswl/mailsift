import { afterEach, describe, expect, it, vi } from 'vitest';
import './setup.js';
import { makeMessage, makeResult } from './helpers.js';
import type { Rules } from '../src/config.js';
import {
  applyRules, canonicalCategory, CATEGORIES, effectiveRank, FALLBACK_KEYWORDS, headline, isSelfForward,
  keywordFallback, matchesSenderRule, outputLanguageDirective, redactForLlm, resolveLlmBaseUrl,
  spamBonusWarning, triage, unanchoredSenderRules,
} from '../src/services/triage.js';
import { countIdentifiers } from '../src/services/redact.js';

const RULES: Rules = {
  alwaysImportant: ['billing@', '@bank.com'],
  neverImportant: ['newsletter@'],
  keywords: ['域名到期'],
  context: '独立开发者',
};

function mockLlm(results: unknown[], usage?: Record<string, unknown>): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ results }) } }],
          ...(usage ? { usage } : {}),
        }),
        { status: 200 },
      ),
    ),
  );
}

afterEach(() => vi.unstubAllGlobals());

describe('rule layer', () => {
  it('classifies allowlisted senders as critical without spending tokens', () => {
    const result = applyRules(makeMessage({ fromAddr: 'billing@vendor.com' }), RULES);
    expect(result).toMatchObject({ importance: 'critical', decidedBy: 'rule' });
  });

  it('classifies blocklisted senders as info', () => {
    expect(applyRules(makeMessage({ fromAddr: 'newsletter@site.com' }), RULES)?.importance).toBe('info');
  });

  it('gives the allowlist priority over the blocklist', () => {
    const message = makeMessage({ fromAddr: 'billing@x.com', fromName: 'newsletter@x' });
    expect(applyRules(message, RULES)?.importance).toBe('critical');
  });

  it('also matches display names', () => {
    const message = makeMessage({ fromAddr: 'x@y.com', fromName: 'Acme billing@dept' });
    expect(applyRules(message, RULES)?.importance).toBe('critical');
  });

  it('passes unmatched messages to the next layer', () => {
    expect(applyRules(makeMessage({ fromAddr: 'random@x.com' }), RULES)).toBeUndefined();
  });

  it('anchors @domain rules to the address domain and its subdomains', () => {
    expect(matchesSenderRule(makeMessage({ fromAddr: 'alerts@bank.com' }), '@bank.com')).toBe(true);
    expect(matchesSenderRule(makeMessage({ fromAddr: 'alerts@mail.bank.com' }), '@bank.com')).toBe(true);
    // A look-alike domain or a crafted display name must not trigger an always-important rule.
    expect(matchesSenderRule(makeMessage({ fromAddr: 'alerts@bank.com.evil.io' }), '@bank.com')).toBe(false);
    expect(matchesSenderRule(makeMessage({ fromAddr: 'alerts@notbank.com' }), '@bank.com')).toBe(false);
    expect(matchesSenderRule(makeMessage({ fromAddr: 'x@evil.io', fromName: 'Alerts @bank.com' }), '@bank.com')).toBe(false);
  });

  it('treats a full address as an exact match', () => {
    expect(matchesSenderRule(makeMessage({ fromAddr: 'Alerts@Bank.com' }), 'alerts@bank.com')).toBe(true);
    expect(matchesSenderRule(makeMessage({ fromAddr: 'xalerts@bank.com' }), 'alerts@bank.com')).toBe(false);
    expect(matchesSenderRule(makeMessage({ fromAddr: 'alerts@bank.com.cn' }), 'alerts@bank.com')).toBe(false);
  });

  it('names the rules that anchoring silently disabled', () => {
    // A partial address written back when matching was a substring test now
    // matches nothing at all, so the operator has to be told rather than
    // discovering it when suppressed mail starts arriving again.
    expect(unanchoredSenderRules(['noreply@notifications.', 'billing@acme', 'a@b.c.'])).toEqual([
      'noreply@notifications.', 'billing@acme', 'a@b.c.',
    ]);
    // Complete addresses, domain rules and plain keywords are all still fine.
    expect(unanchoredSenderRules(['alerts@bank.com', '@bank.com', 'newsletter', ''])).toEqual([]);
  });

  it('keeps plain keywords as substring matches on address and name', () => {
    expect(matchesSenderRule(makeMessage({ fromAddr: 'x@y.com', fromName: 'Weekly Newsletter' }), 'newsletter')).toBe(true);
    expect(matchesSenderRule(makeMessage({ fromAddr: 'customer-service@bank.com' }), 'service')).toBe(true);
  });

  it('keeps explicit sender rules ahead of feedback rules', () => {
    const message = makeMessage({ fromAddr: 'explicit@example.com' });
    const result = applyRules(message, {
      ...RULES,
      neverImportant: ['explicit@example.com'],
      feedbackAlwaysImportant: ['explicit@example.com'],
    });
    expect(result?.importance).toBe('info');
  });
});

describe('self-forwarded copies', () => {
  // Two monitored mailboxes, one forwarding into the other.
  const WITH_SELF: Rules = { ...RULES, selfAddresses: ['me@qq.com', 'me@live.com'] };
  const forwarded = makeMessage({
    account: 'me@qq.com', fromAddr: 'me@live.com', subject: '转发: 检测到新的登录',
  });

  it('files a copy from another monitored mailbox instead of raising a second alert', () => {
    // The forward is a new message with its own Message-ID, so deduplication
    // cannot see it; the sender address can.
    const result = applyRules(forwarded, WITH_SELF);
    expect(result).toMatchObject({ importance: 'info', decidedBy: 'rule', category: 'Forwarded copy' });
    expect(result?.reason).toContain('already monitors');
  });

  it('leaves a note you send to yourself within one mailbox alone', () => {
    // Nothing else reported this one, so it is not a duplicate of anything.
    const selfNote = makeMessage({ account: 'me@qq.com', fromAddr: 'me@qq.com' });
    expect(isSelfForward(selfNote, WITH_SELF)).toBeUndefined();
    expect(applyRules(selfNote, WITH_SELF)).toBeUndefined();
  });

  it('matches the address exactly rather than by domain', () => {
    const lookalike = makeMessage({ account: 'me@qq.com', fromAddr: 'someone@live.com' });
    expect(isSelfForward(lookalike, WITH_SELF)).toBeUndefined();
  });

  it('ignores letter case in either address', () => {
    const shouted = makeMessage({ account: 'me@qq.com', fromAddr: 'ME@Live.com' });
    expect(isSelfForward(shouted, WITH_SELF)).toBe('me@live.com');
  });

  it('does nothing when the caller supplies no monitored addresses', () => {
    expect(isSelfForward(forwarded, RULES)).toBeUndefined();
    expect(applyRules(forwarded, RULES)).toBeUndefined();
  });

  it('still honours an explicit always-important sender', () => {
    const rules = { ...WITH_SELF, alwaysImportant: ['me@live.com'] };
    expect(applyRules(forwarded, rules)?.importance).toBe('critical');
  });
});

describe('keyword fallback', () => {
  it('catches high-risk signals such as verification codes', () => {
    const result = keywordFallback(makeMessage({ subject: '您的验证码是 123456' }), RULES);
    // Handled locally on purpose, which the page should not call a fallback.
    expect(result).toMatchObject({ importance: 'warning', decidedBy: 'local' });
  });

  it('covers Traditional Chinese variants', () => {
    // Mail from Taiwan and Hong Kong must not be missed due to character variants.
    for (const kw of ['驗證碼', '帳單', '續費', '快遞', '簽證']) {
      expect(FALLBACK_KEYWORDS as readonly string[]).toContain(kw);
    }
    expect(keywordFallback(makeMessage({ subject: '您的驗證碼為 123456' }), RULES).importance).toBe('warning');
  });

  it('treats an announced code with no keyword as a verification mail', () => {
    // BCPoker wrote "Use the code below to complete your registration: 083897"
    // and never said "verification code", so the model saw the code and the
    // info verdict kept the mail out of the notification channel.
    const result = keywordFallback(makeMessage({
      subject: 'Verify your account',
      body: 'Use the code below to complete your registration: 083897',
    }), RULES);
    expect(result).toMatchObject({
      importance: 'warning', decidedBy: 'local', sensitiveVerification: true, verificationCode: '083897',
    });
  });

  it('archives uncertain messages instead of interrupting the user', () => {
    // Fallback classification is weak; over-alerting would flood the channel and make real messages easier to miss.
    const result = keywordFallback(makeMessage({ subject: '关于下周的安排' }), RULES);
    expect(result.importance).toBe('info');
    expect(result.score).toBeGreaterThan(keywordFallback(makeMessage({ subject: '本周精选', listUnsubscribe: true }), RULES).score);
  });

  it('still provides a summary when the model is unavailable', () => {
    const result = keywordFallback(makeMessage({ subject: '帳單通知', body: '本期應繳 500 元' }), RULES);
    expect(result.summary).toContain('本期應繳');
  });
});

describe('LLM layer', () => {
  it('parses summary and deadline', async () => {
    mockLlm([{
      index: 0, importance: 'critical', score: 95, category: '医疗健康',
      action_required: true, reason: '检查结果异常需复诊',
      summary: '体检中心通知你的血糖指标偏高，建议两周内到内分泌科复诊', deadline: '两周内',
    }]);
    process.env.LLM_API_KEY = 'k';
    const [[, result]] = await triage([makeMessage({ fromAddr: 'u@x.com' })], RULES);
    expect(result!.summary).toContain('体检中心');
    expect(result!.deadline).toBe('两周内');
    expect(headline(result!)).toBe(result!.summary);
  });

  it('degrades invalid data instead of throwing', async () => {
    // Invalid importance or out-of-range scores from the model fall back to safe values.
    mockLlm([{ index: 0, importance: 'VERY URGENT!!', score: 999, reason: 'x' }]);
    process.env.LLM_API_KEY = 'k';
    const [[, result]] = await triage([makeMessage({ fromAddr: 'u@x.com' })], RULES);
    expect(result!.importance).toBe('warning');
    expect(result!.score).toBe(100);
  });

  it('uses fallback for a message omitted by the model', async () => {
    mockLlm([{ index: 0, importance: 'info', score: 1, reason: 'ad' }]);
    process.env.LLM_API_KEY = 'k';
    const results = await triage(
      [makeMessage({ fromAddr: 'a@x.com', messageId: '<1@x>' }), makeMessage({ fromAddr: 'b@x.com', messageId: '<2@x>' })],
      RULES,
    );
    expect(results).toHaveLength(2);
    expect(results[1]![1].decidedBy).toBe('fallback');
  });

  it('falls back for a batch with duplicate model indices', async () => {
    mockLlm([
      { index: 0, importance: 'critical', score: 90, reason: 'first' },
      { index: 0, importance: 'info', score: 1, reason: 'duplicate' },
    ]);
    process.env.LLM_API_KEY = 'k';
    const results = await triage(
      [makeMessage({ subject: '验证码', messageId: '<1@x>' }), makeMessage({ messageId: '<2@x>' })],
      RULES,
    );
    // The code never went to the model; the other message fell back to keywords.
    expect(results.map(([, result]) => result.decidedBy)).toEqual(['local', 'fallback']);
  });

  it('uses fallback for the batch and invokes the callback on failure', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('boom', { status: 500 })));
    process.env.LLM_API_KEY = 'k';
    process.env.LLM_SKIP_SENSITIVE = 'false';
    const seen: unknown[] = [];
    const [[, result]] = await triage([makeMessage({ subject: '您的验证码 9999', fromAddr: 'u@x.com' })], RULES, (e) => seen.push(e));
    expect(result!.decidedBy).toBe('local');
    expect(result!.importance).toBe('warning');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeTruthy();
  });

  it('passes null to the callback on success', async () => {
    mockLlm([{ index: 0, importance: 'info', score: 1, reason: 'x' }]);
    process.env.LLM_API_KEY = 'k';
    const seen: unknown[] = [];
    await triage([makeMessage({ fromAddr: 'u@x.com' })], RULES, (e) => seen.push(e));
    expect(seen).toEqual([null]);
  });

  it('omits temperature from chat completion requests', async () => {
    const spy = vi.fn(async (_input: unknown, _init?: RequestInit) =>
      new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ results: [{ index: 0, importance: 'info', score: 1, reason: 'x' }] }) } }],
      }), { status: 200 }),
    );
    vi.stubGlobal('fetch', spy);
    process.env.LLM_API_KEY = 'k';
    await triage([makeMessage({ fromAddr: 'u@x.com' })], RULES);
    const init = spy.mock.calls[0]?.[1];
    expect(JSON.parse(String(init?.body))).not.toHaveProperty('temperature');
  });

  it('does not send rule matches to the model', async () => {
    const spy = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', spy);
    process.env.LLM_API_KEY = 'k';
    await triage([makeMessage({ fromAddr: 'billing@v.com' })], RULES);
    expect(spy).not.toHaveBeenCalled();
  });

  it('preserves input order when rules and model results are mixed', async () => {
    mockLlm([{ index: 0, importance: 'info', score: 1, reason: 'ad' }]);
    process.env.LLM_API_KEY = 'k';
    const results = await triage(
      [makeMessage({ fromAddr: 'billing@v.com', messageId: '<rule@x>' }), makeMessage({ fromAddr: 'unknown@x.com', messageId: '<llm@x>' })],
      RULES,
    );
    expect(results.map(([m]) => m.messageId)).toEqual(['<rule@x>', '<llm@x>']);
    expect(results[0]![1].decidedBy).toBe('rule');
    expect(results[1]![1].decidedBy).toBe('llm');
  });

  it('uses fallback throughout without an API key', async () => {
    const [[, result]] = await triage([makeMessage({ fromAddr: 'u@x.com' })], RULES);
    expect(result!.decidedBy).toBe('fallback');
  });

  it('keeps verification-code messages out of the LLM', async () => {
    const spy = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', spy);
    process.env.LLM_API_KEY = 'k';
    const [[, result]] = await triage([makeMessage({ subject: 'Your verification code is 123456' })], RULES);
    expect(spy).not.toHaveBeenCalled();
    expect(result!.decidedBy).toBe('local');
    expect(result!.reason).toContain('LLM skipped');
  });

  it('keeps a mail carrying credentials out of the LLM', async () => {
    const spy = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', spy);
    process.env.LLM_API_KEY = 'k';
    const [[, result]] = await triage([makeMessage({
      subject: 'Your new API key',
      body: 'Keep it safe: -----BEGIN RSA PRIVATE KEY-----\nMIIEow...\n-----END RSA PRIVATE KEY-----',
    })], RULES);
    expect(spy).not.toHaveBeenCalled();
    expect(result).toMatchObject({ decidedBy: 'local', sensitiveKind: 'secret', sensitiveVerification: true });
    expect(result!.summary).toContain('凭据');
    expect(result!.actionRequired).toBe(false);
  });

  it('redacts direct identifiers before LLM use', () => {
    expect(redactForLlm('Contact a@example.com or +86 138-1234-5678; card 4111 1111 1111 1111.'))
      .toBe('Contact [EMAIL] or [PHONE]; card [CARD].');
  });

  it('redacts card and ID numbers only when their checksum holds', () => {
    // A bank card carries a Luhn check digit and a resident ID carries an ISO 7064
    // check character; waybill and order numbers of the same length do not, and
    // the summary must keep them so the user can act on a delivery or an order.
    expect(redactForLlm('UnionPay 6200 0000 0000 0005; ID 11010519491231002X')).toBe('UnionPay [CARD]; ID [ID]');
    expect(redactForLlm('顺丰运单 SF1234567890123 已发出')).toBe('顺丰运单 SF1234567890123 已发出');
    expect(redactForLlm('订单 2345678901234567890 已支付，发票 123456789012345678'))
      .toBe('订单 2345678901234567890 已支付，发票 123456789012345678');
    // A valid check character with an impossible birth month is not an ID.
    expect(redactForLlm('11010520261301002X')).toBe('11010520261301002X');
  });

  it('recognises bank accounts, keys and other identifiers instead of one pattern per leak', () => {
    // IBANs used to be half-eaten by the phone rule; the mod-97 recogniser now
    // claims them first.
    expect(redactForLlm('IBAN GB82 WEST 1234 5698 7654 32')).toBe('IBAN [IBAN]');
    expect(redactForLlm('SSN 123-45-6789')).toBe('SSN [SSN]');
    expect(redactForLlm('车牌 京A12345')).toBe('车牌 [PLATE]');
    expect(redactForLlm('手机 13800138000，座机 010-12345678')).toBe('手机 [PHONE]，座机 [PHONE]');
    expect(redactForLlm('call (877) 880-3205')).toBe('call [PHONE]');
    expect(redactForLlm('token ghp_abcdefghijklmnopqrstuvwxyz0123456789')).toBe('token [KEY]');
    expect(redactForLlm('Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'))
      .toBe('Bearer [KEY]');
  });

  it('leaves numbers that only look like identifiers alone', () => {
    // "118 2026" is a balance followed by a date; the phone rule must not take it.
    expect(redactForLlm('积分余额 118 2026/09/20')).toBe('积分余额 118 2026/09/20');
    expect(redactForLlm('2026-11-05 发货，金额 1,234.56 元')).toBe('2026-11-05 发货，金额 1,234.56 元');
    // A phone grouping of the same length is not a card even when its digits pass Luhn.
    expect(redactForLlm('电话 +86 138-1234-5678')).toBe('电话 [PHONE]');
  });

  it('counts identifiers in model output without rewriting it', () => {
    expect(countIdentifiers('Contact a@example.com, card 4111 1111 1111 1111'))
      .toEqual({ EMAIL: 1, CARD: 1 });
    // Placeholders and ordinary numbers are not identifiers.
    expect(countIdentifiers('[EMAIL] [CARD] 订单 2345678901234567890')).toEqual({});
  });
});

describe('effective rank', () => {
  it('adds the spam bonus only to spam and ignores a malformed setting', () => {
    const info = makeResult({ importance: 'info' });
    expect(effectiveRank(makeMessage({ inSpam: true }), info)).toBe(0);

    process.env.SPAM_RANK_BONUS = '1';
    expect(effectiveRank(makeMessage({ inSpam: true }), info)).toBe(1);
    expect(effectiveRank(makeMessage(), info)).toBe(0);

    process.env.SPAM_RANK_BONUS = 'nonsense';
    expect(effectiveRank(makeMessage({ inSpam: true }), info)).toBe(0);
  });
});

describe('category vocabulary', () => {
  function systemPromptOf(call: unknown): string {
    const init = (call as [unknown, { body: string }])[1];
    const body = JSON.parse(init.body) as { messages: Array<{ role: string; content: string }> };
    return body.messages.find((m) => m.role === 'system')!.content;
  }

  it('accepts a listed value whatever its case', () => {
    expect(canonicalCategory('Security')).toBe('Security');
    expect(canonicalCategory('  security ')).toBe('Security');
    expect(canonicalCategory('MARKETING')).toBe('Marketing');
  });

  it('folds an invented label into Other rather than starting a new group', () => {
    // These are real labels the model produced before the vocabulary existed.
    for (const invented of ['GitHub CI failure', '构建失败', 'marketing/spam', 'Gambling promotion', '']) {
      expect(canonicalCategory(invented)).toBe('Other');
    }
    expect(canonicalCategory(undefined)).toBe('Other');
    expect(canonicalCategory(42)).toBe('Other');
  });

  it('canonicalizes what the model returns', async () => {
    mockLlm([{ index: 0, importance: 'warning', score: 60, reason: 'x', category: 'security' }]);
    process.env.LLM_API_KEY = 'k';
    const [[, result]] = await triage([makeMessage({ fromAddr: 'u@x.com' })], RULES);
    expect(result!.category).toBe('Security');
  });

  it('replaces an off-vocabulary answer instead of storing it', async () => {
    mockLlm([{ index: 0, importance: 'info', score: 1, reason: 'x', category: 'GitHub CI notification' }]);
    process.env.LLM_API_KEY = 'k';
    const [[, result]] = await triage([makeMessage({ fromAddr: 'u@x.com' })], RULES);
    expect(result!.category).toBe('Other');
  });

  it('lists every value in the prompt and exempts them from translation', async () => {
    mockLlm([{ index: 0, importance: 'info', score: 1, reason: 'x' }]);
    process.env.LLM_API_KEY = 'k';
    process.env.LLM_OUTPUT_LANGUAGE = 'zh-CN';
    await triage([makeMessage({ fromAddr: 'u@x.com' })], RULES);
    const prompt = systemPromptOf((fetch as unknown as { mock: { calls: unknown[] } }).mock.calls[0]);
    for (const value of CATEGORIES) expect(prompt).toContain(value);
    expect(prompt).toContain('do not translate these words');
  });

  it('gives the keyword fallback a vocabulary category too', () => {
    // Otherwise an outage would add its own grouping label to the digest.
    expect(keywordFallback(makeMessage({ subject: '关于下周的安排' }), RULES).category).toBe('Other');
  });
});

describe('spam bonus guard', () => {
  it('says nothing when the bonus is off', () => {
    expect(spamBonusWarning()).toBeUndefined();
  });

  it('warns that the default threshold plus a bonus pushes the whole spam folder', () => {
    // info is the lowest level, so lifting it to the push threshold leaves
    // nothing in the spam folder below the line.
    process.env.SPAM_RANK_BONUS = '1';
    expect(spamBonusWarning()).toContain('every spam-folder message');
  });

  it('stays quiet for the combination the bonus exists for', () => {
    // A stricter push threshold lets the bonus carry spam the model already
    // called actionable, without promoting info.
    process.env.PUSH_MIN_IMPORTANCE = 'critical';
    process.env.SPAM_RANK_BONUS = '1';
    expect(spamBonusWarning()).toBeUndefined();
  });

  it('warns again once a larger bonus clears even a strict threshold', () => {
    process.env.PUSH_MIN_IMPORTANCE = 'critical';
    process.env.SPAM_RANK_BONUS = '2';
    expect(spamBonusWarning()).toContain('every spam-folder message');
  });
});

describe('output language', () => {
  function systemPromptOf(call: unknown): string {
    const init = (call as [unknown, { body: string }])[1];
    const body = JSON.parse(init.body) as { messages: Array<{ role: string; content: string }> };
    return body.messages.find((m) => m.role === 'system')!.content;
  }

  it('asks for English by default so existing deployments keep their output', async () => {
    mockLlm([{ index: 0, importance: 'info', score: 1, reason: 'x' }]);
    process.env.LLM_API_KEY = 'k';
    await triage([makeMessage({ fromAddr: 'u@x.com' })], RULES);
    expect(systemPromptOf((fetch as unknown as { mock: { calls: unknown[] } }).mock.calls[0])).toContain('Write all output in English.');
  });

  it('injects the configured language into the prompt', async () => {
    mockLlm([{ index: 0, importance: 'info', score: 1, reason: 'x' }]);
    process.env.LLM_API_KEY = 'k';
    process.env.LLM_OUTPUT_LANGUAGE = 'zh-CN';
    await triage([makeMessage({ fromAddr: 'u@x.com' })], RULES);
    const prompt = systemPromptOf((fetch as unknown as { mock: { calls: unknown[] } }).mock.calls[0]);
    expect(prompt).toContain('Write all output in Simplified Chinese.');
    expect(prompt).not.toContain('English sentences');
  });

  it.each([
    ['zh-TW', 'Write all output in Traditional Chinese.'],
    ['Japanese', 'Write all output in Japanese.'],
    ['', 'Write all output in English.'],
  ])('maps %j to a directive', (value, expected) => {
    process.env.LLM_OUTPUT_LANGUAGE = value;
    expect(outputLanguageDirective()).toBe(expected);
  });

  it('does not resolve an env value on Object.prototype', () => {
    // As an object literal, LLM_OUTPUT_LANGUAGE=constructor reached the
    // prototype chain, so the fallback never fired and every prompt for the
    // life of the process carried a corrupted directive.
    for (const key of ['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty']) {
      process.env.LLM_OUTPUT_LANGUAGE = key;
      expect(outputLanguageDirective()).toBe(`Write all output in ${key}.`);
    }
  });

  it('can follow the language of each message', () => {
    process.env.LLM_OUTPUT_LANGUAGE = 'auto';
    expect(outputLanguageDirective()).toContain('the language the message itself is written in');
  });
});

describe('the endpoint address', () => {
  it('is DeepSeek when none is set, and whatever address was set otherwise', () => {
    expect(resolveLlmBaseUrl()).toBe('https://api.deepseek.com');
    process.env.LLM_BASE_URL = 'https://gateway.internal/v1';
    expect(resolveLlmBaseUrl()).toBe('https://gateway.internal/v1');
  });

  it('ignores a provider name an older installation still carries, rather than failing on it', () => {
    process.env.LLM_PROVIDER = 'nope';
    expect(resolveLlmBaseUrl()).toBe('https://api.deepseek.com');
  });
});

describe('mail that stays on this machine', () => {
  const token = 'https://medium.com/m/callback/email?token=0123456789abcdefABCDEF_-xyz&operation=login';

  it('keeps a sign-in link out of the model and names it as one', async () => {
    const spy = vi.fn();
    vi.stubGlobal('fetch', spy);
    process.env.LLM_API_KEY = 'k';
    const [[, result]] = await triage([makeMessage({ subject: 'Sign in to Medium', body: `Click: ${token}` })], RULES);
    expect(spy).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      importance: 'warning', decidedBy: 'local', sensitiveVerification: true, sensitiveKind: 'link', summary: '收到登录链接邮件。',
    });
    expect(result!.verificationCode).toBeUndefined();
  });

  it('keeps when the mail said its code stops being good, counted from when it was sent', async () => {
    const [[, result]] = await triage([makeMessage({ subject: '您的验证码', body: '您的验证码是 482913，5 分钟内有效。', date: '2026-12-09T10:00:00.000Z' })], RULES);
    expect(result).toMatchObject({ verificationCode: '482913', codeExpiresAt: '2026-12-09T10:05:00.000Z' });
    const [[, plain]] = await triage([makeMessage({ subject: 'Your code', body: 'Your verification code is 482913.' })], RULES);
    expect(plain!.codeExpiresAt).toBeUndefined();
  });

  it('lets a code through from a sender muted by feedback', async () => {
    const rules = { ...RULES, feedbackNeverImportant: ['noreply@bank.example'] };
    const [[, code]] = await triage([makeMessage({ fromAddr: 'noreply@bank.example', subject: '您的验证码是 482913' })], rules);
    expect(code).toMatchObject({ importance: 'warning', verificationCode: '482913' });
    expect(code!.reason).toContain('静音');
    // The rest of that sender's mail stays muted.
    const [[, promo]] = await triage([makeMessage({ fromAddr: 'noreply@bank.example', subject: 'Spring offers' })], rules);
    expect(promo).toMatchObject({ importance: 'info', category: 'Feedback rule' });
  });

  it('still honours an explicit never-important rule for codes', async () => {
    const rules = { ...RULES, neverImportant: ['noreply@bank.example'] };
    const [[, code]] = await triage([makeMessage({ fromAddr: 'noreply@bank.example', subject: '您的验证码是 482913' })], rules);
    expect(code).toMatchObject({ importance: 'info' });
  });

  it('shows the model only placeholders for a sign-in link when it is asked to judge one', async () => {
    process.env.LLM_SKIP_SENSITIVE = 'false';
    process.env.LLM_API_KEY = 'k';
    const bodies: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ''));
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ results: [
        { index: 0, importance: 'info', category: 'Security', summary: 'x', reason: 'y', deadline: '', action_required: false },
      ] }) } }] }), { status: 200 });
    }));
    const [[, result]] = await triage([makeMessage({ subject: 'Sign in to Medium', body: `Click: ${token}` })], RULES);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain('登录链接邮件（内容已隐藏）');
    expect(bodies[0]).not.toContain('0123456789abcdefABCDEF');
    expect(bodies[0]).not.toContain('Sign in to Medium');
    // The model saw nothing to judge, so the link is still put in front of the reader.
    expect(result).toMatchObject({ importance: 'warning', sensitiveKind: 'link', decidedBy: 'llm' });
  });

  it('keeps a reset link from the spam folder out of the push, with a warning', async () => {
    const phish = makeMessage({
      inSpam: true, folder: 'Junk', fromAddr: 'security@paypa1-support.xyz', subject: 'Reset your password immediately',
      body: 'https://paypa1-support.xyz/login/session-7f3a9c2e1b4d8f6a0c5e',
    });
    const [[, result]] = await triage([phish], RULES);
    expect(result).toMatchObject({ importance: 'info', actionRequired: false, sensitiveKind: 'link', decidedBy: 'local' });
    expect(result!.reason).toContain('请勿打开');
    // An always-important sender is still trusted there.
    const trusted = { ...phish, fromAddr: 'alerts@bank.com' };
    const [[, ruled]] = await triage([trusted], RULES);
    expect(ruled).toMatchObject({ importance: 'critical', sensitiveKind: 'link' });
  });

  it('does not lift a sign-in link in bulk mail, even from a sender muted by feedback', async () => {
    const promo = makeMessage({
      fromAddr: 'news@shop.example', listUnsubscribe: true, subject: 'Log in to claim your welcome discount',
      body: 'https://shop.example/login?token=Zx9Yw8Vu7Ts6Rq5Po4Nm',
    });
    const [[, plain]] = await triage([promo], RULES);
    expect(plain).toMatchObject({ importance: 'info', sensitiveKind: 'link' });
    const [[, muted]] = await triage([promo], { ...RULES, feedbackNeverImportant: ['news@shop.example'] });
    expect(muted).toMatchObject({ importance: 'info', sensitiveKind: 'link' });
    expect(muted!.reason).not.toContain('照常提醒');
  });

  it('leaves a repository notification about a password-reset change to the model', async () => {
    mockLlm([{ index: 0, importance: 'info', category: 'Work', summary: 'PR review', reason: 'routine', deadline: '', action_required: false }]);
    process.env.LLM_API_KEY = 'k';
    const [[, result]] = await triage([makeMessage({
      fromAddr: 'notifications@github.com', subject: 'Re: [acme/web] Fix password reset email template (PR #812)',
      body: 'Looks good. https://github.com/notifications/unsubscribe-auth/AAB3XYZ0123456789ABCDEFGHIJKLMN',
    })], { ...RULES, feedbackNeverImportant: ['notifications@github.com'] });
    expect(result!.sensitiveKind).toBeUndefined();
    expect(result).toMatchObject({ importance: 'info' });
  });
});
