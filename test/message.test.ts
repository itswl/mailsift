import { describe, expect, it } from 'vitest';
import {
  containsCredentialMaterial,
  containsSensitiveVerificationContent,
  decodeEntities,
  extractBody,
  extractVerificationCode,
  extractVerificationCodeCandidates,
  htmlToText,
  isSensitiveVerificationMessage, recognise, structureOf } from '../src/imap/message.js';
import { containsSignInLink, sensitiveKindOf, snippet as messageSnippet } from '../src/imap/message.js';
import { makeMessage } from './helpers.js';

/** Build a structurally complete RFC822 message. */
function raw(headers: string, body: string): Buffer {
  return Buffer.from(`${headers.trim()}\r\n\r\n${body}`, 'utf8');
}

describe('extractBody', () => {
  it('strips mail headers and keeps only the body', async () => {
    const source = raw(
      `Received: from mailm1sh.message.cmbchina.com (mailm1sh.message.cmbchina.com [220.196.84.228])
X-QQ-XMAILINFO: Md+gqEnjZRDSo6zPOtTt5DTvStQExvm4fj
Subject: test
Content-Type: text/plain; charset=utf-8`,
      '您的消费明细如下：CNY 496.00 尾号5657',
    );
    const { body } = await extractBody(source);

    expect(body).toBe('您的消费明细如下：CNY 496.00 尾号5657');
    // This was the original bug: the entire raw message was sent to the model as the body.
    expect(body).not.toContain('X-QQ-XMAILINFO');
    expect(body).not.toContain('Received:');
  });

  it('drops the quoted history a reply carries, so the model reads only the new text', async () => {
    const source = raw(
      'Content-Type: text/plain; charset=utf-8',
      [
        '好的，这笔款项我今天安排付掉，发票请寄到公司地址，收到后我会再确认一次给你。',
        '',
        '在 2026年11月3日 10:00，财务 <billing@example.com> 写道：',
        '> 发票 42 号金额 CNY 496.00，请在 30 日前支付。',
        '> 财务部',
      ].join('\r\n'),
    );
    const { body } = await extractBody(source);

    expect(body).toContain('今天安排付掉');
    expect(body).not.toContain('写道');
    expect(body).not.toContain('496.00');
  });

  it('keeps a verification code that arrives with a signature', async () => {
    const source = raw(
      'Content-Type: text/plain; charset=utf-8',
      ['您的验证码是 123456，5 分钟内有效。', '', '谢谢', '安全团队'].join('\r\n'),
    );
    const { body } = await extractBody(source);

    expect(extractVerificationCode('验证码', body)).toBe('123456');
  });

  it('finds a quote marker in HTML mail, where it is inside a div', async () => {
    const source = raw(
      'Content-Type: text/html; charset=utf-8',
      '<div>Yes, Friday works for me and I will bring the signed contract along.</div>'
        + '<div class="gmail_quote"><div>On Mon, 3 Nov 2026 at 10:00, Ada &lt;ada@example.com&gt; wrote:</div>'
        + '<blockquote>Can we meet on Friday?</blockquote></div>',
    );
    const { body } = await extractBody(source);

    expect(body).toContain('Friday works for me');
    expect(body).not.toContain('Can we meet');
  });

  it('decodes quoted-printable', async () => {
    const source = raw(
      `Content-Type: text/plain; charset=utf-8
Content-Transfer-Encoding: quoted-printable`,
      '=E9=87=91=E9=A2=9D 496.00',
    );
    expect((await extractBody(source)).body).toBe('金额 496.00');
  });

  it('decodes base64', async () => {
    const source = raw(
      `Content-Type: text/plain; charset=utf-8
Content-Transfer-Encoding: base64`,
      Buffer.from('验证码 123456', 'utf8').toString('base64'),
    );
    expect((await extractBody(source)).body).toBe('验证码 123456');
  });

  it('decodes non-UTF-8 charsets according to their declaration', async () => {
    const source = Buffer.concat([
      Buffer.from('Content-Type: text/plain; charset=gb2312\r\n\r\n', 'ascii'),
      Buffer.from([0xd5, 0xd0, 0xc9, 0xcc, 0xd2, 0xf8, 0xd0, 0xd0]), // 招商银行
    ]);
    expect((await extractBody(source)).body).toBe('招商银行');
  });

  it('converts pure HTML mail to text and decodes entities', async () => {
    const source = raw(
      'Content-Type: text/html; charset=utf-8',
      '<html><style>.x{color:red}</style><body><p>可用额度&nbsp;&nbsp;￥74,052.40</p></body></html>',
    );
    const { body } = await extractBody(source);
    expect(body).toBe('可用额度 ￥74,052.40');
    expect(body).not.toContain('color:red');
  });

  it('prefers text/plain in multipart messages', async () => {
    const source = Buffer.from(
      [
        'Content-Type: multipart/alternative; boundary="b1"',
        '',
        '--b1',
        'Content-Type: text/plain; charset=utf-8',
        '',
        '纯文本版本',
        '--b1',
        'Content-Type: text/html; charset=utf-8',
        '',
        '<p>HTML 版本</p>',
        '--b1--',
      ].join('\r\n'),
      'utf8',
    );
    expect((await extractBody(source)).body).toBe('纯文本版本');
  });

  it('detects attachments', async () => {
    const source = Buffer.from(
      [
        'Content-Type: multipart/mixed; boundary="b2"',
        '',
        '--b2',
        'Content-Type: text/plain; charset=utf-8',
        '',
        '见附件',
        '--b2',
        'Content-Type: application/pdf; name="invoice.pdf"',
        'Content-Disposition: attachment; filename="invoice.pdf"',
        'Content-Transfer-Encoding: base64',
        '',
        Buffer.from('%PDF-1.4').toString('base64'),
        '--b2--',
      ].join('\r\n'),
      'utf8',
    );
    const { body, hasAttachments } = await extractBody(source);
    expect(hasAttachments).toBe(true);
    expect(body).toBe('见附件');
  });

  it('returns an empty body for missing or malformed sources without throwing', async () => {
    expect(await extractBody(undefined)).toEqual({ body: '', hasAttachments: false });
    const junk = await extractBody(Buffer.from([0xff, 0xfe, 0x00, 0x01]));
    expect(junk.body).toBe('');
  });
});

describe('decodeEntities', () => {
  it('decodes named entities', () => {
    expect(decodeEntities('a&nbsp;b &amp; c &lt;d&gt;')).toBe('a b & c <d>');
  });

  it('decodes decimal and hexadecimal numeric entities', () => {
    expect(decodeEntities('&#20803; &#x5143;')).toBe('元 元');
  });

  it('preserves unknown entities instead of swallowing characters', () => {
    expect(decodeEntities('&unknownthing; &amp;')).toBe('&unknownthing; &');
  });

  it('does not throw on out-of-range code points', () => {
    expect(() => decodeEntities('&#x110000; &#0;')).not.toThrow();
  });
});

describe('htmlToText', () => {
  it('removes tags and script/style content and collapses whitespace', () => {
    const html = '<div>  你好 <script>alert(1)</script><b>世界</b>\n\n<style>p{}</style></div>';
    expect(htmlToText(html)).toBe('你好 世界');
  });
});

describe('sensitive verification detection', () => {
  it('recognises labelled English and Chinese codes', () => {
    expect(containsSensitiveVerificationContent('Your ChatGPT code', 'Your verification code is 123456'))
      .toBe(true);
    expect(extractVerificationCode('Your ChatGPT code', 'Your verification code is 123456'))
      .toBe('123456');
    expect(containsSensitiveVerificationContent('验证码', '您的验证码是 123456，5 分钟内有效')).toBe(true);
    expect(extractVerificationCode('验证码', '您的验证码是 123456，5 分钟内有效')).toBe('123456');
  });

  it('matches OTP as a standalone word', () => {
    expect(containsSensitiveVerificationContent('登录确认', 'Your OTP is 482913')).toBe(true);
    expect(extractVerificationCode('登录确认', 'Your OTP is 482913')).toBe('482913');
    // Adjacent CJK characters do not form an opaque run.
    expect(isSensitiveVerificationMessage({ subject: '安全', body: 'OTP已发送至邮箱' })).toBe(true);
  });

  it('does not mistake a mention of keys for a leak', () => {
    // Only a private-key block, a JWT, or a provider-prefixed token counts.
    expect(containsCredentialMaterial('Release notes', 'The API key is stored server-side.'))
      .toBe(false);
    expect(containsCredentialMaterial('Your key', 'sk-abcdefghijklmnopqrstuvwx')).toBe(true);
    expect(containsCredentialMaterial('Login', 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'))
      .toBe(true);
  });

  it('recognises a code announced below the fold', () => {
    // The BCPoker mail said "Use the code below to complete your registration:
    // 083897" and never used the words "verification code", so it reached the
    // model as an ordinary info mail and was never pushed.
    const subject = 'Verify your account';
    const body = [
      'VERIFY YOUR ACCOUNT',
      'Use the code below to complete your registration: 083897',
      'For your security, do not share this code with anyone.',
      "If you didn't request this, please ignore this message.",
    ].join('\n');
    expect(containsSensitiveVerificationContent(subject, body)).toBe(true);
    expect(extractVerificationCode(subject, body)).toBe('083897');
  });

  it('recognises a confirmation code in Traditional Chinese', () => {
    // Meta's mail is titled with the account and says 確認碼 three times in the body:
    // none of the words that named a code were there, so the model read it and wrote
    // the code into its summary, and no code was kept.
    const subject = '確認你的新 Meta 帳戶的電郵地址';
    const body = [
      '請輸入以下確認碼，為你的新 Meta 帳戶確認電郵地址。',
      '確認碼 482913',
      '如果你沒有索取確認碼，可以略過此訊息。',
      '© Meta. Meta Platforms, Inc., Attention: Community Support, 1 Meta Way, Menlo Park, CA 94025',
    ].join('\n');
    expect(sensitiveKindOf(subject, body)).toBe('code');
    expect(extractVerificationCode(subject, body)).toBe('482913');
    expect(containsSensitiveVerificationContent('請確認你的電子郵件', '你的確認碼是 482913')).toBe(true);
  });

  it('leaves promo codes and prose without a code alone', () => {
    expect(containsSensitiveVerificationContent('Weekly sale', 'Use code SAVE20 at checkout'))
      .toBe(false);
    expect(containsSensitiveVerificationContent('Update', 'The code below is where the bug hides'))
      .toBe(false);
    expect(containsSensitiveVerificationContent('Release notes', 'Our code is public now'))
      .toBe(false);
  });

  it('reads a code written before its label', () => {
    // Zoom writes "322435 是你的 Zoom 验证码"; the label-first patterns then
    // latched onto whatever number appeared next in the body.
    const body = '验证你的电子邮件\n请在接下来的 10 分钟内输入此代码以进行注册： 322435';
    expect(extractVerificationCode('322435是你的Zoom验证码', body)).toBe('322435');
    expect(extractVerificationCode('892391 is your X verification code', 'Confirm your email address'))
      .toBe('892391');
  });

  it('ignores numbers inside links and image paths', () => {
    // The forwarded Zoom mail carried .../l/84442/... and .../2020-05-20/... ;
    // both used to outrank the real code.
    const body = [
      '[Zoom Logo] <https://zoom.us/l/84442/2020-05-20/blf6y3/logo.png>',
      '验证你的电子邮件',
      '请在接下来的10分钟内输入此代码以进行注册： 322435',
    ].join('\n');
    expect(extractVerificationCode('转发: 322435是你的Zoom验证码', body)).toBe('322435');
  });

  it('does not mistake a date near the label for the code', () => {
    expect(extractVerificationCode('验证码', '您的验证码已发送\n有效期至 2026-11-05\n083897'))
      .toBe('083897');
  });

  it('prefers the code in the subject over other numbers in the body', () => {
    expect(extractVerificationCode('322435是你的Zoom验证码', '订单号 884422，请在 10 分钟内使用'))
      .toBe('322435');
  });

  it('picks the candidate the message repeats', () => {
    expect(extractVerificationCode('登录验证', '您的验证码已发送。882211 请在页面输入 882211 完成登录。'))
      .toBe('882211');
  });

  it('joins a code split into two equal groups', () => {
    expect(extractVerificationCode('Your verification code', 'Your verification code is 613 254'))
      .toBe('613254');
    expect(extractVerificationCode('验证码', '验证码是 4210-9987')).toBe('42109987');
  });

  it('does not join a phone number or an order fragment', () => {
    // 3-4-4 is a phone grouping and "010 1234" is not two equal groups.
    expect(extractVerificationCode('验证码邮件', '电话 138 0013 8000')).toBeUndefined();
    expect(extractVerificationCode('验证码邮件', '订单 010 1234 已发货')).toBeUndefined();
  });

  it('takes the only code-shaped value when the mail has nothing else', () => {
    // The mail is already known to be a code mail; one candidate with some
    // signal is the answer even without a label beside it.
    expect(extractVerificationCode('验证码', '请在页面输入 613 254 完成登录')).toBe('613254');
    expect(extractVerificationCodeCandidates('验证码', '请在页面输入 613 254 完成登录'))
      .toEqual([{ value: '613254', score: 25 }]);
  });

  it('leaves unrelated numbers alone when nothing marks them as a code', () => {
    // The mail is a code mail, but this number is an order reference.
    expect(extractVerificationCode('验证码邮件', '订单 123456 已发货，验证码另行发送'))
      .toBeUndefined();
  });

  it('ignores a keyword embedded in base64 image data', () => {
    // The real false positive: a ChatGPT marketing mail whose inline image data
    // contained "otp" between alphanumeric characters. It was flagged as a code
    // mail, so its subject, body, and summary were all hidden from the user.
    const body = [
      '分享一张穿搭照片，查找相似单品。',
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJIzMotpvAAAAAElFTkSuQmCC',
    ].join('\n');
    expect(isSensitiveVerificationMessage({ subject: '根据照片匹配风格', body })).toBe(false);
    expect(extractVerificationCode('根据照片匹配风格', body)).toBeUndefined();
  });

  it('ignores a keyword embedded in a token or URL', () => {
    expect(containsSensitiveVerificationContent('Weekly picks', 'https://e.example.com/c?token=9otp8x')).toBe(false);
    expect(containsSensitiveVerificationContent('Weekly picks', 'iVBORw0KGgoAAAANSUhE/otp/AAAA')).toBe(false);
  });
});

describe('sign-in and reset links', () => {
  const token = 'https://medium.com/m/callback/email?token=0123456789abcdefABCDEF_-xyz&operation=login';
  it('recognises a link mail by its subject and a token-bearing link', () => {
    expect(containsSignInLink('Sign in to Medium', `Click to sign in: ${token}`)).toBe(true);
    expect(containsSignInLink('[GitHub] Please reset your password', 'https://github.com/password_reset/AbCdEf0123456789AbCdEf0123')).toBe(true);
    expect(containsSignInLink('重置密码', '点击 https://example.cn/reset?t=ABCDEFGHIJKLMNOPQRSTUVWXYZ0123 完成')).toBe(true);
  });

  it('leaves alerts and newsletters that merely mention signing in alone', () => {
    expect(containsSignInLink('Your Apple ID was used to sign in to iCloud', `If this was not you: ${token}`)).toBe(false);
    expect(containsSignInLink('New sign-in to your account', `Review: ${token}`)).toBe(false);
    expect(containsSignInLink('Weekly newsletter', `Sign in to read more: ${token}`)).toBe(false);
    expect(containsSignInLink('Sign in to Medium', 'Read https://medium.com/about')).toBe(false);
  });

  it('recognises the common reset and sign-in formats', () => {
    const cases: Array<[string, string]> = [
      ['Reset password instructions', 'https://gitlab.example.com/users/password/edit?reset_password_token=sPd3Kq9xYzAbCdEf1234'],
      ['Reset your Dropbox password', 'https://www.dropbox.com/forgot_finish?t=AAB3xYz9876543210QwErTy'],
      ['Forgot your password?', 'https://app.example.com/password/reset/3f9a2c7e1b5d4a8c9e0f1a2b'],
      ['Login to Acme', 'https://acme.io/login?token=Zx9Yw8Vu7Ts6Rq5Po4Nm'],
      ['Sign into Acme', 'https://acme.io/magic?code=Zx9Yw8Vu7Ts6Rq5Po4Nm'],
      ['Fwd: [Medium] Sign in to Medium', token],
      ['【网易】密码找回', 'https://reg.163.com/reset?ticket=8a7b6c5d4e3f2a1b0c9d8e7f'],
      ['重置您的密码', 'https://example.cn/password/reset/9f8e7d6c5b4a3210fedcba98'],
      ['密碼重設通知', 'https://example.tw/reset?token=9f8e7d6c5b4a3210fedcba98'],
      ['Reset your password', 'https://example.com/reset/MQ/bk3n2c-6d1e1d5f8c9a0b3c2d1e/'],
    ];
    for (const [subject, body] of cases) expect(containsSignInLink(subject, body), subject).toBe(true);
  });

  it('leaves replies, notifications, confirmations and slugs alone', () => {
    const cases: Array<[string, string]> = [
      ['Re: [acme/web] Fix password reset email template (PR #812)', 'https://github.com/notifications/unsubscribe-auth/AAB3XYZ0123456789ABCDEFGHIJKLMN'],
      ['[acme/web] Fix password reset email template (PR #812)', 'https://github.com/acme/web/pull/812#pullrequestreview-1234567890123'],
      ['Re: Password reset flow — need your sign-off by Friday', 'https://docs.google.com/document/d/1aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789abcdefgh/edit'],
      ['Password reset successful', 'https://u123.ct.sendgrid.net/ls/click?upn=aBcD1234EfGh5678IjKl9012MnOp'],
      ['Your password reset was successful', 'https://support.example.com/account-security-recovery-help'],
      ['Sign in to view your October statement', 'https://bank.example.com/statements?qs=0123456789abcdef0123456789abcdef01234567'],
      ['Log in to see your 5 new notifications', 'https://social.example.com/notifications?ref=email_digest_notifications_weekly'],
      ['Log in to claim your 20% welcome discount', 'https://shop.us1.list-manage.com/track/click?u=abc123def456abc123def456&id=0123456789'],
      ['您已成功重置密码', 'https://help.example.cn/articles/account-security-center-guide'],
      ['Product update: password reset is now easier', 'https://example.com/password-reset-improvements-announcement'],
      ['Reset your password', 'Unsubscribe: https://news.example.com/unsubscribe?token=0123456789abcdefABCDEF'],
    ];
    for (const [subject, body] of cases) expect(containsSignInLink(subject, body), subject).toBe(false);
  });

  it('finds the token in base64url, behind link wrappers and inside app fragments', () => {
    const cases: Array<[string, string]> = [
      ['Reset password instructions', 'https://gitlab.example.com/users/password/edit?reset_password_token=J8CWo_-2oUsZhRNgQyAL'],
      ['Reset your password', 'https://nam12.safelinks.protection.outlook.com/?url=https%3A%2F%2Fapp.example.com%2Freset-password%3Ftoken%3DZx9Yw8Vu7Ts6Rq5Po4Nm&data=05%7C01'],
      ['Reset your password', 'https://abc.r.us-east-1.awstrack.me/L0/https:%2F%2Fexample.com%2Freset%3Ftoken=Zx9Yw8Vu7Ts6Rq5Po4Nm/1/0100018b-abc/xyz='],
      ['重置您的密码', 'https://admin.example.cn/#/reset-password?token=9f8e7d6c5b4a3210fedcba9876543210'],
      ['Reset your password', 'https://app.netlify.com/#recovery_token=Zx9Yw8Vu7Ts6Rq5Po4Nm'],
      ['Reset your password', 'https://app.example.com/password_resets/J8CWo_-2oUsZhRNgQyAL/edit'],
    ];
    for (const [subject, body] of cases) expect(containsSignInLink(subject, body), body).toBe(true);
  });

  it('accepts hex tokens and looks past short ids to the token', () => {
    const cases: Array<[string, string]> = [
      ['Reset your password', 'https://app.example.com/reset?token=2fd4e1c67a2d28fced849ee1bb76e7391b93eb12'],
      ['Reset your password', 'https://app.example.com/password/reset/2fd4e1c67a2d28fced849ee1bb76e7391b93eb12'],
      ['Reset your password at Example', 'https://example.com/user/reset/42/1793683768/Hk3dR9sQ2mZpXy7Lw0vT5nB8aEcFgJ1u/login'],
    ];
    for (const [subject, body] of cases) expect(containsSignInLink(subject, body), body).toBe(true);
  });

  it('leaves wiki pages, docs slugs and plain anchors alone', () => {
    const cases: Array<[string, string]> = [
      ['Password reset flow is documented now', 'https://github.com/acme/auth/wiki/Password-Reset-Flow'],
      ['Password reset help', 'https://help.acme.com/login/how-to-set-up-2fa-on-your-account'],
      ['Password reset for API clients', 'https://docs.acme.dev/auth/oauth2-client-credentials'],
      ['Reset your password: read this first', 'https://en.wikipedia.org/wiki/Password#Password_cracking'],
      ['Login link problems', 'https://wiki.example.com/wiki/Login#Troubleshooting_Login_Errors'],
      ['Password reset fix is merged', 'https://bitbucket.org/acme/auth/src/9f2c4e1a7b3d5f6081a2b3c4d5e6f7a8b9c0d1e2/README.md'],
    ];
    for (const [subject, body] of cases) expect(containsSignInLink(subject, body), body).toBe(false);
  });

  it('does not take a commit hash or a storage signature for a sign-in token', () => {
    const cases: Array<[string, string]> = [
      ['Password reset fix is merged', 'https://github.com/acme/auth/commit/9f2c4e1a7b3d5f6081a2b3c4d5e6f7a8b9c0d1e2'],
      ['Password reset fix is merged', 'https://gitlab.com/acme/login/-/blob/9f2c4e1a7b3d5f6081a2b3c4d5e6f7a8b9c0d1e2/README.md'],
      ['Password reset policy update (Q4)', 'https://acme.blob.core.windows.net/docs/policy.pdf?sv=2022-11-02&sig=Zx9Yw8Vu7Ts6Rq5Po4NmAbCdEf%3D'],
      ['Reset your password', 'https://blog.example.com/2026-year-in-review-and-what-comes-next'],
    ];
    for (const [subject, body] of cases) expect(containsSignInLink(subject, body), body).toBe(false);
  });

  it('prefers the code when a message carries both, and hides a link mail like a code mail', () => {
    expect(sensitiveKindOf('Your verification code is 123456', `or use ${token}`)).toBe('code');
    expect(sensitiveKindOf('Sign in to Medium', token)).toBe('link');
    expect(messageSnippet(makeMessage({ subject: 'Sign in to Medium', body: `Click: ${token}` }))).toBe('登录链接邮件（正文已隐藏）');
  });
});

describe('how the HTML sets a code or a button apart', () => {
  const block = (style: string, code: string) => `<table><tr><td style="${style}">${code}</td></tr></table>`;

  it('finds the one code set large, spaced, bold or monospaced in a block of its own', () => {
    expect(structureOf(block('font-size:32px;letter-spacing:8px;font-weight:bold', '482913'))).toEqual({ emphasizedCode: '482913' });
    expect(structureOf(block("font-family:'Courier New',monospace", 'KQ48MZ'))).toEqual({ emphasizedCode: 'KQ48MZ' });
    expect(structureOf(block('background:#f3f3f5;border-radius:8px;padding:12px', '482 913'))).toEqual({ emphasizedCode: '482913' });
    expect(structureOf('<p>Your code: <b>482913</b></p>')).toEqual({ emphasizedCode: '482913' });
  });

  it('leaves alone a code the HTML does not set apart, one inside a link, and two that are', () => {
    expect(structureOf(block('', '482913'))).toEqual({});
    expect(structureOf('<a href="https://example.com" style="font-size:32px"><span>482913</span></a>')).toEqual({});
    expect(structureOf(`${block('font-size:32px', '482913')}${block('font-size:32px', '083897')}`)).toEqual({});
    // An order number in bold is not enough on its own: nothing else marks it as a code.
    expect(structureOf('<p>Order <b>#482913</b></p>')).toEqual({});
  });

  it('finds the one link drawn as a button, and refuses two', () => {
    const button = '<a href="https://example.com/verify/abc" style="background:#4338ca;border-radius:8px;padding:12px 24px;display:inline-block">Confirm email</a>';
    expect(structureOf(`<p>Hi</p>${button}`)).toEqual({ primaryButton: 'https://example.com/verify/abc' });
    expect(structureOf(`${button}<a class="btn" href="https://example.com/2">Second</a>`)).toEqual({});
    expect(structureOf('<a href="https://example.com/unsubscribe?x=1" style="background:#eee;border-radius:4px">Unsubscribe</a>')).toEqual({});
  });
});

describe('a forwarded text message is not a code in its subject', () => {
  // Google Voice forwards an SMS as mail whose subject names the sender's
  // number: "收到来自 (888) 823-4502 的新短信". The last group of that number
  // used to outscore the real code in the body.
  const subject = '收到来自 (888) 823-4502 的新短信';
  const body = '<https://voice.google.com> [Lark]Use 123827 as your verification code, valid for 10 minutes.';

  it('reads the code the body announces, not the phone number in the subject', () => {
    expect(extractVerificationCode(subject, body)).toBe('123827');
  });

  it('finds nothing when the subject phone number is the only digit group', () => {
    // A code mail by its words (the gate opens), but the only digits anywhere
    // are the sender's number in the subject.
    expect(extractVerificationCode(subject, 'Your verification code expired earlier today.')).toBeUndefined();
  });

  it('still takes a real code shown in a subject', () => {
    expect(extractVerificationCode('482913 is your Instagram code', 'hello')).toBe('482913');
  });
});

describe('recognise, with why', () => {
  it('names the word that opened the gate and the label that scored the code', () => {
    const found = recognise('Your GitHub code', 'Your verification code is 482913. It expires in 10 minutes.');
    expect(found.kind).toBe('code');
    expect(found.code).toBe('482913');
    expect(found.evidence.map((entry) => entry.rule)).toEqual(expect.arrayContaining(['codeWord', 'label', 'expiry']));
    expect(found.evidence.find((entry) => entry.rule === 'label')?.detail).toBe('verification code');
  });

  it('says when the best candidate was under the threshold, and says nothing when there is nothing', () => {
    const under = recognise('Your verification code', 'We could not show it; see 2026 for details, $482913 was charged.');
    expect(under.kind).toBe('code');
    expect(under.code).toBeUndefined();
    expect(under.evidence.some((entry) => entry.rule === 'belowThreshold')).toBe(true);
    expect(recognise('Lunch tomorrow?', 'See you at noon.').evidence).toEqual([{ rule: 'nothing' }]);
  });

  it('takes the code from the OTP-Token header above all', () => {
    expect(recognise('Hello', 'Nothing here', { otpToken: ' 482913 ' })).toMatchObject({ kind: 'code', code: '482913', evidence: [{ rule: 'otpToken' }] });
  });

  it('falls back on how the HTML sets the code apart, once the words have made it a code mail', () => {
    const structure = structureOf('<td style="font-size:32px;letter-spacing:6px">482913</td>');
    const found = recognise('Your verification code', 'Enter it in the app to finish.', { structure });
    expect(found.kind).toBe('code');
    expect(found.code).toBe('482913');
    expect(found.evidence.at(-1)).toEqual({ rule: 'structure', detail: '482913' });
    // Not a code mail by its words, and the HTML alone does not make it one.
    expect(recognise('Your order', 'Thanks.', { structure }).kind).toBeUndefined();
  });

  it('falls back on the one button, once the subject has offered a link', () => {
    const structure = structureOf('<a href="https://example.com/reset/abc" style="background:#4338ca;border-radius:8px;padding:12px">Reset password</a>');
    // The link carries no token a shape would know: only the subject's offer and the one button say what it is.
    const found = recognise('Reset your password', 'Open the button to set a new one.', { structure });
    expect(found.kind).toBe('link');
    expect(found.link).toBe('https://example.com/reset/abc');
    expect(found.evidence.map((entry) => entry.rule)).toEqual(['linkSubject', 'structure']);
    // A reply's subject is read past, and nothing is offered.
    expect(recognise('Re: Reset your password', 'Open the button.', { structure }).kind).toBeUndefined();
  });

  it('names where a link carries its token', () => {
    const found = recognise('Sign in to Medium', 'https://medium.com/m/callback/a1b2c3d4e5f60718293a4b5c6d7e8f90');
    expect(found.kind).toBe('link');
    expect(found.evidence.map((entry) => entry.rule)).toEqual(['linkSubject', 'tokenPath']);
  });
});

