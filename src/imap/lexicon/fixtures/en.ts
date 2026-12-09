import type { Fixture } from '../types.js';

/** Sample mail in English, from the cases that shaped the recogniser. Codes and addresses are made up. */
export const en: Fixture[] = [
  {
    name: 'GitHub: the code beside its label',
    subject: 'Your GitHub code',
    text: 'Your verification code is 482913. It expires in 10 minutes.',
    kind: 'code',
    code: '482913',
  },
  {
    name: 'BCPoker: a code announced below the fold, never called one',
    subject: 'Verify your account',
    text: 'VERIFY YOUR ACCOUNT\nUse the code below to complete your registration: 083897\nFor your security, do not share this code with anyone.',
    kind: 'code',
    code: '083897',
  },
  {
    name: 'Instagram: the code before its label, in the subject',
    subject: '482913 is your Instagram code',
    text: 'Confirm your email address\nEnter the code in the app to finish signing in.',
    kind: 'code',
    code: '482913',
  },
  {
    name: 'Medium: a magic link',
    subject: 'Sign in to Medium',
    text: 'Click to sign in:\nhttps://medium.com/m/callback/a1b2c3d4e5f60718293a4b5c6d7e8f90\nThis link expires in 15 minutes.',
    kind: 'link',
    link: true,
  },
  {
    name: 'Dropbox: a password reset',
    subject: 'Reset your Dropbox password',
    text: 'Reset your password\nhttps://www.dropbox.com/reset?uid=48291301&token=Zx9Qm2Lp7Rt4Wn8K',
    kind: 'link',
    link: true,
  },
  {
    name: 'A reset that already happened is not a link',
    subject: 'Your password was reset successfully',
    text: 'Your password was changed on 12 December. If this was not you, contact support.',
    kind: undefined,
  },
  {
    name: 'A promo code is no secret',
    subject: 'Weekly sale',
    text: 'Use code SAVE20 at checkout for 20% off.',
    kind: undefined,
  },
];
