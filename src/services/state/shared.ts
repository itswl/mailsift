/** Shared constants and row mapping for the state store's submodules. */
import { attachmentSafetyWarnings, senderMismatch, SIGN_IN_LINK_SUMMARY, type AttachmentInfo, type AttachmentManifest } from '../../imap/message.js';
import { envRaw, envTextOpt } from '../../env.js';
import type { SentAddress, SentRow, PushSubscriptionRow, MailRow } from './types.js';

export type DatabaseSync = import('node:sqlite').DatabaseSync;

export const ATTENTION_SINCE_KEY = 'attention_since';
/** A to-do nobody touched for a month has stopped being one. */
export const ATTENTION_WINDOW_DAYS = 30;
/**
 * How far back "dealt with lately" reaches, in days: DONE_LIST_DAYS, 7 unless
 * set, from 1 to 365. Long enough to notice a slip, short enough to stay a
 * short list; nothing older than STATE_RETENTION_DAYS is kept to list.
 */
export function doneListDays(): number {
  // An empty setting is "not set".
  const raw = envTextOpt('DONE_LIST_DAYS');
  const value = raw ? Number(raw) : NaN;
  return Number.isFinite(value) && value >= 1 ? Math.min(365, Math.floor(value)) : 7;
}
/**
 * Bumped by the changes no aggregate over the rows can see: a message moved
 * between two folders, one marked handled while another is put back, one put
 * off until later, and one whose reminder has come.
 */
export const MAIL_REVISION_KEY = 'mail_revision';
/**
 * Keys of rows whose verdict changed after they were first judged, as a JSON
 * list. The web push dispatcher reads rows in the order they were filed and
 * never looks back, so a message that was `info` during an LLM outage and
 * `critical` once it was judged properly would never be notified. The poller
 * leaves its key here; the dispatcher takes the list each pass.
 */
export const REJUDGED_KEY = 'web_push_rejudged';
/** The hash of the newest ledger row prune() removed: where chain verification resumes (agents/ledger.ts). */
export const LEDGER_ANCHOR_KEY = 'ledger_anchor_hash';
/**
 * Up to when the push dispatcher has looked for reminders that came, as an
 * ISO 8601 time. It is the dispatcher's mark, kept here because bringing a
 * message back by hand reads it too (see wakeNow).
 */
export const SNOOZE_CHECKED_KEY = 'snooze_checked_at';
/**
 * An outbox entry (n) whose message (s) is put off and still to come: held for
 * that time rather than failing. One parameter, the clock. COALESCE, because a
 * comparison with a row that is not there is NULL, and NOT NULL excludes too.
 */
export const HELD_FOR_SNOOZE = 'COALESCE(s.snoozed_until > ?1 AND s.handled_at IS NULL, 0)';
/**
 * Or held for an agent: inside the hold in which agents have the first look,
 * or while one that took the message still has it. Either way it waits for a
 * time, not for an output that failed, and is no delivery problem.
 */
export const HELD_FOR_LATER = 'COALESCE((s.snoozed_until > ?1 OR s.notify_at > ?1) AND s.handled_at IS NULL, 0)';
/**
 * How far ahead "tell the owner now" is set. The push dispatcher looks at
 * windows that end where its last look began; a time already past when it is
 * written can fall between two of them and never be told. A second ahead, the
 * row is committed before any window reaches it.
 */
export const TELL_MARGIN_MS = 1_000;
export const tellSoon = (): string => new Date(Date.now() + TELL_MARGIN_MS).toISOString();

/** A mark no older than this says a dispatcher is keeping the time: it looks once a minute. */
export const FRESH_WAKE_MARK_MS = 3 * 60_000;
/** Nobody may be reading the list (notifications off); it must not grow without end. */
export const MAX_REJUDGED = 200;
/** How far back the change signature looks; a little past the widest window the page offers. */
export const SIGNATURE_WINDOW_DAYS = 35;
/** More than anyone has browsers; the oldest gives way to the newest. */
export const MAX_PUSH_SUBSCRIPTIONS = 50;
/** What a sign-in link summary starts with, whichever of its two wordings was stored. */
export const SIGN_IN_LINK_SUMMARY_PREFIX = SIGN_IN_LINK_SUMMARY.replace(/[。.]$/, '');

// ---- The owner's own mail, stored for the conversation ----

/** The most of what the owner wrote that one stored sent row keeps. */
export const SENT_TEXT_CHARS = 8000;
/** A conversation as the reader and MCP show it: this many messages at most. */
export const CONVERSATION_LIMIT = 50;
/** Who the audit says took a message off the queue when a reply was found in Sent. */
export const SENT_FOLDER_CLIENT = 'sent-folder';
/** Unchecked sent rows held against the queue in one pass; the rest wait for the next. */
export const ANSWER_BATCH = 500;
/** A message counts for an address at full weight when new, half after this many days, a quarter after twice. */
export const CONTACT_HALF_LIFE_DAYS = 30;
/** Rows read per source when ranking addresses: the newest, which is where the weight is. */
export const CONTACT_SCAN_ROWS = 5000;
export const MAX_CONTACTS = 20;
/** What the model files a person writing under. */
export const PERSONAL_CATEGORIES = new Set(['Personal', 'Work']);
/** What it files bulk, notices and copies under. */
export const BULK_CATEGORIES = new Set(['Marketing', 'Social', 'System', 'Forwarded copy']);
/** The local part of an address that writes for a machine, not a person. */
export const AUTOMATED_LOCAL =
  /^(?:do[-_.]?not[-_.]?reply|mailer[-_.]?daemon|postmaster|bounces?|notifications?|notify|alerts?|newsletters?|news|marketing|updates?|digest|automated|system|info|support|hello|reports?|billing|receipts?|orders?|notices?|statements?)(?:[-_.+].*)?$|no[-_.]?reply/;
/** A received row that is a copy of one of the owner's own sent messages: the same mailbox and Message-ID. */
export const OWN_COPY = 'EXISTS (SELECT 1 FROM sent_mail o WHERE o.account = seen.account AND o.message_id = seen.message_id)';
/** Han, kana and hangul: a name in these is matched anywhere in it, not by its words. */
export const CJK = /[぀-ヿ㐀-鿿豈-﫿가-힯]/;

/** The addresses a letter went to (To and Cc; Bcc is not on every copy), as one comparable string. */
export function addressSet(recipients: string): string {
  const all = sentAddresses(recipients);
  return [...new Set([...all.to, ...all.cc].map((r) => r.address.trim().toLowerCase()))].sort().join(',');
}

export function sentAddresses(value: unknown): { to: SentAddress[]; cc: SentAddress[]; bcc: SentAddress[] } {
  const out = { to: [] as SentAddress[], cc: [] as SentAddress[], bcc: [] as SentAddress[] };
  let list: unknown;
  try {
    list = JSON.parse(String(value ?? '[]'));
  } catch {
    return out;
  }
  if (!Array.isArray(list)) return out;
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    const kind = entry['kind'];
    if (kind !== 'to' && kind !== 'cc' && kind !== 'bcc') continue;
    const address = typeof entry['address'] === 'string' ? entry['address'] : '';
    if (!address) continue;
    out[kind].push({ name: typeof entry['name'] === 'string' ? entry['name'] : '', address });
  }
  return out;
}

export function stringList(value: unknown): string[] {
  try {
    const list = JSON.parse(String(value ?? '[]')) as unknown;
    return Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

export function toSentRow(raw: Record<string, unknown>): SentRow {
  const source = raw['source'];
  return {
    id: Number(raw['id']),
    account: String(raw['account'] ?? ''),
    accountLabel: (raw['account_label'] as string) ?? null,
    messageId: String(raw['message_id'] ?? ''),
    threadKey: String(raw['thread_key'] ?? ''),
    inReplyTo: (raw['in_reply_to'] as string) ?? null,
    answers: (raw['answers'] as string) ?? null,
    subject: (raw['subject'] as string) ?? null,
    fromAddr: (raw['from_addr'] as string) ?? null,
    fromName: (raw['from_name'] as string) ?? null,
    ...sentAddresses(raw['recipients']),
    date: (raw['mail_date'] as string) ?? null,
    text: String(raw['body'] ?? ''),
    attachmentCount: Number(raw['attachment_count'] ?? 0),
    attachmentNames: stringList(raw['attachment_names']),
    folder: (raw['folder'] as string) ?? null,
    source: source === 'page' || source === 'mcp' ? source : 'poll',
    answeredKey: (raw['answered_key'] as string) ?? null,
    createdAt: String(raw['created_at'] ?? ''),
  };
}

/** Every recipient is one of the owner's own addresses (or there is none): nobody else was answered. */
export function toOwnOnly(recipients: readonly SentAddress[], own: readonly string[]): boolean {
  const mine = new Set(own.map((address) => address.trim().toLowerCase()));
  return recipients.every((r) => mine.has(r.address.trim().toLowerCase()));
}

/** A LIKE pattern for text that may hold the wildcards itself. */
export const likeEscape = (text: string): string => text.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * Whether a query names an address or the name that goes with it: a prefix of
 * the address, of a word of its local part or of its domain, or of a word of
 * the name (every word of a query of several, in any order); a name in
 * Chinese, Japanese or Korean, anywhere in it. The query is lowercased already.
 */
export function contactMatches(query: string, name: string, address: string): boolean {
  const addr = address.toLowerCase();
  if (addr.startsWith(query)) return true;
  const at = addr.lastIndexOf('@');
  const local = at > 0 ? addr.slice(0, at) : addr;
  const domain = at > 0 ? addr.slice(at + 1) : '';
  if (local.split(/[._+-]+/).some((part) => part.startsWith(query))) return true;
  if (domain.startsWith(query) || domain.split('.').some((part) => part.startsWith(query))) return true;
  const n = name.normalize('NFKC').toLowerCase().trim();
  if (!n) return false;
  if (n.startsWith(query) || (CJK.test(query) && n.includes(query))) return true;
  const words = n.split(/[\s,.;:'"()<>[\]@/_-]+/).filter(Boolean);
  const parts = query.split(/\s+/).filter(Boolean);
  return parts.length > 0 && parts.every((part) => words.some((word) => word.startsWith(part) || (CJK.test(part) && word.includes(part))));
}

/** How much one message adds to an address: one when new, halving every CONTACT_HALF_LIFE_DAYS. */
export function weightOf(at: string | null, now: number): number {
  const time = at ? Date.parse(at) : NaN;
  if (!Number.isFinite(time)) return 0.1;
  const days = Math.max(0, now - time) / 86_400_000;
  return 0.5 ** (days / CONTACT_HALF_LIFE_DAYS);
}

export function now(): string {
  return new Date().toISOString();
}

export function retrySeconds(name: string, fallback: number, maximum: number): number {
  const value = Number(envRaw(name, String(fallback)));
  return Number.isFinite(value) && value >= 1 ? Math.min(Math.floor(value), maximum) : fallback;
}

export function auditTargetValue(value: string | undefined): string | null {
  if (!value) return null;
  // Targets are identifiers for investigation, not a place to retain URL
  // query strings that may contain tracking values or bearer-like tokens.
  return value.replace(/[\r\n\t]+/g, ' ').replace(/[?].*$/s, '').slice(0, 1000) || null;
}

export function notificationRetryDelayMs(attempt: number): number {
  const baseSeconds = retrySeconds('OUTBOX_RETRY_BASE_SECONDS', 60, 86_400);
  const maxSeconds = retrySeconds('OUTBOX_RETRY_MAX_SECONDS', 3_600, 7 * 86_400);
  const safeAttempt = Math.max(1, Math.floor(attempt));
  return Math.min(maxSeconds, baseSeconds * 2 ** Math.min(safeAttempt - 1, 30)) * 1000;
}

export const ROW_COLUMNS = [
  'dedup_key', 'message_id', 'thread_key', 'account', 'account_label', 'subject', 'sender', 'sender_name',
  'folder', 'in_spam', 'importance', 'category', 'summary', 'reason', 'deadline',
  'decided_by', 'pushed', 'withheld', 'mail_date', 'attachments_json', 'verification_code', 'code_expires_at', 'handled_at', 'snoozed_until', 'created_at',
  'notify_at', 'taken_by', 'taken_until', 'handed_at', 'handed_by', 'handed_reason', 'handled_by', 'handled_note',
] as const;

export function parseAttachmentManifest(value: unknown): AttachmentManifest | null {
  if (typeof value !== 'string' || !value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<AttachmentManifest>;
    if (!parsed || !Array.isArray(parsed.items)) return null;
    const items = parsed.items.filter((item) => {
      if (!item || typeof item !== 'object') return false;
      const attachment = item as unknown as Record<string, unknown>;
      return typeof attachment['partId'] === 'string'
        && /^\d+(?:\.\d+)*$/.test(attachment['partId'])
        && typeof attachment['contentType'] === 'string'
        && typeof attachment['inline'] === 'boolean';
    }).slice(0, 100).map((item) => {
      const attachment = { ...(item as unknown as Record<string, unknown>) };
      // Recompute warnings from the stored filename and MIME metadata so older
      // rows gain the hints too and a persisted field cannot assert its own risk.
      delete attachment['safetyWarnings'];
      const safetyWarnings = attachmentSafetyWarnings({
        filename: typeof attachment['filename'] === 'string' ? attachment['filename'] : undefined,
        contentType: String(attachment['contentType']),
      });
      return {
        ...attachment,
        ...(safetyWarnings.length ? { safetyWarnings } : {}),
      } as unknown as AttachmentInfo;
    });
    return { items, truncated: parsed.truncated === true };
  } catch {
    return null;
  }
}

export function toRow(raw: Record<string, unknown>): MailRow {
  // Read here rather than stored: it depends on nothing but the subject and the sender, and the rule may improve.
  const mismatch = senderMismatch(String(raw['subject'] ?? ''), String(raw['sender'] ?? ''));
  return {
    dedupKey: String(raw['dedup_key'] ?? ''),
    messageId: (raw['message_id'] as string) ?? null,
    threadKey: (raw['thread_key'] as string) ?? null,
    account: String(raw['account'] ?? ''),
    accountLabel: (raw['account_label'] as string) ?? null,
    subject: (raw['subject'] as string) ?? null,
    sender: (raw['sender'] as string) ?? null,
    senderName: (raw['sender_name'] as string) ?? null,
    folder: (raw['folder'] as string) ?? null,
    inSpam: Boolean(raw['in_spam']),
    importance: (raw['importance'] as string) ?? null,
    category: (raw['category'] as string) ?? null,
    summary: (raw['summary'] as string) ?? null,
    reason: (raw['reason'] as string) ?? null,
    deadline: (raw['deadline'] as string) ?? null,
    decidedBy: (raw['decided_by'] as string) ?? null,
    pushed: Boolean(raw['pushed']),
    withheld: Boolean(raw['withheld']),
    mailDate: (raw['mail_date'] as string) ?? null,
    createdAt: String(raw['created_at'] ?? ''),
    handledAt: (raw['handled_at'] as string) ?? null,
    snoozedUntil: (raw['snoozed_until'] as string) ?? null,
    notifyAt: (raw['notify_at'] as string) ?? null,
    takenBy: (raw['taken_by'] as string) ?? null,
    takenUntil: (raw['taken_until'] as string) ?? null,
    handedAt: (raw['handed_at'] as string) ?? null,
    handedBy: (raw['handed_by'] as string) ?? null,
    handedReason: (raw['handed_reason'] as string) ?? null,
    handledBy: (raw['handled_by'] as string) ?? null,
    handledNote: (raw['handled_note'] as string) ?? null,
    ...(raw['snippet'] !== undefined ? { snippet: raw['snippet'] as string } : {}),
    ...(raw['verification_code'] ? { verificationCode: String(raw['verification_code']) } : {}),
    ...(raw['code_expires_at'] ? { codeExpiresAt: String(raw['code_expires_at']) } : {}),
    ...(mismatch ? { senderMismatch: mismatch } : {}),
    attachmentManifest: parseAttachmentManifest(raw['attachments_json']),
  };
}

export function toPushSubscription(raw: Record<string, unknown>): PushSubscriptionRow {
  return {
    endpoint: String(raw['endpoint'] ?? ''),
    p256dh: String(raw['p256dh'] ?? ''),
    auth: String(raw['auth'] ?? ''),
    // Anything but the narrower choice reads as the default one.
    level: raw['level'] === 'critical' ? 'critical' : 'warning',
    codes: Boolean(raw['codes']),
    lang: String(raw['lang'] ?? 'en'),
    label: (raw['label'] as string) ?? null,
    origin: (raw['origin'] as string) ?? null,
    createdAt: String(raw['created_at'] ?? ''),
    lastOkAt: (raw['last_ok_at'] as string) ?? null,
    failures: Number(raw['failures'] ?? 0),
    credential: String(raw['credential'] ?? ''),
  };
}

export const LOCAL_LABEL_MIGRATION_KEY = 'migrated_local_labels';
/** Set once the owner's earlier decisions have been read from the audit into seen.kept_at. */
export const KEPT_BACKFILL_KEY = 'migrated_kept_at';
/** Set once the letters stored twice before twins were recognised (see mergeStoredTwins) have been made one. */
export const SENT_TWINS_KEY = 'merged_sent_twins';
/** How far apart a letter as stored when it left and its copy in Sent may be dated and still be one letter. */
export const SENT_TWIN_WINDOW_MS = 15 * 60_000;
