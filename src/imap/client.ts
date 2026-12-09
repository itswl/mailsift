/**
 * IMAP engine: one mail-fetching path for three authentication methods.
 *
 * Two lessons from the Python implementation must remain:
 *
 * 1. Never set \Seen. ImapFlow fetch uses peek semantics by default.
 * 2. IMAP `UID n:*` returns at least one message, even when its UID is below n.
 *    Filter the search result client-side or the last message repeats every poll.
 */
import { createHash } from 'node:crypto';
import type { FetchMessageObject, ImapFlow, ListResponse } from 'imapflow';
import { connect, connectInteractive, imapErrorText, withSession } from './connection.js';
import { resolveFolders, toFolder, type Folder } from './folders.js';
import {
  extractAttachmentManifest, extractBody, fallbackMessageId, findBodyParts, findTextBodyPart, htmlToText, normalizeDate,
  type AttachmentInfo, type AttachmentManifest, type MailMessage, type MessageStructure,
} from './message.js';
import {
  authservTrust, mailboxAuthHeaders, MAX_HTML_BYTES, parseAuthenticationResults, parseReadable, slimSource,
  type ReadableAuth, type ReadableMessage,
} from './readable.js';
import {
  inspectLinkRisks,
  scanAttachment,
  type AttachmentScanReport,
  type LinkRiskReport,
} from '../security.js';
import type { Account } from '../config.js';
import { getLogger } from '../logger.js';
import { transferAllowanceMs } from '../smtp.js';

// Getting a connection lives in connection.ts; these names are still offered from here.
export {
  connect, connectAttempts, imapErrorText, isTransientConnectError, retryDelayMs, ShuttingDownError, type ConnectOptions,
} from './connection.js';

const log = getLogger('imap');

export interface FolderCursor {
  /** A changed UIDVALIDITY means the server rebuilt the mailbox and invalidated the cursor. */
  uidValidity: string;
  lastUid: number;
}

export interface MessageBudget {
  remaining: number;
}

export interface FetchFailure {
  folder: string;
  uidValidity: string;
  uid: number;
  subject: string;
  messageId: string;
  reason: string;
}

function intEnv(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

export function selectFetchUids(found: readonly number[], floor: number, limit: number): number[] {
  return [...found]
    .filter((uid) => uid > floor)
    .sort((a, b) => a - b)
    .slice(0, Math.max(0, limit));
}

export function isOversizedLookback(found: readonly number[], limit: number): boolean {
  return found.length > limit;
}

/**
 * A mailbox's folders. Asked once per connection and remembered for a minute:
 * the reader's kept connection would otherwise ask again before every
 * message, and folders do not come and go at that rate.
 */
const LIST_TTL_MS = 60_000;
const listed = new WeakMap<ImapFlow, { at: number; entries: ListResponse[] }>();

export async function listFolders(client: ImapFlow): Promise<ListResponse[]> {
  const known = listed.get(client);
  if (known && Date.now() - known.at < LIST_TTL_MS) return known.entries;
  const entries = await client.list();
  listed.set(client, { at: Date.now(), entries });
  return entries;
}

export interface MailboxFolderInfo {
  /** Decoded IMAP path; this is the value accepted by mailbox commands. */
  path: string;
  name: string;
  delimiter: string;
  flags: string[];
  specialUse: string | null;
  specialUseSource: ListResponse['specialUseSource'] | null;
  selectable: boolean;
  subscribed: boolean;
}

/**
 * Discover folder metadata through IMAP LIST. This does not open a folder or
 * change message flags or contents.
 */
export async function discoverMailboxFolders(
  account: Account, options: { interactive?: boolean } = {},
): Promise<MailboxFolderInfo[]> {
  // Someone waiting on the settings page gets one quick attempt, not a poll's patient retries.
  const client = options.interactive
    ? await connectInteractive(account, { attempts: 1, attemptMs: 20_000 })
    : await connect(account);
  try {
    const entries = await listFolders(client);
    return entries
      .map((entry) => {
        const folder = toFolder(entry);
        return {
          path: folder.path,
          name: entry.name,
          delimiter: entry.delimiter,
          flags: [...folder.flags].sort(),
          specialUse: entry.specialUse ?? null,
          specialUseSource: entry.specialUseSource ?? null,
          selectable: folder.selectable,
          subscribed: entry.subscribed,
        };
      })
      .sort((left, right) => left.path.localeCompare(right.path));
  } finally {
    await client.logout().catch(() => undefined);
  }
}

export async function targetFolders(client: ImapFlow, account: Account): Promise<Folder[]> {
  return resolveFolders(await listFolders(client), account.folders);
}

/** A folder to look for one message in. */
interface LookupFolder extends Folder {
  /**
   * Named by the caller rather than by configuration. If it cannot be opened
   * (renamed or removed since) the lookup moves on to the configured folders
   * instead of failing.
   */
  optional?: boolean;
}

type MailboxLock = Awaited<ReturnType<ImapFlow['getMailboxLock']>>;

/**
 * Where a message was last known to be.
 *
 * The folder alone is where to look first. With the UID and the folder's
 * UIDVALIDITY as well, the message is fetched directly and only checked,
 * not searched for. That matters on servers whose search cannot be trusted:
 * QQ answers a header search for a Message-ID with nothing and a text search
 * with every message in the folder.
 */
export interface MessageHint {
  folder?: string;
  uid?: number;
  uidValidity?: string;
  /**
   * Look for the Message-ID in the header alone, never in the text of the
   * messages: on servers whose text search matches parts of words, whether
   * such a search finds anything says whether some message holds those
   * characters (a code, a digit at a time). For a caller who may not see codes.
   */
  headerOnly?: boolean;
  /**
   * The message is exactly there or nowhere: a live handle names one UID in
   * one folder, as the mailbox listed it. The folder must still exist, its
   * UIDVALIDITY must be the one the handle has and the UID must still carry
   * the handle's Message-ID (or none, for a message that has none). Nothing
   * is searched for and no other folder is looked in: a handle that no
   * longer fits is refused with a LiveMailError, never followed by guess.
   */
  exact?: boolean;
  /**
   * The sender of the stored record being looked for, by its key. The record's
   * message is at its remembered UID (`uid` in `folder`, at `uidValidity`);
   * found anywhere else by its Message-ID, it is the record's only when its
   * envelope From is this address. Another message with the same Message-ID
   * (a copy, or a look-alike a sender wrote) is not taken for it: the lookup
   * finds nothing rather than the wrong message.
   */
  sender?: string;
  /**
   * For a live handle to a message whose Message-ID was too long to carry:
   * the digest of that Message-ID (messageIdDigest), compared instead of it.
   */
  idDigest?: string;
  /**
   * With `exact`, for an action: the lookup of a stored record this message
   * may be (a record's whereabouts, with its sender), which no listing tied.
   * Under the action's lock, the record's own lookup is run with it, and the
   * result says whether it picks this very message (recordPicks).
   */
  recordHint?: MessageHint;
}

/** A Message-ID too long to carry in a live handle, as one fixed-length string. */
export function messageIdDigest(messageId: string): string {
  return createHash('sha256').update(messageId, 'utf8').digest('base64url');
}

/** Whether a message fetched at a live handle's place is the one it names: by its Message-ID, or by that id's digest. */
function exactlyIt(raw: FetchMessageObject | false | undefined, messageId: string, hint: MessageHint): raw is FetchMessageObject {
  if (!hint.idDigest) return sameMessage(raw, messageId);
  return Boolean(raw) && messageIdDigest((raw as FetchMessageObject).envelope?.messageId?.trim() ?? '') === hint.idDigest;
}

/**
 * The message named, found at a handle's place (exactly it) or by its key
 * (see matchesId). `remembered`: the UID the record remembers in the folder
 * now selected (hintedUid), where a message stored without a Message-ID is
 * known by its place (see ownWithoutId).
 */
function isTheMessage(
  account: Account, raw: FetchMessageObject | false | undefined, messageId: string, hint: MessageHint, remembered: number | undefined,
): raw is FetchMessageObject {
  if (hint.exact) return exactlyIt(raw, messageId, hint);
  if (!raw) return false;
  const found: FetchMessageObject = raw;
  return matchesId(account, found, messageId) || (found.uid === remembered && ownWithoutId(found, messageId, hint));
}

/**
 * A message stored without a Message-ID, found at the record's remembered
 * place: none there either, and from the record's sender. The id made up for
 * it was made at the UID it had when it was stored; once mailsift has moved
 * it, its place is what says it is the same message.
 */
function ownWithoutId(raw: FetchMessageObject, messageId: string, hint: MessageHint): boolean {
  return GENERATED_ID.test(messageId) && Boolean(hint.sender) && !(raw.envelope?.messageId?.trim()) && fromSender(raw, hint);
}

/** A Message-ID the poller made up for a message without one (see fallbackMessageId): it names one UID in one folder. */
const GENERATED_ID = /^<generated-[0-9a-f]{32}@mailsift>$/;

/**
 * Whether a fetched message is the one named: by its Message-ID, or, for a
 * message stored without one, by the id the poller made up for it there.
 */
function matchesId(account: Account, raw: FetchMessageObject | false | undefined, messageId: string): boolean {
  if (!raw) return false;
  const found: FetchMessageObject = raw;
  if ((found.envelope?.messageId?.trim() ?? '') === messageId) return true;
  return GENERATED_ID.test(messageId) && pollerIdOf(account, found.envelope, found.uid) === messageId;
}

/** Whether a message found by its Message-ID away from the record's remembered place is the record's: its From is the record's sender. */
function fromSender(raw: FetchMessageObject, hint: MessageHint): boolean {
  return !hint.sender || firstAddress(raw.envelope?.from).address === hint.sender;
}

/**
 * A message named by a live handle that is no longer where the handle says.
 *
 * - `folder`: the folder is gone, or cannot be opened.
 * - `stale`: the folder was rebuilt (another UIDVALIDITY), so its UIDs name other messages now.
 * - `moved`: the UID is gone, or now carries another Message-ID.
 * - `cursor`: a page asked for after a place in a folder that was rebuilt since.
 */
export class LiveMailError extends Error {
  constructor(readonly code: 'folder' | 'stale' | 'moved' | 'cursor', message: string) {
    super(message);
    this.name = 'LiveMailError';
  }
}

/**
 * Whether what the server fetched is the message asked for, by its
 * Message-ID as the server has it. '' asks for a message that has none,
 * which only a live handle does: it is then the UID alone that names it.
 */
function sameMessage(raw: FetchMessageObject | false | undefined, messageId: string): raw is FetchMessageObject {
  return Boolean(raw) && ((raw as FetchMessageObject).envelope?.messageId?.trim() ?? '') === messageId;
}

/** The folder a live handle names, as the server lists it now; refused when it is gone. */
export function exactFolder(entries: readonly ListResponse[], path: string | undefined): Folder {
  const found = entries.find((entry) => entry.path === path) ?? entries.find((entry) => entry.pathAsListed === path);
  const folder = found ? toFolder(found) : undefined;
  if (!folder || !folder.selectable) throw new LiveMailError('folder', `no such folder: ${String(path ?? '').slice(0, 200)}`);
  return folder;
}

/** A folder name, as before, or the fuller hint. */
export type LookupHint = string | MessageHint | undefined;

function hintOf(hint: LookupHint): MessageHint {
  if (typeof hint === 'string') return hint.trim() ? { folder: hint.trim() } : {};
  return hint ?? {};
}

/** The UIDVALIDITY of the folder now selected. */
export function selectedValidity(client: ImapFlow): string {
  const mailbox = client.mailbox;
  return typeof mailbox === 'object' && mailbox ? String(mailbox.uidValidity ?? '') : '';
}

/**
 * The UID the hint gives for the folder now selected, when it can still be
 * believed: the hint is for this folder and the folder has not been rebuilt
 * since. Whoever uses it still checks the Message-ID of what comes back.
 */
function hintedUid(client: ImapFlow, folder: Folder, hint: MessageHint): number | undefined {
  if (!hint.uid || hint.uid <= 0 || !hint.uidValidity) return undefined;
  if (hint.folder !== folder.path && hint.folder !== folder.rawPath) return undefined;
  return selectedValidity(client) === hint.uidValidity ? hint.uid : undefined;
}

/**
 * Put a folder the caller last saw the message in ahead of the configured ones.
 *
 * Pure, so the order can be checked without a server. The hint may name a
 * folder outside the configured set: a message archived or moved to the trash
 * from the web view is no longer where the poller found it, and without the
 * hint it could not be opened again. A hint that names nothing selectable is
 * ignored rather than trusted.
 */
export function orderLookupFolders(
  entries: readonly ListResponse[],
  configured: readonly Folder[],
  folderHint?: string,
): LookupFolder[] {
  const hint = folderHint?.trim();
  if (!hint) return [...configured];
  const first = configured.find((folder) => folder.path === hint || folder.rawPath === hint);
  if (first) return [first, ...configured.filter((folder) => folder !== first)];
  const listed = entries.map(toFolder);
  const hinted = listed.find((folder) => folder.path === hint || folder.rawPath === hint)
    ?? listed.find((folder) => folder.path.toLowerCase() === hint.toLowerCase());
  if (!hinted || !hinted.selectable) return [...configured];
  return [{ ...hinted, optional: true }, ...configured.filter((folder) => folder.path !== hinted.path)];
}

async function lookupFolders(client: ImapFlow, account: Account, hint?: LookupHint): Promise<LookupFolder[]> {
  if (hintOf(hint).exact) return [exactFolder(await listFolders(client), hintOf(hint).folder)];
  const folderHint = hintOf(hint).folder;
  // Without a hint this is exactly targetFolders, one LIST and the same order.
  if (!folderHint?.trim()) return targetFolders(client, account);
  const entries = await listFolders(client);
  return orderLookupFolders(entries, resolveFolders(entries, account.folders), folderHint);
}

/** Lock a folder, or return nothing when an optional one cannot be opened. */
async function lockFolder(client: ImapFlow, folder: LookupFolder, readOnly: boolean): Promise<MailboxLock | undefined> {
  try {
    return await client.getMailboxLock(folder.path, { readOnly });
  } catch (error) {
    if (!folder.optional) throw error;
    log.info(`Hinted folder ${folder.path} could not be opened; trying the configured folders: ${imapErrorText(error).slice(0, 160)}`);
    return undefined;
  }
}

export function firstAddress(input: unknown): { name: string; address: string } {
  const list = (input ?? []) as Array<{ name?: string; address?: string }>;
  const head = list[0];
  return { name: head?.name?.trim() ?? '', address: (head?.address ?? '').toLowerCase() };
}

function parseHeaderValues(raw: Buffer | undefined): Map<string, string[]> {
  const unfolded = (raw?.toString('utf8') ?? '').replace(/\r?\n[ \t]+/g, ' ');
  const values = new Map<string, string[]>();
  for (const line of unfolded.split(/\r?\n/)) {
    const separator = line.indexOf(':');
    if (separator <= 0) continue;
    const name = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();
    const existing = values.get(name);
    if (existing) existing.push(value);
    else values.set(name, [value]);
  }
  return values;
}

function addressDomain(address: string): string | undefined {
  const separator = address.lastIndexOf('@');
  if (separator <= 0 || separator === address.length - 1) return undefined;
  return address.slice(separator + 1).trim().replace(/\.$/, '').toLowerCase() || undefined;
}

function attachmentWarningDetail(code: NonNullable<AttachmentInfo['safetyWarnings']>[number]): string {
  switch (code) {
    case 'executable_or_installer': return 'Executable or installer file type; only its metadata was checked.';
    case 'script_or_shortcut': return 'Script or shortcut file type; only its metadata was checked.';
    case 'macro_enabled_document': return 'Macro-enabled document type; only its metadata was checked.';
    case 'active_content': return 'HTML or SVG active-content type; only its metadata was checked.';
    case 'archive_not_scanned': return 'Archive or disk-image contents were not inspected.';
  }
}

/** The Message-IDs of a header block's References line, in order, as written. */
/** The OTP-Token header as sent (draft-goto-otp-token): the code, and nothing after a semicolon. */
export function otpTokenHeader(headers: string): string | undefined {
  return /^otp-token:[ \t]*([^\r\n;]+)/im.exec(headers)?.[1]?.trim() || undefined;
}

export function referenceIds(headers: string): string[] {
  const match = /^references:\s*([^\r\n]*(?:\r?\n[ \t]+[^\r\n]*)*)/im.exec(headers);
  return (match?.[1]?.match(/<[^>\s]+>/g) ?? []).map((id) => id.trim());
}

function threadReference(headers: string): string | undefined {
  return referenceIds(headers)[0]?.toLowerCase();
}

/**
 * The key a message's conversation is stored under: the mailbox, and the
 * first message of the thread as its References name it, else the one it
 * answers, else itself. Received and sent mail are keyed the same way, so an
 * answer lands in the conversation it answers.
 */
export function threadKeyOf(username: string, headers: string, inReplyTo: string | undefined, messageId: string): string {
  const root = threadReference(headers) || inReplyTo?.trim().toLowerCase() || messageId.toLowerCase();
  return `${username}|${root}`;
}

function attachmentMaxBytes(): number {
  const fallback = 10 * 1024 * 1024;
  const hardMax = 100 * 1024 * 1024;
  const value = Number(process.env.MCP_ATTACHMENT_MAX_BYTES ?? fallback);
  return Number.isFinite(value) && value > 0 ? Math.max(1, Math.min(Math.floor(value), hardMax)) : fallback;
}

function attachmentScanMaxBytes(): number {
  const fallback = 1024 * 1024;
  const hardMax = 4 * 1024 * 1024;
  const value = Number(process.env.MCP_ATTACHMENT_SCAN_BYTES ?? fallback);
  return Number.isFinite(value) && value > 0 ? Math.max(1, Math.min(Math.floor(value), hardMax)) : fallback;
}

function safetyBodyMaxBytes(): number {
  const fallback = 256 * 1024;
  const hardMax = 1024 * 1024;
  const value = Number(process.env.MCP_SAFETY_BODY_BYTES ?? fallback);
  return Number.isFinite(value) && value > 0 ? Math.max(1, Math.min(Math.floor(value), hardMax)) : fallback;
}

export class AttachmentTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`attachment exceeds MCP_ATTACHMENT_MAX_BYTES=${maxBytes}`);
    this.name = 'AttachmentTooLargeError';
  }
}

export class AttachmentNotFoundError extends Error {
  constructor(partId: string) {
    super(`attachment part not found: ${partId}`);
    this.name = 'AttachmentNotFoundError';
  }
}

export interface AttachmentManifestLookup {
  folder: string;
  manifest: AttachmentManifest;
}

export interface MailSafetyFinding {
  code: string;
  severity: 'info' | 'caution' | 'warning';
  detail: string;
  attachment?: string;
  /** Host only for link findings; paths and query parameters are omitted. */
  linkHost?: string;
}

export interface MailSafetyReport {
  account: string;
  messageId: string;
  folder: string;
  spamSignals: {
    inSpamFolder: boolean;
    bulkHeaders: string[];
    precedence: string | null;
  };
  senderSignals: {
    fromAddress: string;
    replyToAddresses: string[];
    replyToDomainMismatch: boolean;
    /**
     * What the mailbox's own provider reported about the sender, as the
     * reading view shows it. mailsift checks no signature itself, and
     * `result` is "none" when the provider is not one it can recognise the
     * header of, or said nothing.
     */
    authentication: ReadableAuth;
  };
  attachments: AttachmentInfo[];
  attachmentsTruncated: boolean;
  links: LinkRiskReport;
  findings: MailSafetyFinding[];
  limitations: string;
}

export interface DownloadedAttachment {
  metadata: AttachmentInfo;
  content: Buffer;
  /** Fetched as stored: the character set a text part's bytes are in, as its headers say. */
  charset?: string;
}

interface DownloadedPrefix {
  content: Buffer;
  truncated: boolean;
}

/**
 * What may be asked for a message: by the page, and by an MCP caller holding
 * the write credential, which is given what the page has. Marking, starring,
 * and moving: to a folder by name, or to the mailbox's own archive, inbox or
 * bin; into its spam folder, and out of it to the inbox (not_spam, which
 * applies only to a message in the spam folder).
 */
export const MAIL_ACTIONS = ['mark_read', 'mark_unread', 'star', 'unstar', 'move', 'archive', 'inbox', 'trash', 'spam', 'not_spam'] as const;
export type MailAction = (typeof MAIL_ACTIONS)[number];

export interface MailActionResult {
  action: WebMailAction;
  account: string;
  messageId: string;
  sourceFolder: string;
  /** The message was in the destination already, so nothing was moved (archived twice, say). */
  already?: boolean;
  destinationFolder?: string;
  /** Set with destinationFolder: whether the message now sits in a spam folder. */
  destinationIsSpam?: boolean;
  /** Set when the message now sits in the bin, or in a folder inside it, however it was put there. */
  destinationIsTrash?: boolean;
  /** Where the message landed, when the server said: its new UID and that folder's UIDVALIDITY. */
  destinationUid?: number;
  destinationUidValidity?: string;
  /**
   * The id the poller would store the message under where it landed (see
   * pollerIdOf), when that can be known: so a message the owner filed there
   * is not taken for new mail.
   */
  destinationId?: string;
  /**
   * The message acted on, as found: its UID in the source folder, that
   * folder's UIDVALIDITY and the address its envelope is from. A stored
   * record's books follow the action only when this is the record's own
   * message (see keepBooks).
   */
  sourceUid?: number;
  sourceUidValidity?: string;
  sourceFrom?: string;
  /** Asked with MessageHint.recordHint: whether that record's own lookup picked the message acted on. */
  recordPicks?: boolean;
}

export class MailActionError extends Error {
  constructor(readonly code: 'invalid_action' | 'invalid_destination' | 'not_found' | 'not_applicable' | 'failed', message: string) {
    super(message);
    this.name = 'MailActionError';
  }
}

async function extractLargeMessageBody(
  client: ImapFlow,
  uid: number,
  structure: FetchMessageObject['bodyStructure'],
  maxBytes: number,
): Promise<{ body: string; hasAttachments: boolean }> {
  const part = findTextBodyPart(structure);
  if (!part) return { body: '', hasAttachments: false };

  const download = await client.download(uid, part.partId, { uid: true, maxBytes: maxBytes + 1 });
  if (!download.content) return { body: '', hasAttachments: false };
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of download.content) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) {
      download.content.destroy();
      throw new Error(`text body part ${part.partId} exceeds MAX_MESSAGE_SOURCE_BYTES=${maxBytes}`);
    }
    chunks.push(buffer);
  }

  const decoded = Buffer.concat(chunks, size).toString('utf8');
  const text = part.contentType === 'text/plain' ? decoded : htmlToText(decoded);
  return { body: text.replace(/\s+/g, ' ').trim(), hasAttachments: false };
}

/** Find candidate UIDs in the currently selected folder and confirm exact IDs at fetch time. */
async function searchMessageUids(
  client: ImapFlow, account: Account, messageId: string, folder?: Folder, hint: MessageHint = {},
): Promise<number[]> {
  // 0. A live handle: that UID, in this folder as it was, carrying that Message-ID, or nothing at all.
  if (hint.exact) return [await exactUid(client, messageId, hint)];

  // 1. Where it was last seen. One small fetch settles it, and no search runs.
  const remembered = folder ? hintedUid(client, folder, hint) : undefined;
  if (remembered !== undefined) {
    const one = await client.fetchOne(String(remembered), { uid: true, envelope: true }, { uid: true });
    if (one && (matchesId(account, one, messageId) || ownWithoutId(one, messageId, hint))) return [remembered];
  }
  // A made-up id names the one UID it was made for: no other message, here or anywhere, carries it.
  if (GENERATED_ID.test(messageId)) return [];

  // Found by its Message-ID away from where the record was, a message is the
  // record's only when it is from the record's sender (see MessageHint.sender).
  const fromRecordSender = async (uids: number[]): Promise<number[]> => {
    if (!hint.sender || !uids.length) return uids;
    const kept: number[] = [];
    for await (const raw of client.fetch(uids, { uid: true, envelope: true }, { uid: true })) {
      if (matchesId(account, raw, messageId) && fromSender(raw, hint)) kept.push(raw.uid);
    }
    return kept;
  };

  // 2. The header search, which is exact on the servers that implement it.
  const headerFound = await client.search({ header: { 'message-id': messageId } }, { uid: true });
  if (Array.isArray(headerFound) && headerFound.length) return fromRecordSender(headerFound);

  // 3. A text search, for servers without a header search. A short answer is
  //    taken as it is; every caller checks the Message-ID of what it fetches.
  //    Not for a caller who may not see codes (see MessageHint.headerOnly).
  const textFound = hint.headerOnly ? [] : await client.search({ text: messageId }, { uid: true });
  let candidates = Array.isArray(textFound) ? textFound : [];
  if (candidates.length > 0 && candidates.length <= TRUSTED_SEARCH_HITS) return fromRecordSender(candidates);

  const maxCandidates = intEnv('MCP_LIVE_SEARCH_MAX_MESSAGES', 500);
  const overLimit = (): Error => new Error(`live IMAP search exceeds MCP_LIVE_SEARCH_MAX_MESSAGES (${maxCandidates})`);
  let cutShort = false;
  if (candidates.length === 0) {
    // 4. Nothing at all: go through the recent mail of the folder.
    const lookbackDays = intEnv('MCP_LIVE_LOOKBACK_DAYS', 90);
    const broad = await client.search(
      { since: new Date(Date.now() - lookbackDays * 86_400_000) },
      { uid: true },
    );
    candidates = Array.isArray(broad) ? broad : [];
    if (candidates.length > maxCandidates) throw overLimit();
  } else if (candidates.length > maxCandidates) {
    // A long answer to a search for one id is a server answering with the
    // folder (QQ does). The newest are where a message someone is opening
    // will be, so those are gone through and the rest are not.
    candidates = [...candidates].sort((a, b) => a - b).slice(-maxCandidates);
    cutShort = true;
  }

  // Either way these are candidates, not hits: only their envelopes are
  // read here, so that no caller fetches the body of a whole folder to find
  // one message in it.
  const matching: number[] = [];
  for await (const raw of client.fetch(candidates, { uid: true, envelope: true }, { uid: true })) {
    if (matchesId(account, raw, messageId) && fromSender(raw, hint)) matching.push(raw.uid);
  }
  // Not among the ones looked at is not the same as not there: say the
  // search was too large, as the lookback does, rather than that it is gone.
  if (!matching.length && cutShort) throw overLimit();
  return matching;
}

/** Whether a stored record's own lookup (by its whereabouts and sender, in the folder now selected) picks this UID first. */
async function picksIt(
  client: ImapFlow, account: Account, messageId: string, folder: LookupFolder, recordHint: MessageHint, uid: number,
): Promise<boolean> {
  try {
    const uids = await searchMessageUids(client, account, messageId, folder, { ...recordHint, exact: false });
    return uids.length > 0 && Math.min(...uids) === uid;
  } catch {
    return false;
  }
}

/**
 * The UID a live handle names in the folder now selected, once it is known
 * to still be that message; a LiveMailError otherwise.
 */
async function exactUid(client: ImapFlow, messageId: string, hint: MessageHint): Promise<number> {
  return (await exactMessage(client, messageId, hint)).uid;
}

/** The same, with the envelope it was told apart by, so whoever acts on it need not fetch it again. */
async function exactMessage(client: ImapFlow, messageId: string, hint: MessageHint): Promise<FetchMessageObject> {
  if (!hint.uid || hint.uid <= 0 || !hint.uidValidity) throw new LiveMailError('moved', 'the handle names no message');
  if (selectedValidity(client) !== hint.uidValidity) {
    throw new LiveMailError('stale', 'the folder was rebuilt since it was listed; its UIDs name other messages now');
  }
  const one = await client.fetchOne(String(hint.uid), { uid: true, envelope: true }, { uid: true });
  if (!one || one.uid !== hint.uid || !exactlyIt(one, messageId, hint)) {
    throw new LiveMailError('moved', 'the message is no longer where the folder listed it');
  }
  return one;
}

/**
 * The id the poller stores a message under, were it to fetch it at this UID:
 * its Message-ID, or the one made up for a message that has none (see
 * fallbackMessageId), which depends on the UID.
 */
export function pollerIdOf(account: Account, envelope: FetchMessageObject['envelope'], uid: number | undefined): string | undefined {
  const messageId = envelope?.messageId?.trim();
  if (messageId) return messageId;
  if (!uid) return undefined;
  return fallbackMessageId(account.username, {
    date: normalizeDate(envelope?.date), subject: envelope?.subject ?? '', from: firstAddress(envelope?.from).address, uid,
  });
}

/** More hits than this for one Message-ID is not an answer to believe. */
const TRUSTED_SEARCH_HITS = 3;

async function toMailMessage(
  raw: FetchMessageObject,
  account: Account,
  folder: Folder,
  parsedBody?: { body: string; hasAttachments: boolean; structure?: MessageStructure },
  uidValidity?: string,
): Promise<MailMessage> {
  const envelope = raw.envelope;
  const from = firstAddress(envelope?.from);
  const headers = raw.headers?.toString('utf8') ?? '';
  const otpToken = otpTokenHeader(headers);
  const read = parsedBody ?? await extractBody(raw.source);
  const { body, hasAttachments } = read;
  const attachmentManifest = extractAttachmentManifest(raw.bodyStructure);

  const messageId =
    envelope?.messageId?.trim() ||
    fallbackMessageId(account.username, {
      date: normalizeDate(envelope?.date),
      subject: envelope?.subject ?? '',
      from: from.address,
      uid: raw.uid,
    });

  return {
    account: account.username,
    accountLabel: account.name,
    provider: account.provider,
    folder: folder.path,
    inSpam: folder.isSpam,
    uid: raw.uid,
    ...(uidValidity ? { uidValidity } : {}),
    messageId,
    subject: envelope?.subject?.trim() ?? '',
    fromAddr: from.address,
    fromName: from.name,
    toAddrs: ((envelope?.to ?? []) as Array<{ address?: string }>)
      .map((a) => (a.address ?? '').toLowerCase())
      .filter(Boolean),
    date: normalizeDate(envelope?.date),
    body,
    threadKey: threadKeyOf(account.username, headers, envelope?.inReplyTo, messageId),
    ...(otpToken ? { otpToken } : {}),
    ...(read.structure ? { structure: read.structure } : {}),
    hasAttachments: hasAttachments || attachmentManifest.items.length > 0 || attachmentManifest.truncated,
    attachmentManifest,
    listUnsubscribe: /^list-unsubscribe:/im.test(headers),
  };
}

/**
 * Where the folder ended as it was opened: the UID of its newest message then,
 * or 0 when it was empty. imapflow keeps its mailbox object up to date as the
 * server reports mail arriving, so this is worked out from what it said at the
 * opening, before a first check looks back: mail that arrives meanwhile is
 * then past it, and read as new. UIDNEXT less one, when that holds at least as
 * many UIDs as the folder had messages; a folder that had none, 0; else the
 * last message's UID, asked for. A failure to say is returned, not thrown:
 * it matters only when the look back finds nothing.
 */
async function folderEnd(client: ImapFlow, opened: { uidNext?: number; exists?: number }): Promise<number | Error> {
  const { uidNext, exists } = opened;
  if (uidNext !== undefined && Number.isSafeInteger(uidNext) && uidNext >= 1 && uidNext - 1 >= (exists ?? 0)) return uidNext - 1;
  if (exists === 0) return 0;
  try {
    const last = await client.fetchOne('*', { uid: true });
    if (last && Number.isSafeInteger(last.uid) && last.uid >= 1) return last.uid;
    return new Error('the server did not say which message is its newest');
  } catch (error) {
    return new Error(`the server did not say which message is its newest: ${imapErrorText(error)}`, { cause: error });
  }
}

/** Fetch messages after the folder cursor and return the messages plus new cursor. */
export async function fetchNew(
  client: ImapFlow,
  account: Account,
  folder: Folder,
  cursor: FolderCursor | undefined,
  budget?: MessageBudget,
): Promise<{ messages: MailMessage[]; cursor: FolderCursor | undefined; failures: FetchFailure[] }> {
  // readOnly: this tool observes and does not modify mailbox state.
  const lock = await client.getMailboxLock(folder.path, { readOnly: true });
  try {
    const mailbox = client.mailbox;
    const uidValidity = typeof mailbox === 'object' ? String(mailbox.uidValidity ?? '') : '';
    const lookbackDays = intEnv('INITIAL_LOOKBACK_DAYS', 3);
    const maxPerPoll = intEnv('MAX_MESSAGES_PER_POLL', 200);

    const fresh = !cursor || cursor.uidValidity !== uidValidity;
    if (cursor && fresh) {
      log.warn(`UIDVALIDITY changed (${cursor.uidValidity} -> ${uidValidity}); using date lookback`);
    }
    // On a first check, where the folder ended as it was opened (see folderEnd), before anything else is asked.
    const end = fresh
      ? await folderEnd(client, typeof mailbox === 'object' && mailbox
        ? { ...(typeof mailbox.uidNext === 'number' ? { uidNext: mailbox.uidNext } : {}), ...(typeof mailbox.exists === 'number' ? { exists: mailbox.exists } : {}) }
        : {})
      : 0;

    const floor = fresh ? 0 : cursor.lastUid;
    const since = new Date(Date.now() - lookbackDays * 86_400_000);
    const found = await client.search(fresh ? { since } : { uid: `${floor + 1}:*` }, { uid: true });
    // Refused (or asked of no open folder), a first look back has said nothing: no cursor is made from it, and the
    // next poll looks again.
    if (!Array.isArray(found) && fresh) throw new Error('the look back for recent mail was refused');
    const foundUids = found || [];

    // `UID n:*` can include the last message as a fallback. Filter again here.
    // Take the oldest batch so a cap cannot skip older mail.
    const maxLookback = intEnv('MAX_MESSAGES_PER_LOOKBACK', 500);
    let limit = Math.min(maxPerPoll, budget?.remaining ?? maxPerPoll);
    if (fresh && isOversizedLookback(foundUids, maxLookback)) {
      // Do not advance past an oversized initial backlog. Fetch the oldest
      // bounded chunk instead; the returned cursor turns the next poll into a
      // normal UID-incremental poll, so every message is eventually covered.
      limit = Math.min(limit, maxLookback);
      log.warn(
        `[${account.name}/${folder.path}] lookback returned ${foundUids.length} messages, over the ${maxLookback} limit; ` +
          `processing the oldest chunk of ${limit} instead of skipping the backlog`,
      );
    }
    const uids = selectFetchUids(foundUids, floor, limit);
    if (budget) budget.remaining -= uids.length;
    if (uids.length === 0) {
      if (!fresh) return { messages: [], cursor: { uidValidity, lastUid: cursor.lastUid }, failures: [] };
      // Mail in the look back, and none of it taken (the poll's budget ran out meanwhile): no cursor, so the next
      // poll looks back again instead of starting past mail never read.
      if (foundUids.length > 0) return { messages: [], cursor: undefined, failures: [] };
      // Nothing in the look back: the cursor starts where the folder ended as it was opened, not at 0, or the next
      // `UID 1:*` search would take the folder's oldest mail for new, a batch a poll, through its history.
      if (end instanceof Error) throw end;
      return { messages: [], cursor: { uidValidity, lastUid: end }, failures: [] };
    }

    const messages: MailMessage[] = [];
    const failures: FetchFailure[] = [];
    const maxSourceBytes = intEnv('MAX_MESSAGE_SOURCE_BYTES', 5 * 1024 * 1024);
    const fetched: FetchMessageObject[] = [];
    for await (const raw of client.fetch(
      uids,
      {
        uid: true,
        size: true,
        envelope: true,
        bodyStructure: true,
        headers: ['list-unsubscribe', 'references', 'otp-token'],
      },
      { uid: true },
    )) {
      fetched.push(raw);
    }

    // Avoid downloading large attachments as part of the message source. Small
    // messages keep the existing mailparser path; large messages fetch only
    // the selected text/plain or HTML body part below.
    const sourceUids = fetched
      .filter((raw) => raw.size === undefined || raw.size <= maxSourceBytes)
      .map((raw) => raw.uid);
    const sources = new Map<number, Buffer>();
    if (sourceUids.length) {
      for await (const raw of client.fetch(
        sourceUids,
        { uid: true, source: { maxLength: maxSourceBytes + 1 } },
        { uid: true },
      )) {
        if (raw.source) sources.set(raw.uid, raw.source);
      }
    }

    for (const raw of fetched) {
      const envelope = raw.envelope;
      const subject = envelope?.subject?.trim() ?? '';
      const messageId = envelope?.messageId?.trim() ?? '';
      try {
        const source = sources.get(raw.uid);
        const sourceWasFetched = sources.has(raw.uid);
        const needsTextPart = (raw.size !== undefined && raw.size > maxSourceBytes)
          || (source !== undefined && source.length > maxSourceBytes)
          || !sourceWasFetched;
        const parsedBody = needsTextPart
          ? await extractLargeMessageBody(client, raw.uid, raw.bodyStructure, maxSourceBytes)
          : await extractBody(source);
        messages.push(await toMailMessage(raw, account, folder, parsedBody, uidValidity));
      } catch (error) {
        // One malformed message must not stop the entire folder.
        log.warn(`Failed to parse uid=${raw.uid}; skipping: ${error}`);
        failures.push({ folder: folder.path, uidValidity, uid: raw.uid, subject, messageId, reason: String(error) });
      }
    }

    log.info(
      `[${account.name}/${folder.path}] fetched ${messages.length} new messages${folder.isSpam ? ' (spam)' : ''}`,
    );
    return { messages, cursor: { uidValidity, lastUid: Math.max(...uids) }, failures };
  } finally {
    lock.release();
  }
}

/**
 * Find one message by its Message-ID and return its raw source.
 *
 * The loop both live readers share: each folder in turn under a read-only
 * lock, the bounded source fetched, and the id confirmed on the parsed
 * envelope rather than trusted from the search, which can match on text.
 * `parseBody` is off for a caller that reads the source itself, so the
 * message is not run through the MIME parser twice.
 *
 * A message over the size limit is refused, unless the caller asks for it
 * `slim`: then the message is first identified from its headers alone, and
 * its source is either fetched whole (when it fits) or rebuilt from its
 * headers and its text parts, so that a large attachment does not make the
 * few lines around it unreadable.
 */
async function findLiveSource(
  client: ImapFlow,
  account: Account,
  messageId: string,
  folders: readonly LookupFolder[],
  options: { withFlags: boolean; parseBody: boolean; oversize?: 'slim'; hint?: MessageHint },
): Promise<{ raw: FetchMessageObject; folder: Folder; message: MailMessage; uidValidity: string } | undefined> {
  const maxSourceBytes = intEnv('MCP_LIVE_SOURCE_BYTES', 5 * 1024 * 1024);
  const slim = options.oversize === 'slim';
  const hint = options.hint ?? {};
  // A live handle is told apart by the Message-ID as the server has it, which may be none.
  const isIt = (raw: FetchMessageObject, message: MailMessage | undefined, folder: LookupFolder): boolean =>
    hint.exact ? exactlyIt(raw, messageId, hint)
      : message?.messageId === messageId || (raw.uid === hintedUid(client, folder, hint) && ownWithoutId(raw, messageId, hint));
  // Not at the remembered place: from the record's sender too (see MessageHint.sender).
  const elsewhere = (folder: LookupFolder, uid: number): boolean => hintedUid(client, folder, hint) !== uid;
  for (const folder of folders) {
    const lock = await lockFolder(client, folder, true);
    if (!lock) continue;
    try {
      const uidValidity = selectedValidity(client);
      if (hint.exact && uidValidity !== hint.uidValidity) {
        throw new LiveMailError('stale', 'the folder was rebuilt since it was listed; its UIDs name other messages now');
      }
      // Remembered from the last time: everything about the message in one
      // request, checked against its Message-ID. Only when that is not the
      // message any more (moved, or the folder rebuilt) is it searched for.
      const remembered = slim ? hintedUid(client, folder, hint) : undefined;
      if (remembered !== undefined) {
        const bite = Math.min(FIRST_BITE_BYTES, maxSourceBytes);
        const raw = await client.fetchOne(
          String(remembered),
          {
            uid: true, size: true, envelope: true, bodyStructure: true, headers: true,
            source: { maxLength: bite + 1 },
            ...(options.withFlags ? { flags: true } : {}),
          },
          { uid: true },
        );
        // Told apart exactly as a message a search found is, a few lines below.
        const message = raw
          ? await toMailMessage(raw, account, folder, { body: '', hasAttachments: false }, uidValidity)
          : undefined;
        if (raw && message && isIt(raw, message, folder)) {
          // One byte more than the bite was asked for, so anything shorter is
          // the whole message. A longer one is read the way a search would
          // have had it read: whole when it fits, slim when it does not.
          if (!raw.source || raw.source.length > bite) raw.source = await readingSource(client, raw, maxSourceBytes);
          return { raw, folder, message, uidValidity };
        }
      }
      // A live handle names that place and no other: not there, it is not looked for.
      if (hint.exact && remembered !== undefined) throw new LiveMailError('moved', 'the message is no longer where the folder listed it');
      // The remembered place was tried just above when reading slim; otherwise the search starts with it.
      const foundUids = await searchMessageUids(
        client, account, messageId, folder,
        slim && !hint.exact ? { ...(hint.sender ? { sender: hint.sender } : {}), ...(hint.headerOnly ? { headerOnly: true } : {}) } : hint,
      );
      if (!foundUids.length) continue;
      // Collected before anything else is asked of the server: a command
      // issued while a fetch is still being read would wait on it forever.
      const candidates: FetchMessageObject[] = [];
      for await (const raw of client.fetch(
        foundUids,
        {
          uid: true,
          size: true,
          envelope: true,
          bodyStructure: true,
          ...(slim
            ? { headers: true }
            : { source: { maxLength: maxSourceBytes + 1 }, headers: ['list-unsubscribe', 'references'] }),
          ...(options.withFlags ? { flags: true } : {}),
        },
        { uid: true },
      )) candidates.push(raw);

      for (const raw of candidates) {
        if (!slim && raw.size !== undefined && raw.size > maxSourceBytes) {
          throw new Error(`message exceeds MCP_LIVE_SOURCE_BYTES (${maxSourceBytes})`);
        }
        const message = await toMailMessage(
          raw, account, folder, options.parseBody ? undefined : { body: '', hasAttachments: false }, uidValidity,
        );
        if (!isIt(raw, message, folder)) continue;
        if (!hint.exact && elsewhere(folder, raw.uid) && !fromSender(raw, hint)) continue;
        if (slim) raw.source = await readingSource(client, raw, maxSourceBytes);
        return { raw, folder, message, uidValidity };
      }
    } finally {
      lock.release();
    }
  }
  return undefined;
}

/**
 * How much of a remembered message comes with the request that checks it is
 * still the same message. Most mail is smaller, and is then read in that one
 * request; a larger one costs this much before it is read properly.
 */
const FIRST_BITE_BYTES = 256 * 1024;

/** Text read from a message too large to fetch whole. Far more than anyone reads; markup past the reader's own limit would be dropped anyway. */
const SLIM_TEXT_BYTES = 1024 * 1024;

/**
 * The source the reading view parses: the whole message when it fits, and
 * otherwise its headers with only its text and its markup (see slimSource).
 */
async function readingSource(client: ImapFlow, raw: FetchMessageObject, maxSourceBytes: number): Promise<Buffer> {
  if (raw.size === undefined || raw.size <= maxSourceBytes) {
    const whole = await client.fetchOne(String(raw.uid), { uid: true, source: { maxLength: maxSourceBytes + 1 } }, { uid: true });
    const source = whole ? whole.source : undefined;
    // A server that did not say how large the message is may still hand over too much.
    if (source && source.length <= maxSourceBytes) return source;
    if (!source) return Buffer.alloc(0);
  }
  const { plain, html } = findBodyParts(raw.bodyStructure);
  const text = plain ? await downloadDecodedPrefix(client, raw.uid, plain.partId, SLIM_TEXT_BYTES) : undefined;
  const markup = html ? await downloadDecodedPrefix(client, raw.uid, html.partId, MAX_HTML_BYTES) : undefined;
  return slimSource(raw.headers ?? Buffer.alloc(0), {
    ...(text ? { plain: text.content } : {}),
    // Markup cut off in the middle is not markup; the text stands in for it.
    ...(markup && !markup.truncated ? { html: markup.content } : {}),
  });
}

/**
 * Fetch one message on demand without persisting it or changing mailbox state.
 *
 * This is used by the MCP Resource path. The caller supplies a configured
 * account and Message-ID; the body exists only for the duration of this call.
 */
export async function fetchByMessageId(account: Account, messageId: string, hint?: LookupHint): Promise<MailMessage | undefined> {
  const client = await connect(account);
  try {
    const folders = await lookupFolders(client, account, hint);
    return (await findLiveSource(client, account, messageId, folders, { withFlags: false, parseBody: true, hint: hintOf(hint) }))?.message;
  } finally {
    await client.logout().catch(() => undefined);
  }
}

/** One message as the reading view shows it, with where it is and how the mailbox has it flagged. */
export interface LiveMessage {
  readable: ReadableMessage;
  /** The folder it was found in, which is the hint to pass next time. */
  folder: string;
  flags: { seen: boolean; flagged: boolean; answered: boolean };
  /** Its UID there and the folder's UIDVALIDITY: kept, they make the next read a fetch and not a search. */
  uid?: number;
  uidValidity?: string;
}

/**
 * Fetch one message for reading: its markup, its text, its headers and flags.
 *
 * One IMAP session and a read-only lock, so opening a message in the web view
 * does not mark it read in the mailbox. `folderHint` is searched first; it may
 * be a folder outside the configured ones, because a message archived or
 * binned from the web view has left the folder the poller found it in.
 * Nothing is persisted: the source is parsed and dropped.
 */
export async function fetchReadableByMessageId(
  account: Account,
  messageId: string,
  hint?: LookupHint,
): Promise<LiveMessage | undefined> {
  const found = await withSession(account, async (client) => {
    const folders = await lookupFolders(client, account, hint);
    return findLiveSource(client, account, messageId, folders, {
      withFlags: true, parseBody: false, oversize: 'slim', hint: hintOf(hint),
    });
  });
  if (!found) return undefined;
  // Parsed after the connection is closed: it needs no server, and a large
  // message should not hold a mailbox session open while it is read.
  // The sender's authentication is believed only from this mailbox's own server.
  const authserv = authservTrust(account.host, account.authservId);
  const readable = await parseReadable(found.raw.source ?? Buffer.alloc(0), authserv ? { authserv } : {});
  const flags = found.raw.flags ?? new Set<string>();
  return {
    readable,
    folder: found.folder.path,
    flags: { seen: flags.has('\\Seen'), flagged: flags.has('\\Flagged'), answered: flags.has('\\Answered') },
    ...(found.raw.uid > 0 && found.uidValidity ? { uid: found.raw.uid, uidValidity: found.uidValidity } : {}),
  };
}

/**
 * Read lightweight attachment metadata from the configured mailbox without
 * fetching the full message source or changing mailbox state.
 */
export async function fetchAttachmentManifestByMessageId(
  account: Account,
  messageId: string,
  hint?: LookupHint,
): Promise<AttachmentManifestLookup | undefined> {
  return withSession(account, async (client) => {
    const folders = await lookupFolders(client, account, hint);
    for (const folder of folders) {
      const lock = await lockFolder(client, folder, true);
      if (!lock) continue;
      try {
        const uids = await searchMessageUids(client, account, messageId, folder, hintOf(hint));
        if (!uids.length) continue;
        for await (const raw of client.fetch(
          uids,
          { uid: true, envelope: true, bodyStructure: true },
          { uid: true },
        )) {
          if (!isTheMessage(account, raw, messageId, hintOf(hint), hintedUid(client, folder, hintOf(hint)))) continue;
          return { folder: folder.path, manifest: extractAttachmentManifest(raw.bodyStructure) };
        }
      } finally {
        lock.release();
      }
    }
    return undefined;
  });
}

/** Read at most maxBytes from a decoded MIME part, retaining no suffix. */
async function downloadDecodedPrefix(
  client: ImapFlow,
  uid: number,
  partId: string,
  maxBytes: number,
): Promise<DownloadedPrefix> {
  const download = await client.download(uid, partId, { uid: true, maxBytes: maxBytes + 1 });
  if (!download.content) return { content: Buffer.alloc(0), truncated: false };
  const chunks: Buffer[] = [];
  let size = 0;
  let truncated = false;
  for await (const chunk of download.content) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const remaining = maxBytes - size;
    if (buffer.length > remaining) {
      if (remaining > 0) chunks.push(buffer.subarray(0, remaining));
      size = maxBytes;
      truncated = true;
      download.content.destroy();
      break;
    }
    chunks.push(buffer);
    size += buffer.length;
  }
  return { content: Buffer.concat(chunks, size), truncated };
}

/**
 * Scan one attachment using only a bounded decoded prefix. The bytes are held
 * for this call and discarded before the report is returned.
 */
export async function scanAttachmentByMessageId(
  account: Account,
  messageId: string,
  partId: string,
  hint?: LookupHint,
): Promise<AttachmentScanReport | undefined> {
  if (!/^\d+(?:\.\d+)*$/.test(partId)) throw new AttachmentNotFoundError(partId);
  const maxBytes = attachmentScanMaxBytes();
  return withSession(account, async (client) => {
    const folders = await lookupFolders(client, account, hint);
    for (const folder of folders) {
      const lock = await lockFolder(client, folder, true);
      if (!lock) continue;
      try {
        const uids = await searchMessageUids(client, account, messageId, folder, hintOf(hint));
        if (!uids.length) continue;
        for (const uid of uids) {
          const raw = await client.fetchOne(
            uid,
            { uid: true, envelope: true, bodyStructure: true },
            { uid: true },
          );
          if (!isTheMessage(account, raw, messageId, hintOf(hint), hintedUid(client, folder, hintOf(hint)))) continue;
          const metadata = extractAttachmentManifest(raw.bodyStructure).items.find((part) => part.partId === partId);
          if (!metadata) throw new AttachmentNotFoundError(partId);
          const prefix = await downloadDecodedPrefix(client, uid, partId, maxBytes);
          return scanAttachment(metadata, prefix.content, prefix.truncated);
        }
      } finally {
        lock.release();
      }
    }
    return undefined;
  });
}

/**
 * Inspect delivery headers, a bounded text-body prefix, and MIME structure for
 * spam and safety clues. Link parsing is local only: no URL is opened or
 * resolved, and attachment bytes are not downloaded by this function.
 */
export async function inspectMailSafety(
  account: Account,
  messageId: string,
  hint?: LookupHint,
): Promise<MailSafetyReport | undefined> {
  return withSession(account, async (client) => {
    const folders = await lookupFolders(client, account, hint);
    for (const folder of folders) {
      const lock = await lockFolder(client, folder, true);
      if (!lock) continue;
      try {
        const uids = await searchMessageUids(client, account, messageId, folder, hintOf(hint));
        if (!uids.length) continue;
        // Use one FETCH at a time because a matching record may need a
        // bounded body-part DOWNLOAD while the read-only lock is held.
        for (const uid of uids) {
          const raw = await client.fetchOne(
            uid,
            {
              uid: true,
              envelope: true,
              bodyStructure: true,
              headers: ['list-id', 'list-unsubscribe', 'precedence', 'authentication-results'],
            },
            { uid: true },
          );
          if (!raw || !isTheMessage(account, raw, messageId, hintOf(hint), hintedUid(client, folder, hintOf(hint)))) continue;

          const values = parseHeaderValues(raw.headers);
          const listId = (values.get('list-id')?.length ?? 0) > 0;
          const listUnsubscribe = (values.get('list-unsubscribe')?.length ?? 0) > 0;
          const precedenceValues = (values.get('precedence') ?? [])
            .map((value) => value.split(/[;,]/, 1)[0]?.trim().toLowerCase() ?? '')
            .filter(Boolean);
          const precedence = precedenceValues[0]?.slice(0, 40) ?? null;
          const bulkPrecedence = precedenceValues.find((value) => ['bulk', 'junk', 'list'].includes(value));
          const bulkHeaders = [
            ...(listId ? ['list-id'] : []),
            ...(listUnsubscribe ? ['list-unsubscribe'] : []),
            ...(bulkPrecedence ? ['precedence'] : []),
          ];

          const fromAddress = firstAddress(raw.envelope?.from).address;
          const replyToAddresses = (raw.envelope?.replyTo ?? [])
            .map((address) => (address.address ?? '').trim().toLowerCase())
            .filter(Boolean);
          const fromDomain = addressDomain(fromAddress);
          const replyToDomainMismatch = Boolean(fromDomain && replyToAddresses.some((address) => {
            const replyDomain = addressDomain(address);
            return replyDomain !== undefined && replyDomain !== fromDomain;
          }));
          const attachmentManifest = extractAttachmentManifest(raw.bodyStructure);
          const attachments = attachmentManifest.items;
          const findings: MailSafetyFinding[] = [];

          if (folder.isSpam) {
            findings.push({
              code: 'spam_folder',
              severity: 'warning',
              detail: 'This message is in a configured folder recognized as spam or junk.',
            });
          }
          if (bulkHeaders.length) {
            findings.push({
              code: 'bulk_headers',
              severity: 'info',
              detail: `Mailing-list or bulk-mail markers found: ${bulkHeaders.join(', ')}. These markers do not prove spam.`,
            });
          }
          if (replyToDomainMismatch) {
            findings.push({
              code: 'reply_to_domain_mismatch',
              severity: 'warning',
              detail: 'Reply-To uses a different domain from From; verify the recipient independently before replying.',
            });
          }
          for (const attachment of attachments) {
            for (const code of attachment.safetyWarnings ?? []) {
              findings.push({
                code: `attachment_${code}`,
                severity: code === 'archive_not_scanned' ? 'caution' : 'warning',
                detail: attachmentWarningDetail(code),
                attachment: attachment.filename ?? `part ${attachment.partId}`,
              });
            }
          }

          let links: LinkRiskReport = {
            checked: false,
            bodyPart: null,
            scannedBytes: 0,
            truncated: false,
            linksFound: 0,
            findings: [],
            findingsTruncated: false,
            limitations:
              'No readable text body part was found, so no links were parsed. No URL was opened or resolved.',
          };
          const textPart = findTextBodyPart(raw.bodyStructure);
          if (textPart) {
            try {
              const prefix = await downloadDecodedPrefix(client, raw.uid, textPart.partId, safetyBodyMaxBytes());
              links = inspectLinkRisks(prefix.content.toString('utf8'), {
                bodyPart: textPart.partId,
                scannedBytes: prefix.content.length,
                truncated: prefix.truncated,
              });
              for (const finding of links.findings) {
                findings.push({
                  code: finding.code,
                  severity: finding.severity,
                  detail: finding.detail,
                  ...(finding.host ? { linkHost: finding.host } : {}),
                });
              }
            } catch (error) {
              links = {
                ...links,
                limitations: 'The bounded text body could not be read, so links were not parsed. No URL was opened or resolved.',
                findings: [],
              };
              log.warn(`Unable to inspect bounded links for ${messageId}: ${String(error).slice(0, 200)}`);
            }
          }

          return {
            account: account.username,
            messageId,
            folder: folder.path,
            spamSignals: {
              inSpamFolder: folder.isSpam,
              bulkHeaders,
              precedence,
            },
            senderSignals: {
              fromAddress,
              replyToAddresses,
              replyToDomainMismatch,
              // Believed only from the mailbox's own server, and only the first such header: see readable.ts.
              // Those helpers take whole header lines, so each value is given its name back.
              authentication: parseAuthenticationResults(
                mailboxAuthHeaders(
                  (values.get('authentication-results') ?? []).map((value) => `Authentication-Results: ${value}`),
                  authservTrust(account.host, account.authservId),
                ),
                fromAddress,
              ),
            },
            attachments,
            attachmentsTruncated: attachmentManifest.truncated,
            links,
            findings,
            limitations:
              'Heuristics only. Bulk headers are not a spam verdict; From and Reply-To may be spoofed. ' +
              'Sender authentication is what the mailbox provider reported, not something checked here, and is "none" ' +
              'when the provider said nothing or is not recognised. Links are parsed from a bounded body prefix but ' +
              'never opened; attachment contents are not inspected here.',
          };
        }
      } finally {
        lock.release();
      }
    }
    return undefined;
  });
}

/**
 * Fetch one attachment body part on demand. The MIME part is checked against
 * BODYSTRUCTURE before downloading, so callers cannot use this path to fetch
 * arbitrary message sections. Nothing is persisted.
 *
 * `limit` replaces MCP_ATTACHMENT_MAX_BYTES for a caller bound by a limit of
 * its own: a forward is held to what one outgoing message may carry, and
 * stops reading as soon as the file would take it past that.
 *
 * `asStored` is for a caller that sends the file on. A text part that is not
 * marked as an attachment is otherwise turned into UTF-8 and its flowed lines
 * joined, which suits reading it here; sent on like that, under its old type,
 * it would no longer be the file the sender attached. Asked for as stored, it
 * comes as its bytes, with the character set they are in.
 */
export async function fetchAttachmentByMessageId(
  account: Account,
  messageId: string,
  partId: string,
  hint?: LookupHint,
  options: { limit?: number; asStored?: boolean } = {},
): Promise<DownloadedAttachment | undefined> {
  if (!/^\d+(?:\.\d+)*$/.test(partId)) throw new AttachmentNotFoundError(partId);
  const { limit, asStored = false } = options;
  const maxBytes = limit !== undefined && Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : attachmentMaxBytes();
  return withSession(account, async (client) => {
    const folders = await lookupFolders(client, account, hint);
    for (const folder of folders) {
      const lock = await lockFolder(client, folder, true);
      if (!lock) continue;
      try {
        const uids = await searchMessageUids(client, account, messageId, folder, hintOf(hint));
        if (!uids.length) continue;
        for (const uid of uids) {
          const raw = await client.fetchOne(
            uid,
            { uid: true, envelope: true, bodyStructure: true },
            { uid: true },
          );
          if (!isTheMessage(account, raw, messageId, hintOf(hint), hintedUid(client, folder, hintOf(hint)))) continue;
          const metadata = extractAttachmentManifest(raw.bodyStructure).items.find((part) => part.partId === partId);
          if (!metadata) throw new AttachmentNotFoundError(partId);
          const download = await client.download(uid, partId, {
            uid: true, maxBytes: maxBytes + 1, ...(asStored ? { decodeText: false } : {}),
          });
          if (!download.content) throw new AttachmentNotFoundError(partId);
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of download.content) {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            size += buffer.length;
            if (size > maxBytes) {
              download.content.destroy();
              throw new AttachmentTooLargeError(maxBytes);
            }
            chunks.push(buffer);
          }
          const charset = asStored && typeof download.meta?.charset === 'string' ? download.meta.charset : '';
          return { metadata, content: Buffer.concat(chunks, size), ...(charset ? { charset } : {}) };
        }
      } finally {
        lock.release();
      }
    }
    return undefined;
  }, { timeoutMs: 90_000 });
}

/** What each flag action does, and the word its refusal is reported with. */
const FLAG_CHANGES = {
  mark_read: { flag: '\\Seen', add: true, name: 'mark-read' },
  mark_unread: { flag: '\\Seen', add: false, name: 'mark-unread' },
  star: { flag: '\\Flagged', add: true, name: 'star' },
  unstar: { flag: '\\Flagged', add: false, name: 'unstar' },
  answered: { flag: '\\Answered', add: true, name: 'mark-answered' },
} as const;

/**
 * Apply one action to one message and return the folder it was found in.
 *
 * Shared by the MCP tool and the web view. The message is located again by
 * its Message-ID inside each folder and confirmed on its envelope before
 * anything is changed, so a stale local row cannot turn into an arbitrary UID.
 */
async function actOnMessage(
  client: ImapFlow,
  account: Account,
  messageId: string,
  folders: readonly LookupFolder[],
  action: WebMailAction,
  destinationPath: string | undefined,
  hint: MessageHint = {},
  /** Told the moment before the command that changes the mailbox is sent. */
  committing: () => void = () => undefined,
): Promise<{
  sourceFolder: string; destinationUid?: number; destinationUidValidity?: string; envelope?: FetchMessageObject['envelope'];
  /** The message acted on: its UID where it was, that folder's UIDVALIDITY and its sender, so the books follow only the right one. */
  source: { uid: number; uidValidity: string; from: string };
  recordPicks?: boolean;
  /** It was in the destination already: nothing was sent to the mailbox. */
  already?: boolean;
} | undefined> {
  for (const folder of folders) {
    const lock = await lockFolder(client, folder, false);
    if (!lock) continue;
    try {
      // A live handle was told apart by its envelope already: it is not fetched a second time.
      const exact = hint.exact ? await exactMessage(client, messageId, hint) : undefined;
      // Asked before anything changes, while the folder is held: is this the message the record's own lookup picks?
      const recordPicks = exact && hint.recordHint ? await picksIt(client, account, messageId, folder, hint.recordHint, exact.uid) : undefined;
      const picked = recordPicks === undefined ? {} : { recordPicks };
      const uids = exact ? [exact.uid] : await searchMessageUids(client, account, messageId, folder, hint);
      if (!uids.length) continue;
      for (const uid of uids) {
        const raw = exact ?? await client.fetchOne(uid, { uid: true, envelope: true }, { uid: true });
        if (!raw || !isTheMessage(account, raw, messageId, hint, hintedUid(client, folder, hint))) continue;
        const source = { uid, uidValidity: selectedValidity(client), from: firstAddress(raw.envelope?.from).address };
        const change = action in FLAG_CHANGES ? FLAG_CHANGES[action as keyof typeof FLAG_CHANGES] : undefined;
        // "Not spam" is about a message in the spam folder; anywhere else it is not what was meant.
        if (action === 'not_spam' && !folder.isSpam) throw new MailActionError('not_applicable', 'the message is not in a spam folder');
        if (change) {
          committing();
          const accepted = change.add
            ? await client.messageFlagsAdd([uid], [change.flag], { uid: true })
            : await client.messageFlagsRemove([uid], [change.flag], { uid: true });
          if (!accepted) throw new MailActionError('failed', `IMAP server rejected the ${change.name} operation`);
        } else if (destinationPath) {
          // Archived already (a second press, or a message filed there by another client): there is
          // nothing to move, and it is done all the same, as a mail client archives it twice.
          if (destinationPath === folder.path) return { sourceFolder: folder.path, source, already: true, ...picked };
          committing();
          const moved = await client.messageMove([uid], destinationPath, { uid: true });
          if (!moved) throw new MailActionError('failed', 'IMAP server rejected the move operation');
          // A server that says where the message landed saves the next lookup a search.
          const landed = moved.uidMap?.get(uid);
          const validity = moved.uidValidity !== undefined ? String(moved.uidValidity) : '';
          if (landed && validity) {
            return { sourceFolder: folder.path, destinationUid: landed, destinationUidValidity: validity, envelope: raw.envelope, source, ...picked };
          }
          return { sourceFolder: folder.path, envelope: raw.envelope, source, ...picked };
        }
        return { sourceFolder: folder.path, source, ...picked };
      }
    } finally {
      lock.release();
    }
  }
  return undefined;
}

/**
 * Everything that is done to a message: what may be asked for, and
 * `answered`, which nobody asks for. It is set when a reply has left.
 */
export const WEB_MAIL_ACTIONS = [...MAIL_ACTIONS, 'answered'] as const;
export type WebMailAction = (typeof WEB_MAIL_ACTIONS)[number];

export type WebMailActionResult = MailActionResult;

type MovingAction = 'move' | 'archive' | 'trash' | 'inbox' | 'spam' | 'not_spam';
const MOVING_ACTIONS = new Set<WebMailAction>(['move', 'archive', 'trash', 'inbox', 'spam', 'not_spam']);

/** Names for servers that list an archive folder without its special-use flag. */
const ARCHIVE_NAMES = new Set(['archive', 'archives', '归档', '已归档', '存档', '封存']);
/** Gmail has no archive folder: archiving is leaving the inbox for All Mail. */
const GMAIL_ALL_NAMES = new Set(['[gmail]/all mail', '[google mail]/all mail']);
const TRASH_NAMES = new Set([
  'trash', 'deleted', 'deleted items', 'deleted messages', 'bin',
  '已删除', '已刪除', '已删除邮件', '回收站', '废纸篓', '廢紙簍',
]);
const SENT_NAMES = new Set(['sent', 'sent messages', 'sent items', 'sent mail', '已发送', '已发送邮件', '已寄郵件']);

function entryFlags(entry: ListResponse): Set<string> {
  return new Set([...((entry.flags ?? []) as Iterable<string>)].map((flag) => String(flag).toLowerCase()));
}

function entrySelectable(entry: ListResponse): boolean {
  return !entryFlags(entry).has('\\noselect');
}

/** RFC 6154 special use, whether the server sent it as an attribute or ImapFlow resolved it. */
function entryHasUse(entry: ListResponse, use: string): boolean {
  return (entry.specialUse ?? '').trim().toLowerCase() === use || entryFlags(entry).has(use);
}

/**
 * Whether a folder is the bin or lies inside it: by the server's special-use
 * flag or by the names bins go by, at any level of its path. A provider
 * empties what is under its bin along with it, so a message moved there by
 * name has been binned as surely as one sent with the bin action.
 */
function inBin(entries: readonly ListResponse[], path: string): boolean {
  const delimiter = entries.find((entry) => entry.path === path)?.delimiter || '/';
  const parts = path.split(delimiter);
  for (let depth = 1; depth <= parts.length; depth += 1) {
    const ancestor = parts.slice(0, depth).join(delimiter);
    const listed = entries.find((entry) => entry.path === ancestor);
    if (listed && entryHasUse(listed, '\\trash')) return true;
    // By name only where a mailbox keeps its bin: at the top, or directly
    // under INBOX or Gmail's own folder. "Projects/Bin" is someone's folder.
    const name = (parts[depth - 1] ?? '').trim().toLowerCase();
    const parent = depth === 2 ? (parts[0] ?? '').trim().toLowerCase() : '';
    const whereBinsLive = depth === 1 || (depth === 2 && ['inbox', '[gmail]', '[google mail]'].includes(parent));
    if (whereBinsLive && (TRASH_NAMES.has(name) || TRASH_NAMES.has(ancestor.trim().toLowerCase()))) return true;
  }
  return false;
}

function entryByName(entries: readonly ListResponse[], names: ReadonlySet<string>): ListResponse | undefined {
  return entries.find((entry) => {
    if (!entrySelectable(entry)) return false;
    const path = entry.path.trim().toLowerCase();
    const leaf = path.split(entry.delimiter || '/').at(-1) ?? path;
    return names.has(path) || names.has(leaf);
  });
}

/**
 * Where a moving action puts the message, decided from the folder list alone.
 *
 * Pure, so each provider's layout can be checked without a server. Special-use
 * flags come first because names are localized and users rename folders;
 * well-known names are the fallback for servers that send no flags. A mailbox
 * with no such folder is refused rather than given one: creating folders in
 * someone's mailbox is not what pressing Archive asks for.
 */
export function resolveActionDestination(
  entries: readonly ListResponse[],
  action: MovingAction,
  provider = '',
  destination?: string,
): { path: string; isSpam: boolean } {
  let found: ListResponse | undefined;
  if (action === 'move') {
    const target = destination?.trim();
    if (!target) throw new MailActionError('invalid_destination', 'move requires a destination folder');
    found = entries.find((entry) => entry.path === target);
    if (!found || !entrySelectable(found)) {
      throw new MailActionError('invalid_destination', `destination folder not found or not selectable: ${target}`);
    }
  } else if (action === 'inbox' || action === 'not_spam') {
    found = entries.find((entry) => entrySelectable(entry) && (entryHasUse(entry, '\\inbox') || entry.path.toUpperCase() === 'INBOX'));
    // Every IMAP server has INBOX, listed or not.
    if (!found) return { path: 'INBOX', isSpam: false };
  } else if (action === 'spam') {
    // The server's own spam folder, by its flag and then the names it goes by; never one made up for it.
    found = entries.find((entry) => entrySelectable(entry) && entryHasUse(entry, '\\junk'))
      ?? entries.find((entry) => entrySelectable(entry) && toFolder(entry).isSpam);
    if (!found) throw new MailActionError('invalid_destination', 'this mailbox has no spam folder');
  } else if (action === 'archive') {
    const gmail = provider.toLowerCase().startsWith('gmail');
    found = entries.find((entry) => entrySelectable(entry) && entryHasUse(entry, '\\archive'))
      ?? entries.find((entry) => entrySelectable(entry) && entryHasUse(entry, '\\all')
        && (gmail || /^\[(?:gmail|google mail)\]\//i.test(entry.path)))
      ?? entryByName(entries, GMAIL_ALL_NAMES)
      ?? entryByName(entries, ARCHIVE_NAMES);
    if (!found) throw new MailActionError('invalid_destination', 'this mailbox has no archive folder');
  } else {
    found = entries.find((entry) => entrySelectable(entry) && entryHasUse(entry, '\\trash'))
      ?? entryByName(entries, TRASH_NAMES);
    if (!found) throw new MailActionError('invalid_destination', 'this mailbox has no trash folder');
  }
  return { path: found.path, isSpam: toFolder(found).isSpam };
}

/**
 * Apply one web-view action to a stored message.
 *
 * The caller is responsible for who may ask: this is reached only from a
 * session that signed in with the write credential. `folderHint` is searched
 * first, as in the live readers, so a message that was already moved once can
 * be acted on again. Returns undefined when the message is in none of the
 * folders searched.
 */
export async function applyWebMailAction(
  account: Account,
  messageId: string,
  action: WebMailAction,
  options: { destination?: string; folderHint?: string; hint?: MessageHint } = {},
): Promise<WebMailActionResult | undefined> {
  if (!WEB_MAIL_ACTIONS.includes(action)) {
    throw new MailActionError('invalid_action', `unsupported mail action: ${String(action)}`);
  }
  if (action === 'move' && !options.destination?.trim()) {
    throw new MailActionError('invalid_destination', 'move requires a destination folder');
  }

  // Until the command that changes the mailbox has been sent, nothing has
  // happened: a kept connection found dead before then is replaced and the
  // action done on the new one. After it, the action is never sent twice.
  let committed = false;
  return withSession(account, async (client) => {
    const entries = await listFolders(client);
    const destination = MOVING_ACTIONS.has(action)
      ? resolveActionDestination(entries, action as MovingAction, account.provider, options.destination)
      : undefined;
    const hint: MessageHint = { ...(options.folderHint ? { folder: options.folderHint } : {}), ...(options.hint ?? {}) };
    // A live handle is acted on where it says, after it is known to still be that message; nowhere else.
    const folders = hint.exact
      ? [exactFolder(entries, hint.folder)]
      : orderLookupFolders(entries, resolveFolders(entries, account.folders), hint.folder);
    const acted = await actOnMessage(client, account, messageId, folders, action, destination?.path, hint, () => { committed = true; });
    if (acted === undefined) return undefined;
    return {
      action,
      account: account.username,
      messageId,
      sourceFolder: acted.sourceFolder,
      sourceUid: acted.source.uid, sourceUidValidity: acted.source.uidValidity, sourceFrom: acted.source.from,
      ...(acted.recordPicks !== undefined ? { recordPicks: acted.recordPicks } : {}),
      ...(destination && !acted.already ? {
        destinationFolder: destination.path, destinationIsSpam: destination.isSpam,
        ...(inBin(entries, destination.path) ? { destinationIsTrash: true } : {}),
      } : {}),
      ...(acted.already ? { already: true } : {}),
      ...(acted.destinationUid && acted.destinationUidValidity
        ? { destinationUid: acted.destinationUid, destinationUidValidity: acted.destinationUidValidity } : {}),
      ...landedAs(account, destination, acted),
    };
  }, { repeatable: () => !committed });
}

/** What a folder is for, as a mail client names it, so it can be called that in the page's own words. */
export type FolderRole = 'inbox' | 'archive' | 'all' | 'sent' | 'drafts' | 'junk' | 'trash' | 'starred' | 'important';

const DRAFTS_NAMES = new Set(['drafts', 'draft', '草稿箱', '草稿']);

/**
 * What a folder is for, from the server's special-use flag and then the
 * names the same folders go by (localized ones included), as the actions
 * that file a message decide where it goes. Null for a folder of the owner's own.
 */
export function folderRole(entry: ListResponse, provider = ''): FolderRole | null {
  const path = entry.path.trim().toLowerCase();
  const leaf = path.split(entry.delimiter || '/').at(-1) ?? path;
  const named = (names: ReadonlySet<string>): boolean => names.has(path) || names.has(leaf);
  if (entryHasUse(entry, '\\inbox') || path === 'inbox') return 'inbox';
  if (entryHasUse(entry, '\\junk') || toFolder(entry).isSpam) return 'junk';
  if (entryHasUse(entry, '\\trash') || named(TRASH_NAMES)) return 'trash';
  if (entryHasUse(entry, '\\sent') || named(SENT_NAMES)) return 'sent';
  if (entryHasUse(entry, '\\drafts') || named(DRAFTS_NAMES)) return 'drafts';
  if (entryHasUse(entry, '\\archive') || named(ARCHIVE_NAMES)) return 'archive';
  if (entryHasUse(entry, '\\all') || GMAIL_ALL_NAMES.has(path)) return provider.toLowerCase().startsWith('gmail') || /^\[(?:gmail|google mail)\]\//i.test(entry.path) ? 'all' : 'archive';
  if (entryHasUse(entry, '\\flagged')) return 'starred';
  if (entryHasUse(entry, '\\important')) return 'important';
  return null;
}

/** The id a moved message would be stored under where it landed, when the move told enough to know it. */
function landedAs(
  account: Account, destination: { path: string } | undefined, acted: { destinationUid?: number; envelope?: FetchMessageObject['envelope'] },
): { destinationId?: string } {
  if (!destination || !acted.envelope) return {};
  const id = pollerIdOf(account, acted.envelope, acted.destinationUid);
  return id ? { destinationId: id } : {};
}

/** A batch gives the mailbox's connection up after this many messages, so reading it is not held up for the whole batch. */
const BATCH_CHUNK = 8;

/** One message of a batch: what it is called and where to find it, as for one action alone. */
export interface BulkTarget {
  messageId: string;
  folderHint?: string;
  hint?: MessageHint;
}

/** What became of one message of a batch: done, not found where it was looked for, or refused. */
export type BulkOutcome = { done: WebMailActionResult } | { missing: true } | { error: unknown };

/**
 * Apply one action to many messages of one mailbox, over one connection.
 *
 * Each message is found and checked exactly as one acted on alone (a live
 * handle where it says and nowhere else, a stored message by its Message-ID
 * starting where it was last seen), and each has an outcome of its own: one
 * that is refused does not stop the others. `each` is told of every outcome
 * as it is known, so what happened is recorded even if whoever asked has
 * stopped waiting. Messages not reached before the connection was lost are
 * reported with that error. Never throws.
 */
export async function applyMailActions(
  account: Account,
  targets: readonly BulkTarget[],
  action: WebMailAction,
  options: { destination?: string } = {},
  each?: (index: number, outcome: BulkOutcome) => void,
): Promise<BulkOutcome[]> {
  const outcomes: Array<BulkOutcome | undefined> = targets.map(() => undefined);
  const settle = (index: number, outcome: BulkOutcome): void => {
    outcomes[index] = outcome;
    try { each?.(index, outcome); } catch (error) { log.warn(`Recording one action of a batch failed: ${String(error).slice(0, 160)}`); }
  };
  if (!WEB_MAIL_ACTIONS.includes(action) || (action === 'move' && !options.destination?.trim())) {
    const refused = new MailActionError(action === 'move' ? 'invalid_destination' : 'invalid_action', `unsupported mail action: ${String(action)}`);
    targets.forEach((_, index) => settle(index, { error: refused }));
    return outcomes as BulkOutcome[];
  }
  // A few messages at a time, each few a request of its own on the mailbox's connection: what else the
  // owner asks of the mailbox meanwhile (a message opened, a folder listed) goes between them.
  for (let first = 0; first < targets.length; first += BATCH_CHUNK) {
    const chunk = targets.slice(first, first + BATCH_CHUNK).map((target, n) => ({ target, index: first + n }));
    // Until a change has been sent, the chunk may be begun again on a new connection; after, never.
    let committed = false;
    try {
      await withSession(account, async (client) => {
        const entries = await listFolders(client);
        let destination: { path: string; isSpam: boolean } | undefined;
        try {
          destination = MOVING_ACTIONS.has(action)
            ? resolveActionDestination(entries, action as MovingAction, account.provider, options.destination) : undefined;
        } catch (error) {
          for (const { index } of chunk) if (!outcomes[index]) settle(index, { error });
          return;
        }
        const configured = resolveFolders(entries, account.folders);
        for (const { target, index } of chunk) {
          if (outcomes[index]) continue;
          const hint: MessageHint = { ...(target.folderHint ? { folder: target.folderHint } : {}), ...(target.hint ?? {}) };
          try {
            const folders = hint.exact ? [exactFolder(entries, hint.folder)] : orderLookupFolders(entries, configured, hint.folder);
            const acted = await actOnMessage(client, account, target.messageId, folders, action, destination?.path, hint, () => { committed = true; });
            settle(index, acted === undefined ? { missing: true } : {
              done: {
                action, account: account.username, messageId: target.messageId, sourceFolder: acted.sourceFolder,
                sourceUid: acted.source.uid, sourceUidValidity: acted.source.uidValidity, sourceFrom: acted.source.from,
                ...(acted.recordPicks !== undefined ? { recordPicks: acted.recordPicks } : {}),
                ...(destination && !acted.already ? {
                  destinationFolder: destination.path, destinationIsSpam: destination.isSpam,
                  ...(inBin(entries, destination.path) ? { destinationIsTrash: true } : {}),
                } : {}),
                ...(acted.already ? { already: true } : {}),
                ...(acted.destinationUid && acted.destinationUidValidity
                  ? { destinationUid: acted.destinationUid, destinationUidValidity: acted.destinationUidValidity } : {}),
                ...landedAs(account, destination, acted),
              },
            });
          } catch (error) {
            // A connection that is gone takes the rest of the chunk with it: begun again on a new one
            // when nothing was changed yet, and otherwise reported as not known to have happened.
            if (!client.usable) throw error;
            settle(index, { error });
          }
        }
      }, { repeatable: () => !committed, timeoutMs: 30_000 + chunk.length * 2_000 });
    } catch (error) {
      for (const { index } of chunk) if (!outcomes[index]) settle(index, { error });
    }
  }
  return outcomes.map((outcome) => outcome ?? { error: new Error('not reached') });
}

/** The folder sent mail is kept in, from the folder list alone. */
export function sentFolderPath(entries: readonly ListResponse[]): string | undefined {
  return (entries.find((entry) => entrySelectable(entry) && entryHasUse(entry, '\\sent'))
    ?? entryByName(entries, SENT_NAMES))?.path;
}

/**
 * File a message this service sent into the mailbox's Sent folder.
 *
 * SMTP submission does not keep a copy on most providers, so without this a
 * reply written here would be missing from the conversation everywhere else.
 * Gmail and Outlook save submitted mail themselves; the caller should skip
 * them, or the copy appears twice. Returns the folder, or undefined when the
 * mailbox has no Sent folder to put it in, which is not an error.
 */
export async function appendToSent(account: Account, raw: Buffer): Promise<string | undefined> {
  // A letter with files is many megabytes going up the line, and is given the time that takes.
  const timeoutMs = 60_000 + transferAllowanceMs(raw.length);
  return withSession(account, async (client) => {
    const path = sentFolderPath(await listFolders(client));
    if (!path) return undefined;
    // Marked read: it is the owner's own message.
    if (!await client.append(path, raw, ['\\Seen'])) {
      throw new Error(`IMAP server rejected the append to ${path}`);
    }
    return path;
  }, { repeatable: false, timeoutMs });
}
