/**
 * What an agent may do, and how far.
 *
 * mailsift is run by agents and supervised by its owner. Everything an agent
 * can change is one of the grants below, and each grant stands on one of three
 * rungs:
 *
 * - `off`: refused.
 * - `ask`: not done. What the agent wanted is kept as a proposal, and the
 *   owner carries it out with one tap, or does not.
 * - `on`: it stands.
 *
 * Reading needs no grant: a token that is still good reads the mail, which is
 * what an agent is for. The one thing reading leaves out is `codes`.
 *
 * Nothing here reaches the leash. Who the agents are, what each is granted and
 * the owner's password are the owner's alone, whatever is granted: an owner
 * corrects an agent by moving a grant down a rung, and an agent that could
 * move it back would not have been corrected.
 */

export const GRANTS = ['triage', 'organize', 'delete', 'send', 'escalate', 'rules', 'settings', 'codes'] as const;
export type Grant = (typeof GRANTS)[number];

export const MODES = ['off', 'ask', 'on'] as const;
export type Mode = (typeof MODES)[number];

export type Grants = Partial<Record<Grant, Mode>>;

/** What each grant lets an agent do, for the page, the catalogue and `whoami`. */
export const GRANT_WORDS: Record<Grant, { en: string; zh: string }> = {
  triage: {
    en: 'Work the queue: take a message, settle it or put it back, put it off until later, correct a judgement.',
    zh: '处理队列：接手邮件、标记处理完或放回、稍后提醒、纠正判断。',
  },
  organize: {
    en: 'Tidy the mailbox, reversibly: read and unread, star, archive, move, back to the inbox.',
    zh: '整理邮箱（可撤回）：已读未读、加星、归档、移动、放回收件箱。',
  },
  delete: {
    en: 'Bin a message, or mark it as spam or not spam.',
    zh: '删除邮件，或标记为垃圾邮件、非垃圾邮件。',
  },
  send: {
    en: 'Send mail in your name: answer, forward, write a new one, and change a mailbox\'s signature.',
    zh: '以你的名义发信：回复、转发、写新邮件，以及修改邮箱签名。',
  },
  escalate: {
    en: 'Hand a message to you: you are told at once, with its reason.',
    zh: '把邮件转交给你：你会立刻收到通知和它给出的理由。',
  },
  rules: {
    en: 'Change the rules that decide mail without a model: senders always or never important, keywords, what the model is told about you.',
    zh: '修改不经模型的判断规则：始终重要或从不重要的发件人、关键词、告诉模型的个人背景。',
  },
  settings: {
    en: 'Change settings: mailboxes, notifications, the model, devices. Never the agents, their grants or your password.',
    zh: '修改设置：邮箱、通知、模型、设备。不包括智能体及其授权，也不包括你的密码。',
  },
  codes: {
    en: 'See verification codes and sign-in links in what it reads.',
    zh: '在读到的内容里看到验证码和登录链接。',
  },
};

/**
 * A role is a way of writing grants, said once when an agent is made. The
 * agent keeps the grants and no role: the owner moves each of them afterwards.
 */
export const ROLES = {
  /** Runs the mailbox: everything about mail stands. Settings and codes stay with the owner. */
  operator: { triage: 'on', organize: 'on', delete: 'on', send: 'on', escalate: 'on', rules: 'on' },
  /** Keeps the queue and tidies; asks before anything leaves the mailbox or changes how mail is judged. */
  assistant: { triage: 'on', organize: 'on', escalate: 'on', delete: 'ask', send: 'ask', rules: 'ask' },
  /** On trial: nothing it does stands until the owner says so. */
  apprentice: { triage: 'ask', organize: 'ask', delete: 'ask', send: 'ask', escalate: 'ask', rules: 'ask' },
  /** Reads, and proposes. */
  observer: {},
} as const satisfies Record<string, Grants>;

export type Role = keyof typeof ROLES;
export const ROLE_NAMES = Object.keys(ROLES) as Role[];
/** What an agent is made as when nobody says: useful at once, and asks before it speaks for the owner. */
export const DEFAULT_ROLE: Role = 'assistant';

export function isGrant(value: unknown): value is Grant {
  return typeof value === 'string' && (GRANTS as readonly string[]).includes(value);
}

export function isMode(value: unknown): value is Mode {
  return typeof value === 'string' && (MODES as readonly string[]).includes(value);
}

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && Object.hasOwn(ROLES, value);
}

/**
 * Grants as they are kept: only known names, only known rungs, and `off` left
 * out, since whatever is not written is off. `codes` has no middle rung: there
 * is nothing to carry out later about having seen a code, so asking is off.
 */
export function normalizeGrants(raw: unknown): Grants {
  const out: Grants = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [name, mode] of Object.entries(raw as Record<string, unknown>)) {
    if (!isGrant(name) || !isMode(mode) || mode === 'off') continue;
    if (name === 'codes' && mode === 'ask') continue;
    out[name] = mode;
  }
  return out;
}

/** Every grant with its rung, the ones not written included. */
export function everyGrant(grants: Grants): Record<Grant, Mode> {
  return Object.fromEntries(GRANTS.map((grant) => [grant, grants[grant] ?? 'off'])) as Record<Grant, Mode>;
}

export function modeOf(grants: Grants, grant: Grant): Mode {
  return grants[grant] ?? 'off';
}

/** The role whose grants these are, when they are exactly one's; otherwise they are the owner's own mix. */
export function roleOf(grants: Grants): Role | 'custom' {
  const mine = JSON.stringify(everyGrant(normalizeGrants(grants)));
  for (const role of ROLE_NAMES) {
    if (JSON.stringify(everyGrant(ROLES[role])) === mine) return role;
  }
  return 'custom';
}

/** Everything on: what the owner has, and what no agent is made with. */
export const ALL_ON: Record<Grant, Mode> = Object.fromEntries(GRANTS.map((grant) => [grant, 'on'])) as Record<Grant, Mode>;
