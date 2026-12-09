import { describe, expect, it } from 'vitest';
import { es } from '../src/imap/lexicon/fixtures/es.js';
import { en } from '../src/imap/lexicon/fixtures/en.js';
import { zh } from '../src/imap/lexicon/fixtures/zh.js';
import { LEXICONS, forMatching, type Fixture } from '../src/imap/lexicon/index.js';
import { codeLifetime, codeOfOtpToken, containsSignInLink, extractVerificationCode, recognise, senderMismatch, sensitiveKindOf } from '../src/imap/message.ts';

/**
 * The words the recogniser reads mail with live in lexicons apart from its
 * logic. What is checked here: that a lexicon is written the way the matcher
 * reads text, so nothing in it silently never matches; that every sample mail
 * a lexicon brings is read as it says; and that the matching text is what it
 * claims to be.
 */

const FIXTURES: Record<string, Fixture[]> = { en, zh, es };

describe('the lexicons', () => {
  it('are written as the matcher reads: nothing in them changes under forMatching', () => {
    for (const lexicon of LEXICONS) {
      for (const word of [...lexicon.codeWords, ...lexicon.strongLabels, ...lexicon.weakLabels]) {
        expect(forMatching(word), `${lexicon.lang} word ${word}`).toBe(word);
      }
      for (const pattern of [lexicon.subjectCode, lexicon.subjectWithCode, lexicon.subjectNotCode, lexicon.lifetime.pattern, lexicon.announcement, lexicon.expiry, lexicon.subjectLink, lexicon.subjectNotLink]) {
        if (pattern) expect(forMatching(pattern.source), `${lexicon.lang} pattern ${pattern.source}`).toBe(pattern.source);
      }
    }
  });

  for (const [lang, mails] of Object.entries(FIXTURES)) {
    it(`read the sample mail of ${lang} as it says`, () => {
      for (const mail of mails) {
        expect(sensitiveKindOf(mail.subject, mail.text), `${mail.name}: kind`).toBe(mail.kind);
        expect(extractVerificationCode(mail.subject, mail.text), `${mail.name}: code`).toBe(mail.code);
        expect(containsSignInLink(mail.subject, mail.text), `${mail.name}: link`).toBe(Boolean(mail.link));
      }
    });
  }
});

describe('the matching text', () => {
  it('makes Traditional Chinese Simplified, with the words Taiwan uses', () => {
    expect(forMatching('請輸入以下確認碼，登入連結')).toBe('请输入以下确认码，登录链接');
    expect(forMatching('驗證碼 動態密碼 安全碼')).toBe('验证码 动态密码 安全码');
  });

  it('makes fullwidth digits halfwidth, and drops accents off Latin letters', () => {
    expect(forMatching('３９２８１７')).toBe('392817');
    expect(forMatching('Código de verificación, señor')).toBe('codigo de verificacion, senor');
    // Letters that are not decomposable stay, and so do marks that are not on a Latin letter.
    expect(forMatching('ß ø å')).toBe('ß ø a');
    expect(forMatching('हिन्दी')).toBe('हिन्दी');
  });

  it('folds the case of a text, and leaves what it must not touch alone', () => {
    expect(forMatching('Your OTP is 482913')).toBe('your otp is 482913');
    expect(forMatching('https://example.com/Reset?Token=AbC#frag')).toBe('https://example.com/reset?token=abc#frag');
  });
});

describe('how long a code is good for', () => {
  it('is read from the amount beside the words that say it, in every lexicon, the shortest said winning', () => {
    expect(codeLifetime('Your code', 'Your verification code is 482913. It expires in 10 minutes.')).toBe(10);
    expect(codeLifetime('验证码', '您的验证码是 482913，5 分钟内有效。')).toBe(5);
    expect(codeLifetime('Código', 'Tu código es 482913. Expira en 24 horas.')).toBe(24 * 60);
    expect(codeLifetime('Code', 'Valid for 2 hours; do not reply within 30 days.')).toBe(120);
  });

  it('is nothing when the mail does not say, or says a number about something else', () => {
    expect(codeLifetime('Your code', 'Your verification code is 482913.')).toBeUndefined();
    expect(codeLifetime('Your code', 'Code 482913. You have 3 devices signed in.')).toBeUndefined();
  });
});

describe('a code from somewhere it should not come from', () => {
  it('names the service a subject names that the sender is not', () => {
    expect(senderMismatch('Your GitHub code', 'noreply@github.com')).toBeUndefined();
    expect(senderMismatch('Your GitHub code', 'noreply@github-login.example')).toBe('GitHub');
    expect(senderMismatch('Your PayPal code', 'no-reply@paypalsecurity.example')).toBe('PayPal');
    expect(senderMismatch('Your Wells Fargo code', 'alerts@wellsfargo.com')).toBeUndefined();
    expect(senderMismatch('Facebook', 'security@facebookmail.com')).toBeUndefined();
    expect(senderMismatch('Your Microsoft account security code', 'account-security-noreply@accountprotection.microsoft.com')).toBeUndefined();
    expect(senderMismatch('您的验证码是 482913', 'service@example.xyz')).toBeUndefined();
    expect(senderMismatch('Your verification code', 'noreply@evil.example')).toBeUndefined();
    expect(senderMismatch('Your Apple Account', 'noreply@id.apple.com')).toBeUndefined();
    expect(senderMismatch('Reset your password', '')).toBeUndefined();
  });

  it('rides with the recognition', () => {
    expect(recognise('Your GitHub code', 'Your verification code is 482913. It expires in 10 minutes.')).toMatchObject({ kind: 'code', expiresIn: 10 });
  });
});

describe('the OTP-Token header', () => {
  it('is the code when it is shaped like one, as written', () => {
    expect(codeOfOtpToken(' 482913 ')).toBe('482913');
    expect(codeOfOtpToken('KQMZRW')).toBe('KQMZRW');
    expect(codeOfOtpToken('４８２９１３')).toBe('482913');
  });

  it('is nothing when it is not', () => {
    expect(codeOfOtpToken(undefined)).toBeUndefined();
    expect(codeOfOtpToken('')).toBeUndefined();
    expect(codeOfOtpToken('123')).toBeUndefined();
    expect(codeOfOtpToken('here is your code 482913 thanks')).toBeUndefined();
    expect(codeOfOtpToken('<a href="https://example.com">')).toBeUndefined();
  });
});
