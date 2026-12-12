/** Convert an IMAP envelope into a structured MailMessage without throwing. */
import { createHash } from 'node:crypto';
import { envFlag } from '../env.js';
import type { MessageStructureObject } from 'imapflow';
import { simpleParser } from 'mailparser';
import { cleanBody, normalizeWhitespace } from './body.js';
import { ANNOUNCEMENT, CODE_WORDS, EXPIRY, LEXICONS, LIFETIMES, NOT_A_CODE, STRONG_LABELS, SUBJECT_CODE, SUBJECT_NOT_LINK, SUBJECT_WITH_CODE, WEAK_LABELS, forMatching } from './lexicon/index.js';

export const SNIPPET_CHARS = 400;
export const MAX_ATTACHMENT_MANIFEST_ITEMS = 100;

export interface AttachmentInfo {
  /** IMAP BODYSTRUCTURE part number used for an on-demand read. */
  partId: string;
  filename?: string;
  contentType: string;
  /** Reported MIME part size in bytes; the downloaded size can differ slightly. */
  sizeBytes?: number;
  transferEncoding?: string;
  inline: boolean;
  contentId?: string;
  /** Metadata-only caution codes; these do not indicate that a file is malware. */
  safetyWarnings?: AttachmentSafetyWarningCode[];
}

export const ATTACHMENT_SAFETY_WARNING_CODES = [
  'executable_or_installer',
  'script_or_shortcut',
  'macro_enabled_document',
  'active_content',
  'archive_not_scanned',
] as const;
export type AttachmentSafetyWarningCode = (typeof ATTACHMENT_SAFETY_WARNING_CODES)[number];

export interface AttachmentManifest {
  items: AttachmentInfo[];
  truncated: boolean;
}

export interface TextBodyPart {
  partId: string;
  contentType: 'text/plain' | 'text/html' | 'text/x-amp-html';
}

export interface MailMessage {
  account: string;
  accountLabel: string;
  provider: string;
  folder: string;
  inSpam: boolean;
  uid: number;
  /** The folder's UIDVALIDITY that `uid` belongs to, when the message was read from a mailbox. */
  uidValidity?: string;
  messageId: string;
  /** Stable conversation key from In-Reply-To, or the message itself when absent. */
  threadKey?: string;
  subject: string;
  fromAddr: string;
  fromName: string;
  /** The code in the OTP-Token header (draft-goto-otp-token), when the sender set it: a code by its own word, whatever the body says. */
  otpToken?: string;
  /** How the HTML body sets its code or its button apart, when it does (structureOf): the fallback when the words were lacking. */
  structure?: MessageStructure;
  toAddrs: string[];
  date: string;
  body: string;
  hasAttachments: boolean;
  /** Lightweight MIME metadata only. File contents are fetched separately. */
  attachmentManifest?: AttachmentManifest;
  listUnsubscribe: boolean;
  /** Synthetic messages (digest and health alerts) use this to select rendering. */
  extra?: Record<string, unknown>;
}

const MIME_TYPE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;
const BODY_TEXT_TYPES = new Set(['text/plain', 'text/html', 'text/x-amp-html']);
export const EXECUTABLE_EXTENSIONS = new Set([
  'app', 'apk', 'com', 'cpl', 'deb', 'dmg', 'dll', 'exe', 'jar', 'msi', 'msp', 'pkg', 'rpm', 'scr', 'sys',
]);
const EXECUTABLE_MIME_TYPES = new Set([
  'application/vnd.microsoft.portable-executable', 'application/x-dosexec', 'application/x-elf',
  'application/x-executable', 'application/x-mach-binary', 'application/x-msdownload',
  'application/x-msdos-program',
]);
export const SCRIPT_EXTENSIONS = new Set([
  'bash', 'bat', 'cmd', 'command', 'hta', 'js', 'jse', 'lnk', 'ps1', 'psm1', 'sh', 'url', 'vbe', 'vbs',
  'wsf', 'wsh', 'zsh',
]);
export const MACRO_EXTENSIONS = new Set(['docm', 'dotm', 'ppsm', 'pptm', 'potm', 'xlam', 'xlsm', 'xltm']);
const MACRO_MIME_TYPES = new Set([
  'application/vnd.ms-excel.addin.macroenabled.12',
  'application/vnd.ms-excel.sheet.macroenabled.12',
  'application/vnd.ms-powerpoint.presentation.macroenabled.12',
  'application/vnd.ms-powerpoint.slideshow.macroenabled.12',
  'application/vnd.ms-word.document.macroenabled.12',
]);
export const ACTIVE_CONTENT_EXTENSIONS = new Set(['htm', 'html', 'mht', 'mhtml', 'svg', 'xhtml']);
const ACTIVE_CONTENT_MIME_TYPES = new Set(['application/xhtml+xml', 'image/svg+xml', 'text/html']);
const ARCHIVE_EXTENSIONS = new Set(['7z', 'bz2', 'gz', 'iso', 'img', 'rar', 'tar', 'tgz', 'xz', 'zip']);
const ARCHIVE_MIME_TYPES = new Set([
  'application/gzip', 'application/vnd.rar', 'application/x-7z-compressed', 'application/x-bzip2',
  'application/x-iso9660-image', 'application/x-rar-compressed', 'application/x-tar', 'application/zip',
]);

/** Identify file types that merit care without opening or scanning file contents. */
export function attachmentSafetyWarnings(
  attachment: { filename?: string | undefined; contentType: string },
): AttachmentSafetyWarningCode[] {
  const filename = attachment.filename?.trim().split(/[\\/]/).at(-1)?.toLowerCase() ?? '';
  const extension = filename.includes('.') ? filename.slice(filename.lastIndexOf('.') + 1) : '';
  const contentType = attachment.contentType.trim().toLowerCase().split(';', 1)[0] ?? '';
  const warnings: AttachmentSafetyWarningCode[] = [];

  if (EXECUTABLE_EXTENSIONS.has(extension) || EXECUTABLE_MIME_TYPES.has(contentType)) {
    warnings.push('executable_or_installer');
  }
  if (SCRIPT_EXTENSIONS.has(extension)) warnings.push('script_or_shortcut');
  if (MACRO_EXTENSIONS.has(extension) || MACRO_MIME_TYPES.has(contentType)) {
    warnings.push('macro_enabled_document');
  }
  if (ACTIVE_CONTENT_EXTENSIONS.has(extension) || ACTIVE_CONTENT_MIME_TYPES.has(contentType)) {
    warnings.push('active_content');
  }
  if (ARCHIVE_EXTENSIONS.has(extension) || ARCHIVE_MIME_TYPES.has(contentType)) {
    warnings.push('archive_not_scanned');
  }

  return warnings;
}

/**
 * Build a bounded, lightweight manifest from IMAP BODYSTRUCTURE.
 *
 * It includes ordinary attachments and inline MIME parts such as CID images,
 * while leaving the plain and HTML message bodies out of the download list.
 */
export function extractAttachmentManifest(
  structure: MessageStructureObject | undefined,
): AttachmentManifest {
  const items: AttachmentInfo[] = [];
  let truncated = false;

  const add = (node: MessageStructureObject, partId: string, inline: boolean): void => {
    if (!/^\d+(?:\.\d+)*$/.test(partId)) return;
    if (items.length >= MAX_ATTACHMENT_MANIFEST_ITEMS) {
      truncated = true;
      return;
    }
    const parameters = node.dispositionParameters ?? {};
    const name = parameters['filename'] ?? node.parameters?.['name'];
    const filename = typeof name === 'string' && name.trim() ? name.trim().slice(0, 512) : undefined;
    const rawType = node.type.trim().toLowerCase();
    const contentType = MIME_TYPE.test(rawType) ? rawType : 'application/octet-stream';
    const sizeBytes = typeof node.size === 'number' && Number.isFinite(node.size) && node.size >= 0
      ? node.size
      : undefined;
    const transferEncoding = node.encoding?.trim().toLowerCase().slice(0, 40) || undefined;
    const rawContentId = node.id?.trim().replace(/^<|>$/g, '').slice(0, 500);
    const contentId = rawContentId || undefined;
    const safetyWarnings = attachmentSafetyWarnings({ filename, contentType });
    items.push({
      partId,
      ...(filename ? { filename } : {}),
      contentType,
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
      ...(transferEncoding ? { transferEncoding } : {}),
      inline,
      ...(contentId ? { contentId } : {}),
      ...(safetyWarnings.length ? { safetyWarnings } : {}),
    });
  };

  const visit = (node: MessageStructureObject, fallbackPartId?: string): void => {
    if (truncated) return;
    const children = node.childNodes ?? [];
    const partId = node.part ?? fallbackPartId ?? (children.length ? undefined : '1');
    const type = node.type.trim().toLowerCase();
    const disposition = node.disposition?.trim().toLowerCase();
    const filename = node.dispositionParameters?.['filename'] ?? node.parameters?.['name'];
    const contentId = node.id?.trim();
    const inline = disposition === 'inline' || (disposition !== 'attachment' && Boolean(contentId));
    const isNamed = typeof filename === 'string' && filename.trim().length > 0;
    const isExplicitAttachment = disposition === 'attachment';

    // A named or explicitly attached multipart/message part is one downloadable
    // item. Do not expose its internal MIME children as separate files.
    if (partId && (isNamed || isExplicitAttachment || type === 'message/rfc822')) {
      add(node, partId, inline);
      return;
    }

    if (children.length) {
      for (let index = 0; index < children.length && !truncated; index += 1) {
        const child = children[index]!;
        const childPartId = child.part ?? (partId ? `${partId}.${index + 1}` : String(index + 1));
        visit(child, childPartId);
      }
      return;
    }

    const isBodyText = BODY_TEXT_TYPES.has(type) && !isExplicitAttachment;
    if (partId && !type.startsWith('multipart/') && !isBodyText) {
      add(node, partId, inline);
    }
  };

  if (structure) visit(structure);
  return { items, truncated };
}

/** Every text part that is the message's own body, without descending into attached files. */
function textBodyCandidates(structure: MessageStructureObject | undefined): TextBodyPart[] {
  if (!structure) return [];
  const candidates: TextBodyPart[] = [];

  const visit = (node: MessageStructureObject, fallbackPartId?: string): void => {
    const children = node.childNodes ?? [];
    const partId = node.part ?? fallbackPartId ?? (children.length ? undefined : '1');
    const type = node.type.trim().toLowerCase();
    const disposition = node.disposition?.trim().toLowerCase();
    const filename = node.dispositionParameters?.['filename'] ?? node.parameters?.['name'];

    // Text files can be attachments too; do not use their contents as the
    // message body. A forwarded message is another MIME tree, not this body's
    // text, so leave it alone as well.
    if (disposition === 'attachment'
      || (typeof filename === 'string' && filename.trim().length > 0)
      || type === 'message/rfc822') return;

    if (children.length) {
      children.forEach((child, index) => {
        const childPartId = child.part ?? (partId ? `${partId}.${index + 1}` : String(index + 1));
        visit(child, childPartId);
      });
      return;
    }

    if (!partId || !/^[0-9]+(?:\.[0-9]+)*$/.test(partId)) return;
    if (type === 'text/plain' || type === 'text/html' || type === 'text/x-amp-html') {
      candidates.push({ partId, contentType: type });
    }
  };

  visit(structure);
  return candidates;
}

/** Find a message's readable text body without descending into attached files. */
export function findTextBodyPart(structure: MessageStructureObject | undefined): TextBodyPart | undefined {
  const candidates = textBodyCandidates(structure);
  return candidates.find((part) => part.contentType === 'text/plain')
    ?? candidates.find((part) => part.contentType === 'text/html')
    ?? candidates.find((part) => part.contentType === 'text/x-amp-html');
}

/** The plain body and the HTML body of a message, each where it has one. */
export function findBodyParts(structure: MessageStructureObject | undefined): { plain?: TextBodyPart; html?: TextBodyPart } {
  const candidates = textBodyCandidates(structure);
  const plain = candidates.find((part) => part.contentType === 'text/plain');
  const html = candidates.find((part) => part.contentType === 'text/html');
  return { ...(plain ? { plain } : {}), ...(html ? { html } : {}) };
}

/**
 * The words that mark a verification-code mail without sending it to an LLM: every lexicon's
 * (lexicon/), read through forMatching.
 */
export const SENSITIVE_LOCAL_KEYWORDS: readonly string[] = CODE_WORDS;

/**
 * Characters that make up an opaque run: base64 image data, tracking tokens,
 * and the like. A short keyword such as "otp" inside one of these is not a word.
 */
const OPAQUE_RUN = /[a-z0-9+/=_-]/i;

/**
 * Chinese keywords are matched as plain substrings; ASCII keywords must stand
 * on their own. Without the token check, a marketing mail whose inline image
 * data happens to contain "otp" is mistaken for a verification-code mail and
 * its body is hidden from the digest and the notification.
 */
function containsKeyword(haystack: string, keyword: string): boolean {
  const needle = keyword.toLowerCase();
  if (/[^\x00-\x7f]/.test(needle)) return haystack.includes(needle);

  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) {
    const before = at === 0 ? '' : haystack[at - 1]!;
    const after = haystack[at + needle.length] ?? '';
    if (!OPAQUE_RUN.test(before) && !OPAQUE_RUN.test(after)) return true;
  }
  return false;
}

/**
 * The summaries a verification-code message is stored with. They are set
 * here, never by the model, so they also mark such a row for the codes
 * filter: rows filed before the code itself was kept, and rows whose code
 * could not be extracted, carry them without a stored code.
 */
export const VERIFICATION_SUMMARY = '收到验证码邮件。';
export const VERIFICATION_SUMMARY_NO_CODE = '收到验证码邮件，但未能自动提取验证码。';
export const VERIFICATION_SUMMARY_PREFIX = '收到验证码邮件';
/** The summary a sign-in or password-reset link message is stored with. */
export const SIGN_IN_LINK_SUMMARY = '收到登录链接邮件。';
/** The same for a link nobody plainly asked for: one in bulk mail or a spam folder. */
export const UNASKED_LINK_SUMMARY = '收到登录链接邮件（如果不是你刚刚请求的，请勿打开）。';
export const UNASKED_LINK_REASON = '登录链接邮件内容已在本地隐藏；如果不是你刚刚请求的，请勿打开。';

/**
 * Sensitive mail comes in three kinds. A verification code is the message
 * itself; a sign-in or password-reset link carries a token that grants the
 * same access; a mail with a private key, JWT or provider token is a leak
 * waiting to happen. Each is handled locally and kept out of the model, the
 * notification excerpt and the webhook.
 */
export type SensitiveKind = 'code' | 'link' | 'secret';

/** Strong credential shapes. A mail that merely says "API key" is not one. */
export const PRIVATE_KEY_SOURCE = String.raw`-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----`;
export const JWT_SOURCE = String.raw`\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b`;
export const KEY_PREFIX_SOURCE = String.raw`\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|[sr]k_(?:live|test)_[A-Za-z0-9]{10,}|AKIA[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,})\b`;
/** A bare JWT is common in analytics and unsubscribe URLs; these words make it deliberate. */
const JWT_CONTEXT = /(?:token|bearer|key|secret|credential|password|jwt|令牌|密钥|凭据|密钥)/i;
const PRIVATE_KEY = new RegExp(PRIVATE_KEY_SOURCE);
const KEY_PREFIX = new RegExp(KEY_PREFIX_SOURCE);
const JWT = new RegExp(JWT_SOURCE, 'g');

/**
 * A private key block, a provider-prefixed token, or a JWT the message presents
 * as a credential.
 *
 * Links are removed first: newsletter unsubscribe URLs and tracking pixels
 * routinely carry a JWT, and those are not secrets the reader needs warned
 * about. A JWT in the visible text still has to sit near a word such as
 * "token" or "bearer" to count.
 */
export function containsCredentialMaterial(subject: string, body: string): boolean {
  return credentialEvidence(subject, body).length > 0;
}

/** What in a message is a credential: the shape it has, never its value. */
export function credentialEvidence(subject: string, body: string): Evidence[] {
  // The shapes are case-sensitive (AKIA…, eyJ…), so they are read in the text as written; only the words beside a JWT are read in the matching text.
  const text = withoutLinks(`${subject}\n${body}`);
  const evidence: Evidence[] = [];
  if (PRIVATE_KEY.test(text)) evidence.push({ rule: 'privateKey' });
  const prefix = KEY_PREFIX.exec(text);
  if (prefix) evidence.push({ rule: 'keyPrefix', detail: `${prefix[0].slice(0, 4)}…` });
  for (const match of text.matchAll(JWT)) {
    const around = forMatching(text.slice(Math.max(0, match.index - 60), match.index + match[0].length + 60));
    if (JWT_CONTEXT.test(around)) {
      evidence.push({ rule: 'jwt' });
      break;
    }
  }
  return evidence;
}

/** What stands in for a sensitive message's subject, summary and body wherever it is shown or sent. */
export const SENSITIVE_WORDS: Record<SensitiveKind, {
  subject: string; summary: string; hidden: string; snippet: string; reason: string;
}> = {
  code: {
    subject: '验证码邮件', summary: VERIFICATION_SUMMARY, hidden: '验证码邮件（内容已隐藏）',
    snippet: '验证码邮件（正文已隐藏）', reason: '验证码邮件内容已在本地隐藏。',
  },
  link: {
    subject: '登录链接邮件', summary: SIGN_IN_LINK_SUMMARY, hidden: '登录链接邮件（内容已隐藏）',
    snippet: '登录链接邮件（正文已隐藏）', reason: '登录链接邮件内容已在本地隐藏。',
  },
  secret: {
    subject: '敏感邮件', summary: '收到含凭据或密钥的邮件，正文已在本地隐藏。',
    hidden: '敏感邮件（内容已隐藏）', snippet: '敏感邮件（正文已隐藏）',
    reason: '检测到凭据或密钥，内容不会发送给 LLM。',
  },
};

/**
 * The subject wording that announces a sign-in or password-reset link, and the wording
 * that talks of one without carrying it: every lexicon's (lexicon/). Only the
 * subject is read: a body that merely mentions signing in is ordinary mail,
 * and a security alert about a new sign-in is not a link anyone should use.
 */
/**
 * Forwarding prefixes and a sender's bracketed tag ("[Medium]", "【网易】"),
 * read past so "Fwd: [Medium] Sign in to Medium" still starts with its verb.
 * A tag with a slash is a repository thread and is kept for the check below.
 */
const SUBJECT_PREFIX = /^\s*(?:(?:fwd?|转发)\s*:\s*|\[[^\]/]*\]\s*|【[^】]*】\s*)+/i;
const LINK = /https?:\/\/[^\s<>"'()[\]]+/g;
/** Query parameters a sign-in or reset token travels in. */
const TOKEN_PARAM = /^(?:t|key|code|otp|magic|ticket|auth|oobcode|nonce)$|token$/i;
/** Signature parameters count only on a sign-in path; elsewhere they sign storage and media links. */
const SIGNATURE_PARAM = /^(?:sig|signature)$/i;
/** Path segments right after which the token sits: /password_reset/<token>, /reset/<uid>/<token>. */
const TOKEN_PATH = /^(?:reset|password|passwords|password[-_]?resets?|reset[-_]?password|forgot[-_]?password|magic(?:[-_]?(?:link|login))?|email[-_]?login|login[-_]?links?|log[-_]?in|sign[-_]?in|verify|auth|callback|token|session|confirm|recover|recovery)$/i;
/** Code-host routes: a repository named "auth" or "login" followed by a commit hash is not a sign-in link. */
const CODE_ROUTE = /^(?:commit|commits|blob|tree|src|-|pull|pulls|merge_requests|issues|compare|releases|tags?)$/i;
/** Links that carry a token for something else: unsubscribing, mail preferences. */
const NOT_A_SIGN_IN_URL = /unsubscribe|opt-?out|preferences|email[-_]?settings/i;
/** Links are looked for near the top; a token link sits there in every such mail. */
const LINK_SCAN_CHARS = 20_000;

/** Random-looking: letters mixed with digits, or with capitals past the first letter. */
function scrambled(part: string): boolean {
  return /[A-Za-z]/.test(part) && (/\d/.test(part) || (/[a-z]/.test(part) && /[A-Z]/.test(part.slice(1))));
}

/**
 * A token rather than a word, an id or a slug: 16 or more characters once
 * '-' and '_' are set aside, random-looking (see scrambled). Base64url tokens
 * carry '-' and '_' themselves, and so do slugs ("Password-Reset-Flow",
 * "set-up-2fa-on-your-account"), so a value with separators needs one
 * random-looking stretch of 8 or more characters between them.
 */
function looksLikeToken(value: string): boolean {
  const compact = value.replace(/[-_]/g, '');
  if (compact.length < 16 || !scrambled(compact)) return false;
  return !/[-_]/.test(value) || value.split(/[-_]/).some((part) => part.length >= 8 && scrambled(part));
}

/**
 * The path and query inside a fragment, when the fragment is an app route or
 * carries parameters: "#/reset?token=…", "#!/login/…", "#recovery_token=…".
 * A plain anchor ("#Password_cracking") is a place on the page, not a path.
 */
function fragmentParts(hash: string): { path: string; query: string } {
  const text = hash.replace(/^#/, '');
  const route = /^!?\//.test(text);
  const mark = text.indexOf('?');
  if (route) {
    const path = text.replace(/^!?/, '');
    return mark >= 0 ? { path: path.slice(0, path.indexOf('?')), query: text.slice(mark + 1) } : { path, query: '' };
  }
  return text.includes('=') ? { path: '', query: text } : { path: '', query: '' };
}

/**
 * Whether a path, as segments, puts a token right after a sign-in word, or
 * after up to two short ids: Django's /reset/<uid>/<token>/, Drupal's
 * /user/reset/<uid>/<timestamp>/<hash>/login.
 */
function tokenInPath(segments: string[]): boolean {
  if (segments.some((segment) => CODE_ROUTE.test(segment))) return false;
  return segments.some((segment, index) => {
    if (!TOKEN_PATH.test(segment)) return false;
    for (const next of segments.slice(index + 1, index + 4)) {
      if (looksLikeToken(next)) return true;
      if (next.length >= 16) return false; // a long segment that is not a token ends the search
    }
    return false;
  });
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Where a link carries a sign-in or reset token where such tokens are put:
 * a token parameter, the path segment after a sign-in word, or the same inside
 * the fragment of a single-page app. A link wrapped by a scanner or a click
 * tracker (Safe Links, SES) is unwrapped, twice at most. The evidence names
 * the parameter or the path word, never the token.
 */
function signInTokenOf(raw: string, depth = 0): Evidence | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (NOT_A_SIGN_IN_URL.test(url.pathname) || NOT_A_SIGN_IN_URL.test(url.hostname)) return undefined;
  const fragment = fragmentParts(url.hash);
  const segments = url.pathname.split('/').filter(Boolean).map(decodeSegment);
  const fragmentSegments = fragment.path.split('/').filter(Boolean).map(decodeSegment);
  const signInPath = [...segments, ...fragmentSegments].some((segment) => TOKEN_PATH.test(segment));
  for (const [name, value] of url.searchParams) {
    if ((TOKEN_PARAM.test(name) || (signInPath && SIGNATURE_PARAM.test(name))) && looksLikeToken(value)) return { rule: 'tokenParam', detail: `${name}=` };
  }
  if (tokenInPath(segments)) return { rule: 'tokenPath', detail: `/${segments.find((segment) => TOKEN_PATH.test(segment))}/` };
  for (const [name, value] of new URLSearchParams(fragment.query)) {
    if ((TOKEN_PARAM.test(name) || (signInPath && SIGNATURE_PARAM.test(name))) && looksLikeToken(value)) return { rule: 'tokenFragment', detail: `#${name}=` };
  }
  if (tokenInPath(fragmentSegments)) return { rule: 'tokenFragment', detail: `#${fragmentSegments.find((segment) => TOKEN_PATH.test(segment))}/` };
  if (depth >= 2) return undefined;
  // A wrapped destination: a parameter value or a path segment that is itself a link.
  const inner = [...[...url.searchParams].map(([, value]) => value), ...segments].filter((value) => /^https?:\/\//i.test(value));
  for (const link of inner) {
    const found = signInTokenOf(link, depth + 1);
    if (found) return { ...found, rule: 'tokenWrapped' };
  }
  return undefined;
}

/**
 * What makes a message a link mail, or what keeps it from being one: the
 * subject's words first (a reply, a repository thread, a confirmation that a
 * password was changed are named as such), then where a link in the body
 * carries its token. Empty when the subject says nothing of a link.
 */
export function linkEvidence(subject: string, body: string): Evidence[] {
  const plain = forMatching(subject).replace(SUBJECT_PREFIX, '');
  const notLink = SUBJECT_NOT_LINK.exec(plain);
  if (notLink) return [{ rule: 'notLinkSubject', detail: notLink[0].trim() }];
  const lexicon = LEXICONS.find((entry) => entry.subjectLink.test(plain));
  if (!lexicon) return [];
  const evidence: Evidence[] = [{ rule: 'linkSubject', detail: lexicon.subjectLink.exec(plain)![0]!.trim() }];
  for (const link of body.slice(0, LINK_SCAN_CHARS).matchAll(LINK)) {
    const token = signInTokenOf(link[0]);
    if (token) {
      evidence.push(token);
      break;
    }
  }
  return evidence;
}

export function containsSignInLink(subject: string, body: string): boolean {
  return linkEvidence(subject, body).some((entry) => entry.rule === 'tokenParam' || entry.rule === 'tokenPath' || entry.rule === 'tokenFragment' || entry.rule === 'tokenWrapped');
}

/**
 * Words that say a subject is about a code to sign in with. With one of them,
 * a subject's code-shaped tokens are taken for a code: a subject read alone
 * has no body to make the call surer, and "482913 is your Instagram code" or
 * "Your Uber code: 4829" must not pass for news. Words that merely mention
 * signing in or verifying ("Fix login redirect (#4821)", "verify your
 * account") are not among them: they carry no code.
 */
/** The words that name a code in a subject, and the "codes" that are no secret: every lexicon's (lexicon/). */
/**
 * What a code in a subject looks like: three to eight digits, or capitals and
 * digits from four to ten, either of them perhaps in two groups split by a
 * space or a hyphen ("123 456", "KQM-RWX").
 */
const SUBJECT_CODE_TOKEN = /(?<![\p{L}\p{N}])(?:\p{Nd}{2,4}[ -]\p{Nd}{2,4}|[A-Z0-9]{3,5}-[A-Z0-9]{3,5}|\p{Nd}{3,8}|[A-Z0-9]{4,10})(?![\p{L}\p{N}])/gu;

/** Whether a subject reads as one about a code to sign in with (every lexicon's words, lexicon/). */
function aboutACode(subject: string): boolean {
  return SUBJECT_CODE.test(forMatching(subject).replace(NOT_A_CODE, ' ')) || containsSensitiveVerificationContent(subject, '');
}

/**
 * The conservative fallback for code mail no lexicon knows: a word for a code
 * or a sign-in, in any of the languages mailsift has words for, beside a
 * digit-bearing token. The lexicons are the precise instrument; this one only
 * has to catch the wording of a new sender or a new language before the code
 * in it reaches a model, a stored snippet or an agent without the codes
 * grant. It errs toward hiding: a subject it over-reads costs an agent a
 * preview, never a credential.
 */
const SUBJECT_CODE_FALLBACK_PATTERNS: RegExp[] = [
  // "code: 4829", "code is 482913", "your Uber code: 4829" is the first with its colon.
  /\bcode\s*(?:is|:|=)\s*\d/,
  // A code word within a dozen characters of a following digit — near enough
  // to govern it, far enough that "code review: PR #4821" (fourteen) is safe.
  /\bcode\b.{0,12}?\d/,
  /\bpin\b.{0,12}?\d/,
  // Digits first, the word after: "482913 is your Instagram code".
  /\d.{0,24}?\b(?:code|otp)\b/,
  // Words that name the thing itself, with a digit token anywhere (checked below).
  /\b(?:verification|verify|otp|passcode|one[- ]time code|confirmation code|login code|sign[- ]?in code)\b/,
  /(?:验证码|驗證碼|确认码|確認碼|验证代码|驗證代碼|一次性密码)/,
];
/** A letter/digit token holding a digit — never a plain word like "code" itself. */
const SUBJECT_DIGIT_TOKEN = /(?<![\p{L}\p{N}])(?=[\p{L}\p{N}]*\p{Nd})[\p{L}\p{N}-]{3,12}(?![\p{L}\p{N}])/gu;

export function subjectLooksLikeCodeMail(subject: string): boolean {
  if (!subject) return false;
  const plain = forMatching(subject);
  if (!SUBJECT_CODE_FALLBACK_PATTERNS.some((pattern) => pattern.test(plain))) return false;
  return /(?<![\p{L}\p{N}])\p{Nd}{3,8}(?![\p{L}\p{N}])|(?<![\p{L}\p{N}])(?=[\p{L}\p{N}]*\p{Nd})[\p{L}\p{N}]{3,12}(?![\p{L}\p{N}])/u.test(plain);
}

/**
 * The code put out of sight wherever the text has it: as the recogniser read it, or as the
 * text writes it before forMatching (fullwidth digits, Traditional letters).
 */
function maskCode(text: string, code: string): string {
  const dots = '•'.repeat(Math.min(code.length, 8));
  if (text.includes(code)) return text.split(code).join(dots);
  return text.replace(/[\p{L}\p{N} -]{4,12}/gu, (token) => (forMatching(token).replace(/[ -]/g, '') === code ? dots : token));
}

/**
 * A subject as it may be shown to a caller who may not see codes: a
 * credential in it hides the whole of it, and in a subject about a code,
 * every code-shaped token is put out of sight. Anything else is left as it
 * was written.
 */
export function subjectWithoutSecrets(subject: string): string {
  if (!subject) return subject;
  if (containsCredentialMaterial(subject, '')) return '(a credential)';
  const fallback = subjectLooksLikeCodeMail(subject);
  if (!aboutACode(subject) && !fallback) return subject;
  let masked = subject.replace(SUBJECT_CODE_TOKEN, (token) => token.replace(/[\p{L}\p{N}]/gu, '•'));
  // A wording no lexicon knows may carry the code in a letter-and-digit token
  // the code-shaped patterns above do not take ("4F8K2" is covered, a longer
  // mixed token is not): in a subject judged to be about a code, every
  // digit-bearing token goes out of sight too.
  if (fallback) masked = masked.replace(SUBJECT_DIGIT_TOKEN, (token) => token.replace(/[\p{L}\p{N}]/gu, '•'));
  const code = extractVerificationCode(subject, '');
  if (code) masked = maskCode(masked, code);
  return masked;
}

/** What stands for what a message says when that cannot be shown at all: a credential, a sign-in link. */
export const WITHHELD_SAYING = '(withheld: this message carries a code or a credential, and you are not granted codes)';

/**
 * What a message whose subject says it carries a code says, as it may be
 * shown to a caller who may not see codes: every code-shaped token out of
 * sight, and nothing at all of it when it carries a credential or a sign-in
 * link. Words around the code are left: "Use •••••• to sign in".
 */
export function sayingWithoutSecrets(text: string, subject = ''): string {
  if (!text) return text;
  if (containsCredentialMaterial(subject, text) || containsSignInLink(subject, text)) return WITHHELD_SAYING;
  let masked = text.replace(SUBJECT_CODE_TOKEN, (token) => token.replace(/[\p{L}\p{N}]/gu, '•'));
  if (subjectLooksLikeCodeMail(subject)) masked = masked.replace(SUBJECT_DIGIT_TOKEN, (token) => token.replace(/[\p{L}\p{N}]/gu, '•'));
  const code = extractVerificationCode(subject, text);
  if (code) masked = maskCode(masked, code);
  return masked;
}

/** Whether a subject, read alone, says its message carries a code or a credential. */
export function subjectCarriesSecret(subject: string): boolean {
  return Boolean(subject) && (subjectWithoutSecrets(subject) !== subject || containsSensitiveVerificationContent(subject, '') || subjectLooksLikeCodeMail(subject));
}

/**
 * What a caller who may not see codes is kept from: a message that carries a
 * code, a sign-in link or a credential as triage judges it, or one whose
 * subject alone says it carries a code or a credential. The protection's own
 * judgement, broader than triage's, which decides only how mail is notified.
 */
export function secretKindOf(subject: string, said: string): SensitiveKind | undefined {
  const kind = sensitiveKindOf(subject, said);
  if (kind) return kind;
  if (containsCredentialMaterial(subject, '')) return 'secret';
  return subjectCarriesSecret(subject) ? 'code' : undefined;
}

/** Which kind of sensitive mail this is, if any. A code wins when a message offers both. */
/**
 * The code a sender put in the OTP-Token header, when it is shaped like one: four to twelve
 * letters and digits, as written (not folded to lower case, since a code may be case-sensitive).
 */
export function codeOfOtpToken(raw: string | undefined): string | undefined {
  const value = raw?.normalize('NFKC').trim() ?? '';
  return /^[A-Za-z0-9]{4,12}$/.test(value) ? value : undefined;
}

export interface Recognition {
  kind: SensitiveKind | undefined;
  /** The code, when one was found. */
  code?: string;
  /** The link the mail asks the reader to open, when it was found by how it looks and not by its token. */
  link?: string;
  /** How long the mail says its code is good for, in minutes, when it says. */
  expiresIn?: number;
  evidence: Evidence[];
}

const NOTHING: Evidence = { rule: 'nothing' };

/**
 * How long the mail says its code is good for, in minutes: an amount and a
 * unit ("10 minutes", "5 分钟", "24 horas") within reach of a word that says
 * how long it is good for. The shortest said wins, since a code is worth
 * minutes and the longer time is usually about something else ("within 30 days
 * contact us").
 */
export function codeLifetime(subject: string, body: string): number | undefined {
  const text = forMatching(withoutLinks(`${subject}\n${body}`));
  let best: number | undefined;
  for (const expiry of text.matchAll(new RegExp(EXPIRY.source, 'gi'))) {
    const window = text.slice(Math.max(0, expiry.index! - 48), expiry.index! + 48);
    for (const { pattern, units } of LIFETIMES) {
      const found = pattern.exec(window);
      if (!found?.groups) continue;
      const minutes = Number(found.groups['n']) * (units[(found.groups['unit'] ?? '').toLowerCase()] ?? 0);
      if (minutes > 0 && (best === undefined || minutes < best)) best = minutes;
    }
  }
  return best;
}

/** Words a subject leans on that name no service. */
const NOT_A_BRAND = new Set([
  'your', 'code', 'verification', 'verify', 'security', 'account', 'accounts', 'login', 'log', 'sign', 'reset', 'password', 'passcode',
  'email', 'address', 'new', 'update', 'updated', 'confirmation', 'confirm', 'identity', 'authentication', 'access', 'recovery',
  'team', 'support', 'service', 'notification', 'notifications', 'alert', 'welcome', 'request', 'change', 'changed', 'single',
  'time', 'mobile', 'phone', 'device', 'devices', 'inbox', 'message', 'messages', 'letter', 'apple', 'windows', 'online', 'cloud',
]);

/**
 * The service a subject names that its sender is not: "Your GitHub code" from
 * somewhere other than github.com. Nothing when the subject names none, or when
 * the sender's domain has the name in it. A code that names one service and
 * comes from another is the commonest way a code is phished, so the page and
 * the notification say so; the owner judges.
 */
export function senderMismatch(subject: string, fromAddr: string): string | undefined {
  const labels = (fromAddr.split('@')[1] ?? '').toLowerCase().split('.');
  if (labels.length < 2) return undefined;
  // The registered name, not any label: "accountprotection.microsoft.com" is Microsoft.
  const root = labels.slice(labels.at(-1)!.length === 2 ? -3 : -2).slice(0, -1).join('');
  // A service is named by a word set off with a capital: "GitHub", "Meta", or in two, "PayPal", "WeChat".
  const tokens = [...subject.matchAll(/\b([A-Z][a-z]{2,}(?:[A-Z][a-z]+)*)\b/g)].map((match) => match[1]!);
  const words = new Set<string>();
  for (const token of tokens) {
    words.add(token);
    for (const part of token.split(/(?=[A-Z])/)) if (part.length >= 3) words.add(part);
  }
  const named = [...words].filter((word) => !NOT_A_BRAND.has(word.toLowerCase()));
  if (!named.length) return undefined;
  const shown = tokens.find((token) => !NOT_A_BRAND.has(token.toLowerCase())) ?? named[0]!;
  // The sender is the service when the registered name is its word ("github.com", "wellsfargo.com"),
  // or its word and a word of mail ("facebookmail.com", "tm.openai.com" for OpenAI): "github-login.example",
  // "paypalsecurity.example" name the service and are not it.
  const label = root.replace(/[^a-z0-9]/g, '');
  const maximal = named.filter((word) => !named.some((other) => other !== word && other.toLowerCase().includes(word.toLowerCase())));
  const rest = maximal.reduce((left, word) => left.replace(word.toLowerCase(), ''), label);
  const ofMail = rest === '' || rest.length <= 2 || /^(?:mail|emails?|msgs?|messages?|notif(?:y|ication|ications)?|noreply|replies|reply|sends?|alerts?|system|team)$/i.test(rest);
  const itself = maximal.every((word) => label.includes(word.toLowerCase())) && ofMail;
  return itself ? undefined : shown;
}

/**
 * What the recogniser makes of a message, and why: for triage, for the owner's
 * test box and for the tests. A code the sender put in the OTP-Token header
 * needs nothing else; then the words of the lexicons, by the gate and by the
 * score; then, on mail already known to carry a code or a link whose words
 * were lacking, how the HTML sets it apart.
 */
export function recognise(subject: string, body: string, extra: { otpToken?: string; structure?: MessageStructure } = {}): Recognition {
  const token = codeOfOtpToken(extra.otpToken);
  if (token) return { kind: 'code', code: token, evidence: [{ rule: 'otpToken', detail: token }] };
  const gate = gateEvidence(subject, body);
  if (gate.length) {
    const found = extractVerificationCodeExplained(subject, body);
    const evidence = [...gate, ...found.evidence];
    const expiresIn = codeLifetime(subject, body);
    const lifetime = expiresIn ? { expiresIn } : {};
    if (found.code) return { kind: 'code', code: found.code, evidence, ...lifetime };
    const apart = extra.structure?.emphasizedCode;
    if (apart) return { kind: 'code', code: apart, evidence: [...evidence, { rule: 'structure', detail: apart }], ...lifetime };
    return { kind: 'code', evidence, ...lifetime };
  }
  const link = linkEvidence(subject, body);
  if (link.some((entry) => entry.rule.startsWith('token'))) return { kind: 'link', evidence: link };
  const button = extra.structure?.primaryButton;
  if (button && link.some((entry) => entry.rule === 'linkSubject')) {
    return { kind: 'link', link: button, evidence: [...link, { rule: 'structure', detail: 'button' }] };
  }
  const credentials = secretMailEnabled() ? credentialEvidence(subject, body) : [];
  if (credentials.length) return { kind: 'secret', evidence: credentials };
  return { kind: undefined, evidence: link.length ? link : [NOTHING] };
}

export function sensitiveKindOf(subject: string, body: string): SensitiveKind | undefined {
  if (containsSensitiveVerificationContent(subject, body) || subjectLooksLikeCodeMail(subject)) return 'code';
  if (containsSignInLink(subject, body)) return 'link';
  if (secretMailEnabled() && containsCredentialMaterial(subject, body)) return 'secret';
  return undefined;
}

/**
 * Whether credential mail is treated as sensitive. Off, it is triaged like any
 * other message; the values are still redacted before the model sees them.
 */
function secretMailEnabled(): boolean {
  return envFlag('SENSITIVE_SECRET_MAIL', true);
}

/**
 * A code announced by a delivery phrase, with or without the words
 * "verification code": "Use the code below to complete your registration:
 * 083897". A colon or equals sign must introduce the code, and the candidate
 * must contain a digit, so "use code SAVE20" and prose are left alone.
 */
const ANNOUNCED_CODE_PATTERNS = [
  new RegExp(
    String.raw`\b(?:use|enter|type|input)\s+(?:this|the|following)\s+code(?:\s+(?:below|above))?[\s\S]{0,120}?[:：=]\s*([A-Z0-9]{4,12})(?![A-Z0-9])`,
    'i',
  ),
  new RegExp(String.raw`\b(?:the\s+)?code\s+(?:below|above)\s*[:：=]\s*([A-Z0-9]{4,12})(?![A-Z0-9])`, 'i'),
];

/**
 * Tracking ids live in links and image paths; only the visible sentence
 * carries the code. Strip them before looking for digits, so a 5-digit path
 * segment cannot outrank the real code.
 */
function withoutLinks(text: string): string {
  return text
    .replace(/\[https?:\/\/[^\]]*\]/gi, ' ')
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, ' ')
    .replace(/<[^<>\s]+@[^<>\s]+>/g, ' ');
}

/** What makes a message a code mail: a word of the lexicon, a subject that shows the code and says it is one, or a delivery phrase that announces it. Empty for ordinary mail. */
export function gateEvidence(subject: string, body: string): Evidence[] {
  const text = forMatching(`${subject}\n${body}`);
  const evidence: Evidence[] = [];
  const word = CODE_WORDS.find((keyword) => containsKeyword(text, keyword));
  if (word) evidence.push({ rule: 'codeWord', detail: word });
  // "482913 is your Instagram code": the subject shows the code and says it is one, without the words above.
  const shown = SUBJECT_WITH_CODE.exec(forMatching(withoutLinks(subject)));
  if (shown) evidence.push({ rule: 'subjectWithCode', detail: shown[0].trim() });
  // Some senders never write "verification code"; they announce the code with a
  // delivery phrase instead ("Use the code below to complete your registration:
  // 083897"). That is still a one-time code, so it must stay out of the model
  // and always be pushed.
  const visible = withoutLinks(text);
  for (const pattern of ANNOUNCED_CODE_PATTERNS) {
    const found = pattern.exec(visible);
    const candidate = found?.[1];
    if (candidate && /\d/.test(candidate)) {
      evidence.push({ rule: 'announced', detail: found[0].trim().slice(0, 80) });
      break;
    }
  }
  return evidence;
}

export function containsSensitiveVerificationContent(subject: string, body: string): boolean {
  return gateEvidence(subject, body).length > 0;
}

/**
 * The words that mark a nearby number as the code, the verbs that announce it and the
 * words that say how long it is good for: every lexicon's (lexicon/). They are words, not a
 * pattern per phrasing: a candidate is scored by its context, so a sender's new
 * wording needs no new rule.
 */
/** Digits followed by one of these are a date, not a code. */
const DATE_UNIT = /^\s*(?:年|月|日|[-\/])/;
const CURRENCY_NEAR = /[¥$€£]|元/;

/** A rule the recogniser went by, with what it saw: for the owner's test box and the tests, so a judgement can be explained rather than believed. */
export type RecognitionRule =
  | 'otpToken' | 'codeWord' | 'subjectWithCode' | 'announced' | 'inSubject' | 'label' | 'weakLabel' | 'announcement'
  | 'standalone' | 'expiry' | 'repeated' | 'split' | 'discount' | 'belowThreshold' | 'structure'
  | 'linkSubject' | 'notLinkSubject' | 'tokenParam' | 'tokenPath' | 'tokenFragment' | 'tokenWrapped'
  | 'privateKey' | 'keyPrefix' | 'jwt' | 'nothing';
export interface Evidence { rule: RecognitionRule; points?: number; detail?: string }

/** How strongly the surrounding words say "this is the code". */
function labelBonus(lower: string, start: number, end: number, floor: number): { score: number; evidence: Evidence[] } {
  // Look back only inside the region the candidate belongs to: the subject's
  // label must not bless a number at the top of the body.
  const before = lower.slice(Math.max(floor, start - 48), start);
  const after = lower.slice(end, end + 32);
  let best = 0;
  let evidence: Evidence[] = [];
  const strong = STRONG_LABELS.find((label) => before.includes(label));
  if (strong) {
    best = 70;
    evidence = [{ rule: 'label', detail: strong, points: 70 }];
  } else {
    const weak = WEAK_LABELS.find((label) => before.includes(label));
    if (weak) {
      best = 25;
      evidence = [{ rule: 'weakLabel', detail: weak, points: 25 }];
    }
  }
  // "322435 是你的 Zoom 验证码" and "123827 as your verification code": the
  // label follows, joined by a copula or an "as your" bridge.
  if (best < 50 && /^\s*(?:是|is\b|as\s+(?:your|the)\b|[:：=])/i.test(after)) {
    const followed = STRONG_LABELS.find((label) => after.includes(label));
    if (followed) {
      best = 50;
      evidence = [{ rule: 'label', detail: followed, points: 50 }];
    }
  }
  return { score: best, evidence };
}

/** True when the code sits on a line of its own (only punctuation around it). */
function isStandalone(text: string, start: number, end: number, raw: string): boolean {
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const nextBreak = text.indexOf('\n', end);
  const lineEnd = nextBreak === -1 ? text.length : nextBreak;
  const rest = text.slice(lineStart, lineEnd).replace(raw, '');
  return rest.replace(/[\s:：=,，.。\-–—|()（）[\]「」<>"']/g, '').length === 0;
}

export interface CodeCandidate {
  value: string;
  score: number;
  /** What the score was made of, when asked for (explain). */
  evidence?: Evidence[];
}

/** A candidate must clear this to be shown; below it the extractor fails closed. */
const CODE_SCORE_THRESHOLD = 60;
/** Two equal groups ("613 254", "4210-9987") are a code shape of their own. */
const SPLIT_CODE_BONUS = 25;
/** A value that turns up more than once in a mail is more likely its code. */
const REPEATED: Evidence = { rule: 'repeated', points: 20 };

/** Digit groups of seven-plus digits in all ("(888) 823-4502", "+1 650 252 0000"): a phone number, whatever role a group could play alone. */
const PHONE_LIKE = /(?:\+\d{1,3}[\s.-]?)?\(?\d{2,4}\)?(?:[\s.-]+\d{2,4}){1,3}/g;

function inPhoneSequence(subjectText: string, start: number, end: number): boolean {
  for (const match of subjectText.matchAll(PHONE_LIKE)) {
    const spanStart = match.index!;
    const spanEnd = spanStart + match[0].length;
    if (start >= spanStart && end <= spanEnd && match[0].replace(/\D/g, '').length >= 7) return true;
  }
  return false;
}

function scoreCandidate(
  text: string,
  lower: string,
  subjectLength: number,
  start: number,
  end: number,
  value: string,
  raw: string,
  bonus = 0,
): { score: number; evidence: Evidence[] } {
  let score = 0;
  const evidence: Evidence[] = [];
  const note = (rule: RecognitionRule, points: number, detail?: string): void => {
    score += points;
    evidence.push({ rule, points, ...(detail ? { detail } : {}) });
  };
  if (bonus) note('split', bonus);
  const inSubject = start < subjectLength;
  // A phone number in the subject ("收到来自 (888) 823-4502 的新短信") puts its
  // last group exactly where a code in the subject would sit. Digit groups
  // totalling seven or more are a number being called, not a code being
  // announced: no inSubject points for a group inside one.
  if (inSubject && !inPhoneSequence(text.slice(0, subjectLength), start, end)) note('inSubject', 90);
  const label = labelBonus(lower, start, end, inSubject ? 0 : subjectLength + 1);
  score += label.score;
  evidence.push(...label.evidence);
  // The announcement can sit a sentence away from the code it introduces.
  const announced = ANNOUNCEMENT.exec(lower.slice(Math.max(0, start - 160), start));
  if (announced) note('announcement', 55, announced[0].trim());
  if (isStandalone(text, start, end, raw)) note('standalone', 40);
  const context = text.slice(Math.max(0, start - 100), Math.min(text.length, end + 100));
  if (EXPIRY.test(context)) note('expiry', 20);
  if (DATE_UNIT.test(text.slice(end))) note('discount', -90, 'date');
  if (/^(?:19|20)\d{2}$/.test(value) && label.score === 0) note('discount', -70, 'year');
  if (CURRENCY_NEAR.test(text.slice(Math.max(0, start - 2), start))
    || CURRENCY_NEAR.test(text.slice(end, end + 2))) note('discount', -40, 'amount');
  if (text.slice(end, end + 1) === '%') note('discount', -30, 'percent');
  return { score, evidence };
}

/**
 * Rank every plausible code in the message.
 *
 * Rather than trying phrasings in a fixed order, every 4-8 character token that
 * contains a digit is a candidate, plus two equal digit groups joined by one
 * space or hyphen ("613 254", "4210-9987"). The score comes from context: in the
 * subject, next to a label, alone on a line, repeated, near an expiry notice.
 * Links, dates, prices and years are discounted. This is the same
 * tokenise-and-score approach mail clients use; adding a sender wording means
 * nothing here.
 */
export function extractVerificationCodeCandidates(subject: string, body: string, explain = false): CodeCandidate[] {
  if (!containsSensitiveVerificationContent(subject, body)) return [];
  // Everything is read in the matching text, whose length may differ from the mail's: positions are taken here, and nowhere else.
  const subjectText = forMatching(withoutLinks(subject));
  const text = `${subjectText}\n${forMatching(withoutLinks(body))}`;
  const lower = text; // forMatching made it lower case

  const scored = new Map<string, { score: number; count: number; evidence: Evidence[] }>();
  const record = (value: string, found: { score: number; evidence: Evidence[] }): void => {
    const previous = scored.get(value);
    if (previous) {
      previous.count += 1;
      if (found.score > previous.score) {
        previous.score = found.score;
        previous.evidence = found.evidence;
      }
      return;
    }
    scored.set(value, { score: found.score, count: 1, evidence: found.evidence });
  };

  const candidateRe = /(?<![A-Za-z0-9])([A-Za-z0-9]{4,8})(?![A-Za-z0-9])/g;
  for (const match of text.matchAll(candidateRe)) {
    const value = match[1]!;
    if (!/\d/.test(value)) continue;
    const start = match.index!;
    const end = start + value.length;
    record(value, scoreCandidate(text, lower, subjectText.length, start, end, value, value));
  }

  // "613 254" and "4210-9987": two equal groups are never a phone or an amount.
  for (const pattern of [
    /(?<![\w/+:(])(\d{3})[ -](\d{3})(?![\w/:-])/g,
    /(?<![\w/+:(])(\d{4})[ -](\d{4})(?![\w/:-])/g,
  ]) {
    for (const match of text.matchAll(pattern)) {
      const raw = match[0];
      const value = `${match[1]}${match[2]}`;
      const start = match.index!;
      const end = start + raw.length;
      record(value, scoreCandidate(
        text, lower, subjectText.length, start, end, value, raw, SPLIT_CODE_BONUS,
      ));
    }
  }

  return [...scored.entries()]
    .map(([value, entry]) => ({
      value,
      score: entry.score + (entry.count > 1 ? 20 : 0),
      ...(explain ? { evidence: entry.count > 1 ? [...entry.evidence, REPEATED] : entry.evidence } : {}),
    }))
    .sort((a, b) => b.score - a.score);
}

/** The single best code with what made it one, or nothing when no candidate looks enough like one. */
export function extractVerificationCodeExplained(subject: string, body: string): { code?: string; evidence: Evidence[] } {
  const candidates = extractVerificationCodeCandidates(subject, body, true);
  const best = candidates[0];
  if (!best) return { evidence: [] };
  // A mail already known to be a code mail that contains exactly one code-shaped
  // value does not need a label next to it: the value is the only answer it has.
  const floor = candidates.length === 1 ? 25 : CODE_SCORE_THRESHOLD;
  if (best.score < floor) return { evidence: [...(best.evidence ?? []), { rule: 'belowThreshold', points: best.score, detail: String(floor) }] };
  return { code: best.value, evidence: best.evidence ?? [] };
}

/** The single best code, or nothing when no candidate looks enough like one. */
export function extractVerificationCode(subject: string, body: string): string | undefined {
  return extractVerificationCodeExplained(subject, body).code;
}

export function isSensitiveVerificationMessage(message: Pick<MailMessage, 'subject' | 'body'>): boolean {
  return sensitiveKindOf(message.subject, message.body) !== undefined;
}

const HTML_TAG = /<[^>]+>/g;
const STYLE_BLOCK = /<(script|style)[^>]*>[\s\S]*?<\/\1>/gi;

/**
 * Block-level boundaries become line breaks before the tags are stripped.
 *
 * Quoted history is recognised by whole lines ("On ... wrote:", `>`, an Outlook
 * header block), and in HTML mail those sit in their own `<div>` or `<p>`. Without
 * this the entire message arrives as one line and none of them can be found.
 */
const HTML_BLOCK = /<\/?(?:div|p|br|tr|li|ul|ol|table|blockquote|h[1-6]|hr|pre|section|article|header|footer)\b[^>]*>/gi;

/**
 * Decode HTML entities.
 *
 * `&nbsp;` is common in mail HTML. Decoding it keeps LLM input smaller and readable.
 * Handle common named and numeric entities without adding an HTML parser.
 */
const NAMED_ENTITIES: Record<string, string> = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'",
  ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', hellip: '…', mdash: '—', ndash: '–',
  middot: '·', bull: '·', copy: '©', reg: '®', trade: '™', yen: '¥', euro: '€', pound: '£',
};
const ENTITY = /&(#x?[0-9a-f]+|[a-z][a-z0-9]*);/gi;

export function decodeEntities(text: string): string {
  return text.replace(ENTITY, (match, body: string) => {
    const key = body.toLowerCase();
    if (key.startsWith('#')) {
      const code = key.startsWith('#x') ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10);
      // Exclude surrogate and out-of-range code points.
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) {
        return String.fromCodePoint(code);
      }
      return match;
    }
    return NAMED_ENTITIES[key] ?? match;
  });
}

/**
 * HTML body to plain text, keeping the line structure quote detection needs.
 * Callers that want a single line collapse the result themselves.
 */
export interface MessageStructure {
  /** The one code an HTML body sets apart: alone in its block, large, bold, letter-spaced or monospaced. */
  emphasizedCode?: string;
  /** The one link an HTML body draws as a button. */
  primaryButton?: string;
}

const ANCHOR_SPAN = /<a\b[^>]*>[\s\S]*?<\/a>/gi;
const ANCHOR_ELEMENT = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
/** An element whose whole content is text: a leaf. */
const LEAF_ELEMENT = /<(td|th|div|span|p|b|strong|em|h[1-6]|font|code|pre|label)\b([^>]*)>([^<]+)<\/\1>/gi;

/** The value of an attribute among a tag's, whatever its quotes; undefined when it is not there. */
function attrValue(attrs: string, name: string): string | undefined {
  const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(attrs);
  return match ? (match[1] ?? match[2] ?? match[3] ?? '').trim() : undefined;
}

/** A number as a style gives it ("32px", "1.5"), or undefined. */
function cssNumber(style: string | undefined, property: string): number | undefined {
  const match = style ? new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([\\d.]+)`, 'i').exec(style) : undefined;
  return match ? Number(match[1]) : undefined;
}

/** A code as a block of its own may write it: four to ten digits, or letters and digits, groups joined. */
function codeShaped(text: string): string | undefined {
  const value = text.normalize('NFKC').replace(/[\s-]/g, '');
  return /^(?:\d{4,10}|[A-Za-z0-9]{4,10})$/.test(value) && /\d/.test(value) ? value : undefined;
}

/** Set apart from the text around it: large, bold, letter-spaced, monospaced, in a tinted box of its own, or in a <b>. */
function emphasized(tag: string, style: string | undefined, cls: string | undefined): boolean {
  if (/^(?:b|strong)$/.test(tag)) return true;
  if (cls && /(?:^|\s)(?:otp|pin|code)(?:[-_\s]|$)/i.test(cls)) return true;
  if (!style) return false;
  const size = cssNumber(style, 'font-size');
  const weight = cssNumber(style, 'font-weight');
  const bold = (weight !== undefined && weight >= 600) || /\bbold\b/i.test(style);
  const spacing = cssNumber(style, 'letter-spacing');
  const padding = cssNumber(style, 'padding');
  if (size !== undefined && (size >= 22 || (size >= 18 && bold))) return true;
  if (bold && size !== undefined && size >= 14) return true;
  if (spacing !== undefined && spacing >= 2 && size !== undefined && size >= 14) return true;
  if (/monospace|courier|menlo|consolas/i.test(style)) return true;
  return /background(?:-color)?\s*:\s*(?!none|transparent)[^;]+/i.test(style) && ((padding !== undefined && padding >= 10) || /border-radius\s*:/i.test(style));
}

/** Drawn as a button: a background of its own with rounded corners, padding or an inline block, or named so by its class. */
function buttonLike(attrs: string): boolean {
  const style = attrValue(attrs, 'style') ?? '';
  const cls = attrValue(attrs, 'class') ?? '';
  if (/(?:^|\s)(?:btn|button)(?:[-_\s]|$)/i.test(cls)) return true;
  return /background(?:-color)?\s*:\s*(?!none|transparent)[^;]+/i.test(style)
    && (/border-radius\s*:/i.test(style) || /padding\s*:/i.test(style) || /display\s*:\s*inline-block/i.test(style));
}

/**
 * How an HTML mail sets something apart, read without parsing it: the one code
 * that stands in a block of its own, large, bold, letter-spaced or monospaced,
 * and the one link drawn as a button. Much other mail looks like that too (an
 * order number in bold, a "Shop now" button), so this is used only on mail
 * already known to carry a code or a link whose words the lexicon lacked, and
 * only when there is exactly one of a kind: two are left alone.
 */
export function structureOf(html: string): MessageStructure {
  if (!html || !/<[a-z]/i.test(html)) return {};
  const anchors = [...html.matchAll(ANCHOR_SPAN)].map((match) => [match.index!, match.index! + match[0].length] as const);
  const inAnchor = (at: number): boolean => anchors.some(([from, to]) => at >= from && at < to);
  const codes = new Set<string>();
  for (const match of html.matchAll(LEAF_ELEMENT)) {
    if (inAnchor(match.index!)) continue; // a code is copied, not followed
    const code = codeShaped(decodeEntities(match[3]!));
    if (code && emphasized(match[1]!, attrValue(match[2]!, 'style'), attrValue(match[2]!, 'class'))) codes.add(code);
  }
  const buttons = new Set<string>();
  for (const match of html.matchAll(ANCHOR_ELEMENT)) {
    const href = attrValue(match[1]!, 'href');
    if (!href || !/^https?:\/\//i.test(href) || NOT_A_SIGN_IN_URL.test(href)) continue;
    if (buttonLike(match[1]!)) buttons.add(href);
  }
  return {
    ...(codes.size === 1 ? { emphasizedCode: [...codes][0] } : {}),
    ...(buttons.size === 1 ? { primaryButton: [...buttons][0] } : {}),
  };
}

export function htmlToText(html: string): string {
  const withBreaks = html.replace(STYLE_BLOCK, ' ').replace(HTML_BLOCK, '\n').replace(HTML_TAG, ' ');
  return normalizeWhitespace(decodeEntities(withBreaks));
}

export function snippet(message: MailMessage): string {
  const kind = sensitiveKindOf(message.subject, message.body);
  if (kind) return SENSITIVE_WORDS[kind].snippet;
  return message.body.slice(0, SNIPPET_CHARS);
}

/** The same message in two accounts counts twice because the recipient differs. */
export function dedupKey(message: MailMessage): string {
  return `${message.account}|${message.messageId}`;
}

/**
 * Create a stable ID when Message-ID is missing.
 *
 * UID alone is insufficient: it is unique only within one UIDVALIDITY.
 */
export function fallbackMessageId(
  account: string,
  parts: { date?: string; subject?: string; from?: string; uid: number },
): string {
  const raw = [account, parts.date ?? '', parts.subject ?? '', parts.from ?? '', parts.uid].join('|');
  return `<generated-${createHash('sha256').update(raw).digest('hex').slice(0, 32)}@mailsift>`;
}

export function normalizeDate(value: Date | string | undefined): string {
  if (value instanceof Date && !Number.isNaN(value.valueOf())) return value.toISOString();
  if (typeof value === 'string') {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.valueOf())) return parsed.toISOString();
  }
  return new Date().toISOString();
}

/**
 * Extract the body from the original RFC822 message.
 *
 * Use MIME parsing rather than converting source directly to a string: the source
 * contains SMTP headers and MIME boundaries, and the body may use base64,
 * quoted-printable, or a non-UTF-8 charset.
 *
 * mailparser and ImapFlow share the nodemailer ecosystem and handle these details.
 */
export async function extractBody(source: Buffer | undefined): Promise<{ body: string; hasAttachments: boolean; structure?: MessageStructure }> {
  if (!source) return { body: '', hasAttachments: false };
  try {
    const parsed = await simpleParser(source, { skipImageLinks: true });
    // Prefer plain text and fall back to HTML.
    const text = parsed.text?.trim() || (parsed.html ? htmlToText(parsed.html) : '');
    // Clean while the line structure is still there, then store as one line as before.
    const structure = parsed.html ? structureOf(parsed.html) : undefined;
    return {
      body: cleanBody(text).replace(/\s+/g, ' ').trim(),
      hasAttachments: (parsed.attachments?.length ?? 0) > 0,
      ...(structure && Object.keys(structure).length ? { structure } : {}),
    };
  } catch {
    // One malformed message must not stop the entire folder.
    return { body: '', hasAttachments: false };
  }
}
