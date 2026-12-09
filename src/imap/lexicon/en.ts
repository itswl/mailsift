import type { Lexicon } from './types.js';

/** English, which services the world over write in whatever their own language is. */
export const en: Lexicon = {
  lang: 'en',
  codeWords: [
    'verification code', 'verify code', 'one-time password', 'one time password',
    'one-time code', 'one time code', 'authentication code', 'authorization code', 'auth code',
    'security code', 'sign-in code', 'sign in code', 'log-in code', 'log in code',
    'login code', 'passcode', 'confirmation code', 'code to sign in', 'code to log in',
    'code to verify', 'code for sign-in', 'code for login', 'otp',
  ],
  subjectCode: /\b(?:codes?|passcodes?|otp|pins?|2fa|mfa|one[- ]time (?:code|password|passcode|pin))\b/i,
  subjectWithCode: /^[a-z0-9]{4,10}\s+is your [^\n:]{0,40}\bcode\b/i,
  subjectNotCode: /\b(?:code reviews?|source code|code of conduct|qr codes?|(?:zip|postal|promo|promotion(?:al)?|discount|coupon|referral|gift|voucher|tracking|country|area|error|status|dress) codes?)\b/gi,
  strongLabels: [
    'verification code', 'verify code', 'verification_code', 'verificationcode',
    'one-time code', 'one time code', 'one-time password', 'one time password',
    'authentication code', 'authorization code', 'security code', 'sign-in code',
    'sign in code', 'log-in code', 'log in code', 'login code', 'confirmation code',
    'code challenge', 'passcode', 'otp',
  ],
  weakLabels: ['code', 'pin', 'password'],
  announcement: /\b(?:use|enter|type|input)\s+(?:this|the|following)\s+code\b|\bcode\s+(?:below|above)\b/i,
  expiry: /expir|\bminutes?\b|\bmins?\b|\bhours?\b/i,
  lifetime: { pattern: /\b(?<n>\d{1,3})\s*(?<unit>minutes?|mins?|hours?|hrs?|days?)\b/i, units: { minute: 1, minutes: 1, min: 1, mins: 1, hour: 60, hours: 60, hr: 60, hrs: 60, day: 1440, days: 1440 } },
  subjectLink: /\b(?:sign|log)[\s-]?in\s+link\b|\bmagic\s+link\b|\breset\s+(?:your\s+)?(?:[\w'’-]+\s+){0,3}password\b|\bpassword\s+reset\b|\bforgot\s+(?:your\s+)?password\b|^(?:sign|log)[\s-]?in\s*to\b/i,
  subjectNotLink: /^\s*(?:re|aw)\s*:|\[[\w.-]+\/[\w.-]+\]|\b(?:successful(?:ly)?|succeeded|(?:has|have) been (?:reset|changed|updated)|was (?:reset|changed|updated))\b/i,
};
