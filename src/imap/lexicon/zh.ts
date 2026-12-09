import type { Lexicon } from './types.js';

/**
 * Chinese, written Simplified: Traditional mail is made Simplified before it
 * is read, so one list serves both. What differs in word, not in character
 * (登入 for 登录 in Taiwan, 身分 for 身份), is written both ways.
 */
export const zh: Lexicon = {
  lang: 'zh',
  codeWords: ['验证码', '动态密码', '一次性密码', '身份验证码', '身分验证码', '安全码', '登录码', '校验码', '认证码', '确认码'],
  subjectCode: /验证码|校验码|动态码|动态密码|安全码|登录码|确认码|授权码/i,
  subjectWithCode: /^[0-9a-z]{4,10}\s*(?:是|为)(?:您的?|你的?)[^，,:：]{0,20}(?:验证码|动态码|登录码|确认码|安全码)/i,
  subjectNotCode: /优惠码|折扣码|取件码/gi,
  strongLabels: ['验证码', '动态密码', '一次性密码', '身份验证码', '安全码', '登录码', '校验码', '认证码', '确认码'],
  weakLabels: ['验证', '代码'],
  announcement: /请(?:在[^，。]{0,12}内)?(?:输入|使用|复制)(?:以下|下方|下列|此|该)(?:验证码|代码|确认码|动态码)/i,
  expiry: /有效|分钟内|小时内|小时后|过期|失效/i,
  lifetime: { pattern: /(?<n>\d{1,3})\s*(?<unit>分钟|小时|天)/, units: { 分钟: 1, 小时: 60, 天: 1440 } },
  subjectLink: /(?:重置|重设|找回|忘记)(?:您的|你的)?(?:登录)?密码|密码(?:重置|重设|找回)|登录链接/i,
  subjectNotLink: /^\s*(?:回复|答复)\s*:|成功|已重置|已重设|已修改|已更改/i,
};
