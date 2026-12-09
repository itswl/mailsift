import type { Fixture } from '../types.js';

/** Sample mail in Chinese, Simplified and Traditional, with the words each place uses. Codes and addresses are made up. */
export const zh: Fixture[] = [
  {
    name: 'Meta：繁体，只說「確認碼」',
    subject: '確認你的新 Meta 帳戶的電郵地址',
    text: '請輸入以下確認碼，為你的新 Meta 帳戶確認電郵地址。\n確認碼 482913\n如果你沒有索取確認碼，可以略過此訊息。\n© Meta. Meta Platforms, Inc., Attention: Community Support, 1 Meta Way, Menlo Park, CA 94025',
    kind: 'code',
    code: '482913',
  },
  {
    name: '全角数字的验证码',
    subject: '【示例】登录验证',
    text: '您的验证码是 ３９２８１７，5 分钟内有效，请勿泄露。',
    kind: 'code',
    code: '392817',
  },
  {
    name: 'Zoom：码在标签前',
    subject: '322435是你的Zoom验证码',
    text: '验证你的电子邮件\n请在接下来的 10 分钟内输入此代码以进行注册： 322435',
    kind: 'code',
    code: '322435',
  },
  {
    name: '台湾：重設密碼連結',
    subject: '重設你的密碼',
    text: '請點擊以下連結重設密碼：\nhttps://accounts.example.com/reset/3f9a1c0e7b2d4e6f8a0b1c2d3e4f5a6b\n此連結將在 30 分鐘後失效。',
    kind: 'link',
    link: true,
  },
  {
    name: '安全警报：提到登入，但不是让人点的链接',
    subject: '新的登入活動',
    text: '我們偵測到你的帳戶有新的登入活動。如不是你本人，請到 https://accounts.example.com/activity/review 檢查。',
    kind: undefined,
  },
  {
    name: '优惠码：不是验证码',
    subject: '您的专属优惠码',
    text: '结账时输入优惠码 SAVE20，立享 8 折。',
    kind: undefined,
  },
];
