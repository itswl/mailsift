/**
 * The record shapes the state store keeps and hands back. A leaf module:
 * every state submodule and most of the server reads mail through these.
 */
import type { AttachmentManifest, MailMessage } from '../../imap/message.js';
import type { TriageResult } from '../triage.js';
export interface MailRecord {
  messageId?: string;
  threadKey?: string;
  accountLabel?: string;
  sender?: string;
  senderName?: string;
  folder?: string;
  inSpam?: boolean;
  category?: string;
  summary?: string;
  reason?: string;
  deadline?: string;
  decidedBy?: string;
  mailDate?: string;
  snippet?: string;
  verificationCode?: string;
  /** When the mail said how long its code is good for. */
  codeExpiresAt?: string;
  attachmentManifest?: AttachmentManifest;
  /**
   * Where the message is in its folder: its UID, and the folder's UIDVALIDITY
   * that the UID belongs to. With these a message is fetched directly when it
   * is opened. Without them it has to be searched for, and some servers
   * answer a search for one message with the whole folder.
   */
  uid?: number;
  uidValidity?: string;
}

export interface MailRow {
  dedupKey: string;
  messageId: string | null;
  threadKey: string | null;
  account: string;
  accountLabel: string | null;
  subject: string | null;
  sender: string | null;
  senderName: string | null;
  folder: string | null;
  inSpam: boolean;
  importance: string | null;
  category: string | null;
  summary: string | null;
  reason: string | null;
  deadline: string | null;
  decidedBy: string | null;
  pushed: boolean;
  /**
   * Due a notification that was not sent because the owner had dealt with
   * the message already: answered it from another client, or marked it done
   * while its notification waited. Counted like pushed by the queue.
   */
  withheld: boolean;
  mailDate: string | null;
  createdAt: string;
  /** When the reader marked it dealt with, in the page or through feedback; null while it still needs them. */
  handledAt: string | null;
  /**
   * When the owner asked to be reminded of it (ISO 8601, UTC). Until then it
   * is out of the queue; from then on it is back in it, whatever it was
   * judged. Null when no reminder was asked for, or it was cancelled.
   */
  snoozedUntil: string | null;
  /**
   * When the owner is to be told of it, while that is still to come: the end
   * of the hold in which an agent has the first look, or of the time an agent
   * that took it may keep it. Null when nobody is waiting to be told.
   */
  notifyAt: string | null;
  /** The agent that has it (`agent:<name>`), and until when; null when nobody does. */
  takenBy: string | null;
  takenUntil: string | null;
  /** Set when an agent handed it to the owner: when, which agent, and why. */
  handedAt: string | null;
  handedBy: string | null;
  handedReason: string | null;
  /** Who settled it (`owner`, `agent:<name>` or `mailsift`), and what they said of it. */
  handledBy: string | null;
  handledNote: string | null;
  snippet?: string | null;
  /** Extracted one-time code, kept locally so the web view can show it. */
  verificationCode?: string;
  /** When the mail said how long its code is good for; and the service its subject names that its sender is not, when it names one. */
  codeExpiresAt?: string;
  senderMismatch?: string;
  attachmentManifest?: AttachmentManifest | null;
}

/** The fields of a row nobody has, was told of late, handed over or settled: for a row made up outside the store. */
export const NOBODYS = {
  notifyAt: null, takenBy: null, takenUntil: null, handedAt: null, handedBy: null, handedReason: null,
  handledBy: null, handledNote: null,
} as const;

export interface QueryOptions {
  sinceHours?: number;
  importance?: string;
  category?: string;
  spamOnly?: boolean;
  pushedOnly?: boolean;
  /** Only rows that carry an extracted verification code. */
  codesOnly?: boolean;
  account?: string;
  search?: string;
  limit?: number;
  beforeCreatedAt?: string;
  beforeDedupKey?: string;
}

export interface MailThread {
  threadKey: string;
  account: string;
  accountLabel: string | null;
  /** The received messages of the thread in the window. */
  messageCount: number;
  latest: MailRow;
  messages: MailRow[];
  /** The owner's own messages stored for this thread, whatever the window. */
  sentCount: number;
  /** When the owner last wrote in it, or null. */
  lastSentAt: string | null;
  /** Whether the latest word in the thread is the owner's: written after its latest received message. */
  lastWordYours: boolean;
}

/** One person a sent message went to, as its header named them. */
export interface SentAddress {
  name: string;
  address: string;
}

/** Where a stored sent message came from: the poll reading Sent, or a send from the page or through MCP. */
export type SentSource = 'poll' | 'page' | 'mcp';

/**
 * A message the owner sent, as it is stored for the conversation.
 *
 * Kept apart from `seen` on purpose. Everything that reads `seen` (the queue,
 * the digest, notifications, search, the model's thread context) is about
 * mail that arrived, and a sent message among those rows would leak into one
 * of them sooner or later.
 */
export interface SentRecord {
  account: string;
  accountLabel?: string | undefined;
  messageId: string;
  /** Computed exactly as for received mail, so a reply joins its conversation. */
  threadKey: string;
  inReplyTo?: string | undefined;
  /** The Message-ID this message answers: its In-Reply-To, else the last of its References. */
  answers?: string | undefined;
  subject: string;
  fromAddr: string;
  fromName?: string | undefined;
  to: SentAddress[];
  cc: SentAddress[];
  bcc: SentAddress[];
  /** When it was sent (ISO 8601), when that is known. */
  date?: string | undefined;
  /** What the owner wrote, without the quoted history, bounded. */
  text: string;
  attachmentCount: number;
  attachmentNames: string[];
  folder?: string | undefined;
  uid?: number | undefined;
  uidValidity?: string | undefined;
  source: SentSource;
}

export interface SentRow {
  id: number;
  account: string;
  accountLabel: string | null;
  messageId: string;
  threadKey: string;
  inReplyTo: string | null;
  answers: string | null;
  subject: string | null;
  fromAddr: string | null;
  fromName: string | null;
  to: SentAddress[];
  cc: SentAddress[];
  bcc: SentAddress[];
  date: string | null;
  text: string;
  attachmentCount: number;
  attachmentNames: string[];
  folder: string | null;
  source: SentSource;
  /** The received message this one took off the queue, when it did. */
  answeredKey: string | null;
  createdAt: string;
}

/** How far the poll has read one mailbox's Sent folder. */
export interface SentCursorRow {
  folder: string;
  uidValidity: string;
  /** The highest UID read; newer mail is fetched above it. */
  lastUid: number;
  /** The first look back still has messages below this UID to read (0: none). */
  backfillBelow: number;
  /** How many more the first look back may still read. */
  backfillLeft: number;
  /** How far back the first look reaches (ISO 8601). */
  backfillSince: string | null;
}

/** An address to suggest when writing, and why. */
export interface Contact {
  address: string;
  /** The most recent non-empty name seen with it; '' when there was none. */
  name: string;
  /** Messages the owner sent to it. */
  sent: number;
  /** Personal-looking messages received from it. */
  received: number;
  lastAt: string | null;
  /** `sent`: written to; `received`: only ever wrote. */
  source: 'sent' | 'received';
}

/** One message of a conversation, received or sent, as the reader and MCP show it. */
export type ConversationEntry =
  | { direction: 'in'; at: string; row: MailRow }
  | { direction: 'out'; at: string; sent: SentRow };

export interface MailActionAudit {
  account: string;
  messageId: string;
  action: string;
  sourceFolder?: string;
  destinationFolder?: string;
  success: boolean;
  error?: string;
  client?: string;
  createdAt: string;
}

export interface McpAuditEvent {
  action: string;
  client: string | null;
  target: string | null;
  success: boolean;
  createdAt: string;
}

export interface DeadLetterRow {
  deadKey: string;
  account: string;
  folder: string;
  uidValidity: string;
  uid: number;
  messageId: string | null;
  subject: string | null;
  reason: string;
  createdAt: string;
}

export interface CursorRow {
  account: string;
  folder: string;
  uidValidity: string;
  lastUid: number;
  updatedAt: string;
}

export interface NotificationOutboxRow {
  notificationKey: string;
  message: MailMessage;
  result: TriageResult;
  attempts: number;
  lastError: string | null;
  nextAttemptAt: string | null;
  createdAt: string;
}

/**
 * What the owner said about a message. `spam` and `not_spam` are said by
 * moving a message into the spam folder or out of it; a sender's spam counts
 * towards a never-important rule as a false positive does, unless the owner
 * has since said one of that sender's messages is not spam.
 */
export type FeedbackLabel = 'false_positive' | 'missed' | 'handled' | 'correct' | 'spam' | 'not_spam';

/** One browser that asked to be notified, and what it asked to be told. */
export interface PushSubscriptionRow {
  endpoint: string;
  /** base64url, as PushSubscription.toJSON() gives them. */
  p256dh: string;
  auth: string;
  /** `critical` is critical mail only; `warning` adds warnings. */
  level: 'critical' | 'warning';
  /** Whether a verification code is sent, with the code in it. */
  codes: boolean;
  lang: string;
  label: string | null;
  /** The origin the page was on when it subscribed, for the push service's contact claim. */
  origin: string | null;
  createdAt: string;
  lastOkAt: string | null;
  /** Deliveries that failed in a row since the last one that worked. */
  failures: number;
  /** A mark of the token the subscribing session held, never the token; '' when none was required. */
  credential: string;
}

/** A place in the judged mail, ordered by when a row was filed and then by its key. */
export interface RowCursor {
  createdAt: string;
  dedupKey: string;
}

/**
 * The moment the "needs you" queue starts from.
 *
 * Mail judged before the queue existed was never offered to anyone as a
 * to-do, so on an upgrade it would arrive as weeks of backlog nobody asked
 * for. The queue therefore only holds what was filed after this instant.
 */
