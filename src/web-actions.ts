/**
 * The part of the web view that does things.
 *
 * Reading what triage stored is the rest of the view. This file is where the
 * page stops being a window: marking a message dealt with or putting it off
 * until later, moving it in the mailbox, correcting a judgement, sending a
 * reply or a forward with what it carries, keeping each mailbox's signature,
 * asking the model a question, and telling this server which devices want
 * notifications.
 *
 * Three rules hold for every route here.
 *
 * 1. Who may: anything that touches a mailbox, sends mail or changes how
 *    future mail is judged needs a `write` session, which a browser gets only
 *    by signing in with MCP_WRITE_TOKEN. Marking something dealt with, or
 *    putting it off, changes what every reader sees, so once a deployment has
 *    set that token, the read token cannot do it either; with no write token
 *    configured the one credential is the owner's and may keep the page's own
 *    books. Asking a question and this device's notifications are reading,
 *    and work for a `read` session.
 * 2. From where: every route is a POST (or a GET that changes nothing) and
 *    the router refuses a POST another site started before it gets here.
 * 3. On record: each mailbox action and each sent message is written to the
 *    same audit tables the MCP write tools use.
 *
 * The mailbox, the SMTP server and the model are reached through a small
 * `WebBackend`, so the preview and the tests can stand in for all three.
 */
import { createHash } from 'node:crypto';
import { envFlag, envTextOpt } from './env.js';
import type { IncomingMessage } from 'node:http';
import { loadConfig, type Account } from './config.js';
import { buildLink } from './links.js';
import { MailboxUnreachableError } from './imap/connection.js';
import { outgoingRecord, sentMailEnabled } from './imap/sent.js';
import {
  appendToSent, applyMailActions, applyWebMailAction, AttachmentNotFoundError, AttachmentTooLargeError, fetchAttachmentByMessageId,
  fetchAttachmentManifestByMessageId, fetchReadableByMessageId, LiveMailError, MAIL_ACTIONS, MailActionError,
  type AttachmentManifestLookup, type BulkOutcome, type BulkTarget, type DownloadedAttachment, type LiveMessage, type LookupHint,
  type MessageHint, type WebMailAction, type WebMailActionResult,
} from './imap/client.js';
import {
  browseFolder, exactHint, handleShaped, liveHandle, mailboxFolders, parseLiveHandle, searchMailbox, useHandleKey,
  type FirstOf, type LiveHandle, type LivePage, type MailboxFolder, type SearchPage,
} from './imap/mailbox.js';
import {
  askMail, AssistantError, assistantConfigured, draftReply, type AskAnswer, type DraftInput,
} from './services/assistant.js';
import { sendTestPush, vapidKeys } from './services/push-dispatcher.js';
import { NOBODYS, StateStore, type MailRow } from './services/state.js';
import { isPushEndpoint, type PushSendResult } from './services/webpush.js';
import {
  addressed, attachmentCharset, attachmentContentType, attachmentFilename, attachmentLimitBytes, describeBytes,
  forwardEnvelope, MAX_ATTACHMENTS, replyEnvelope, savesSentCopy, SendError, sendingStatus, sendMail, transferAllowanceMs,
  type OutgoingAttachment, type OutgoingMail, type SentMail,
} from './smtp.js';
import {
  json, rateWindow, readJson, readJsonOrSize, text, textList, timedOut, within, type Session, type TimedOut, type WebResponse,
} from './web-http.js';
import type { Language } from './lang.js';
import { getLogger } from './logger.js';
import { suppressSelfForwards } from './services/triage.js';
import { htmlToText, secretKindOf, SENSITIVE_WORDS, type SensitiveKind } from './imap/message.js';
import { parseReadable } from './imap/readable.js';

const log = getLogger('web');

export interface WebBackend {
  read: (account: Account, messageId: string, hint?: LookupHint) => Promise<LiveMessage | undefined>;
  act: (
    account: Account, messageId: string, action: WebMailAction,
    options?: { destination?: string; folderHint?: string; hint?: MessageHint },
  ) => Promise<WebMailActionResult | undefined>;
  send: (account: Account, mail: OutgoingMail) => Promise<SentMail>;
  /** The original's attachments, as a forward offers them. */
  attachments: (account: Account, messageId: string, hint?: LookupHint) => Promise<AttachmentManifestLookup | undefined>;
  /** One of them, read for a forward, held to `limit` bytes. */
  attachment: (
    account: Account, messageId: string, partId: string, hint?: LookupHint, limit?: number,
  ) => Promise<DownloadedAttachment | undefined>;
  appendSent: (account: Account, raw: Buffer) => Promise<string | undefined>;
  savesSentCopy: (account: Account) => boolean;
  sending: (account: Account) => { available: boolean; reason?: string };
  assistant: () => boolean;
  ask: (store: StateStore, question: string, options: { lang: Language }) => Promise<AskAnswer>;
  draft: (input: DraftInput) => Promise<{ draft: string }>;
  testPush: (store: StateStore, endpoint: string) => Promise<PushSendResult>;
  /** A mailbox's folders, with their counts where the server gives them cheaply. */
  /** A mailbox's folders; with `counts: false`, without asking the server how many each holds, which is one request a folder. */
  folders: (account: Account, options?: { counts?: boolean }) => Promise<MailboxFolder[]>;
  /** One page of a folder, newest first, live. */
  browse: (account: Account, folder: string, options: { before?: string | null; limit?: number; firstOf?: FirstOf }) => Promise<LivePage>;
  /**
   * One action on many messages of one mailbox, over one connection; each
   * outcome is told to `each` as it is known.
   */
  bulk: (
    account: Account, targets: readonly BulkTarget[], action: WebMailAction, options: { destination?: string },
    each?: (index: number, outcome: BulkOutcome) => void,
  ) => Promise<BulkOutcome[]>;
  /** A search of the mailbox, live. */
  search: (
    account: Account,
    options: { query: string; folder?: string | null; before?: string | null; limit?: number; signal?: AbortSignal; firstOf?: FirstOf; subjectsOnly?: boolean },
  ) => Promise<SearchPage>;
  /**
   * A database handle for work that outlives its request. The one a request
   * is given is closed when the answer goes out, and a send or a mailbox
   * action that finishes after that still has to be recorded.
   */
  openStore: () => StateStore;
}

export const defaultBackend: WebBackend = {
  read: fetchReadableByMessageId,
  act: applyWebMailAction,
  send: (account, mail) => sendMail(account, mail),
  attachments: fetchAttachmentManifestByMessageId,
  // Read to be sent on: the file's bytes as the sender attached them.
  attachment: (account, messageId, partId, hint, limit) =>
    fetchAttachmentByMessageId(account, messageId, partId, hint, { ...(limit !== undefined ? { limit } : {}), asStored: true }),
  appendSent: appendToSent,
  savesSentCopy,
  sending: sendingStatus,
  assistant: assistantConfigured,
  ask: (store, question, options) => askMail(store, question, options),
  draft: (input) => draftReply(input),
  // On a handle of its own: a slow push service can outlast the request, and
  // what it finally says (delivered, or gone) still has to be written down.
  testPush: async (_store, endpoint) => {
    const own = new StateStore();
    try {
      return await sendTestPush(own, endpoint);
    } finally {
      own.close();
    }
  },
  openStore: () => new StateStore(),
  folders: (account, options) => mailboxFolders(account, { counts: options?.counts ?? true }),
  browse: browseFolder,
  search: searchMailbox,
  bulk: applyMailActions,
};

/** Whether this deployment offers notifications to installed copies of the page. */
/** A stored row as the owner's lists show it: with its provider, and its link out to the provider's own page. */
export function withLink(row: MailRow): Record<string, unknown> {
  let provider = '';
  try {
    provider = loadConfig().accounts.find((account) => account.username === row.account)?.provider ?? '';
  } catch {
    // No readable configuration: the row without its way out.
  }
  // The provider travels with the link so the browser can word it in its own language.
  return { ...row, provider, link: buildLink(provider, row.account, row.messageId ?? '') };
}

export function webPushEnabled(): boolean {
  return envFlag('WEB_PUSH_ENABLED', true);
}

export function configuredAccounts(): Account[] {
  try {
    return loadConfig().accounts;
  } catch {
    return [];
  }
}

// ---- A message read live, kept for a few minutes ----

/**
 * Opening a message reads it from the mailbox, and answering it, drafting a
 * reply and showing it again in another language would each read it again.
 * A short-lived copy in memory makes those free. Nothing is written to disk,
 * and the copy is dropped the moment the page changes the message.
 */
const LIVE_TTL_MS = 10 * 60_000;
const LIVE_MAX_ENTRIES = 24;
const LIVE_MAX_BYTES = 24 * 1024 * 1024;
const liveCache = new Map<string, { at: number; size: number; value: LiveMessage }>();
const liveInFlight = new Map<string, Promise<LiveMessage | undefined>>();

function liveSize(value: LiveMessage): number {
  const r = value.readable;
  return (r.html?.length ?? 0) + r.text.length + r.quoted.length + 2048;
}

function rememberLive(key: string, value: LiveMessage): void {
  liveCache.delete(key);
  liveCache.set(key, { at: Date.now(), size: liveSize(value), value });
  let total = 0;
  for (const entry of liveCache.values()) total += entry.size;
  // Oldest first: a Map iterates in insertion order.
  for (const [oldest, entry] of liveCache) {
    if (liveCache.size <= LIVE_MAX_ENTRIES && total <= LIVE_MAX_BYTES) break;
    liveCache.delete(oldest);
    total -= entry.size;
  }
}

/**
 * Drop what is remembered of a message, or of all of them.
 *
 * A read still on its way is abandoned too: it may be hung on a connection
 * that will take minutes to give up, and the next request for the message
 * must start a read of its own rather than wait behind it.
 */
export function forgetLive(key?: string): void {
  if (key === undefined) {
    liveCache.clear();
    liveInFlight.clear();
    return;
  }
  liveCache.delete(key);
  liveInFlight.delete(key);
}

/**
 * Where a stored message was last known to be: its folder, and its UID there
 * when that is known. Undefined when nothing is.
 *
 * Read while the request's database handle is open. It only makes a lookup
 * shorter, so a failure to read it is not a failure of the lookup.
 */
export function whereabouts(store: StateStore, row: MailRow): MessageHint | undefined {
  // Found anywhere but its remembered place, a message is the record's only from the record's sender.
  const sender = row.sender ? { sender: row.sender.toLowerCase() } : {};
  if (!row.folder) return row.sender ? sender : undefined;
  let place: { uid: number; uidValidity: string } | undefined;
  try {
    place = store.placeOf(row.dedupKey);
  } catch (error) {
    log.warn(`A message's place in its mailbox could not be read: ${String(error).slice(0, 120)}`);
  }
  return { folder: row.folder, ...(place ?? {}), ...sender };
}

/** What `act` is told about where to find the message. */
type ActHint = { folderHint?: string; hint?: MessageHint };
function actHint(store: StateStore, row: MailRow): ActHint {
  const hint = whereabouts(store, row);
  return hint ? { ...(hint.folder ? { folderHint: hint.folder } : {}), hint } : {};
}

/**
 * Keep where a message was just found, so that opening it again is a fetch.
 * A row that predates stored UIDs learns its own the first time it is read.
 */
export function rememberWhereabouts(store: StateStore, row: MailRow, live: LiveMessage | undefined): void {
  if (!live?.uid || !live.uidValidity || live.folder !== row.folder) return;
  // A read never moves where the record says its message is. A message found
  // by its Message-ID somewhere else in the folder may be another with the
  // same one (a copy, or a look-alike a sender wrote); while the folder is
  // the same version, the place known stays. Where none is known yet, or the
  // folder was rebuilt, it is learnt only from the record's own sender, as a
  // listing ties a message to a record (see recordOf).
  const at = store.placeOf(row.dedupKey);
  // Found where it was: nothing to learn. Found at another UID of this folder, the remembered one no longer
  // carries it (the lookup tries that first): it is learnt, by the same rule as a listing (see recordOf).
  if (at && at.uidValidity === live.uidValidity && at.uid === live.uid) return;
  const from = live.readable.from?.address?.toLowerCase() ?? '';
  if (!from || from !== (row.sender ?? '').toLowerCase()) return;
  try {
    store.rememberUid(row.dedupKey, live.folder, live.uid, live.uidValidity);
  } catch (error) {
    log.warn(`A message's place in its mailbox could not be noted: ${String(error).slice(0, 120)}`);
  }
}

/** The message as the mailbox has it now, from memory when it was read moments ago. */
export async function liveMessage(
  row: MailRow, account: Account, backend: WebBackend, hint?: MessageHint,
): Promise<LiveMessage | undefined> {
  if (!row.messageId) return liveCache.get(row.dedupKey)?.value;
  return readOnce(row.dedupKey, account, row.messageId, hint ?? (row.folder ? { folder: row.folder } : undefined), backend);
}

/** A message named by a key or a handle, as the mailbox has it now; from memory when it was read moments ago. */
export async function liveRead(target: MailTarget, backend: WebBackend): Promise<LiveMessage | undefined> {
  if (!target.messageId && !target.handle) return liveCache.get(target.cacheKey)?.value;
  return readOnce(target.cacheKey, target.account, target.messageId, target.hint, backend);
}

function readOnce(
  key: string, account: Account, messageId: string, hint: MessageHint | undefined, backend: WebBackend,
): Promise<LiveMessage | undefined> {
  const cached = liveCache.get(key);
  if (cached && Date.now() - cached.at < LIVE_TTL_MS) return Promise.resolve(cached.value);
  const running = liveInFlight.get(key);
  if (running) return running;
  const work: Promise<LiveMessage | undefined> = backend.read(account, messageId, hint)
    .then((value) => {
      // An abandoned read keeps its result to itself: something newer was asked for since.
      if (value && liveInFlight.get(key) === work) rememberLive(key, value);
      return value;
    })
    .finally(() => {
      if (liveInFlight.get(key) === work) liveInFlight.delete(key);
    });
  liveInFlight.set(key, work);
  return work;
}

// ---- What a key or a live handle names ----

/**
 * The message a request names, by a stored record's key (or Message-ID), or
 * by a live handle from a folder listed or searched live.
 *
 * A handle is read and acted on exactly where it says (see MessageHint.exact),
 * and refused when it no longer fits. When the mailbox of the handle has a
 * stored record with its Message-ID, that record is `row`: done, put off,
 * feedback and the audit are about it, as they would be from the triaged
 * list, while the mailbox is reached at the handle's place.
 */
export interface MailTarget {
  /** The stored record: named by its key, or found by the Message-ID a handle carries. */
  row: MailRow | undefined;
  /** The record as reading and acting see it: the stored one, or one made from the handle alone. */
  view: MailRow;
  account: Account;
  /** What the mailbox is asked for: the Message-ID, '' for a handle to a message that has none. */
  messageId: string;
  /** Where to look: where the record was last seen, or exactly where the handle says. */
  hint: MessageHint | undefined;
  /** What act() is told about where to look. */
  place: ActHint;
  /** Set when the message was named by a live handle. */
  handle?: LiveHandle;
  /** The string the request named it by. */
  ref: string;
  /** What a live read of it is kept under in memory. */
  cacheKey: string;
  /** For a handle: a stored record its message may be, which no listing tied; an action decides (see keepBooks). */
  untied?: MailRow;
}

// ---- Which stored record a live message is ----

/** A Message-ID the poller made up for a message that has none: it names that one UID. */
const MADE_UP_ID = /^<generated-[0-9a-f]{32}@mailsift>$/;

/**
 * The stored record a live message is, or undefined when it is not one.
 *
 * Two messages in one mailbox can share a Message-ID: the owner's Sent copy
 * and the one delivered to their inbox, a copy a rule filed elsewhere, or a
 * sender reusing another message's Message-ID on purpose. A Message-ID alone
 * names none of them. A live message is a record's own only where the record
 * says it is: the record whose remembered place (folder, UID, UIDVALIDITY) is
 * the message's, which holds for mail without a Message-ID too.
 *
 * A record with no remembered place in this version of the folder, or whose
 * remembered UID no longer carries its message, is matched by a listing, in
 * the same folder, only to its first message from its sender there (`first`:
 * the lowest UID of a message with its Message-ID from its sender, which the
 * listing asked the mailbox under its lock, see FirstOf):
 * the message the poller stored first, and the one a lookup by the record's
 * key finds and remembers. A later copy from the same sender, or one the
 * listing could not ask about, is not it. The place is then remembered, so a
 * handle to that message finds the record by its place from then on, after a
 * restart and in another process. A handle alone matches by place only.
 * Gmail's own message id would settle it there too, but the store does not
 * keep it.
 */
export function recordOf(
  store: StateStore,
  account: string,
  place: { id: string; folder: string; uid: number; uidValidity: string; sender?: string; first?: number | null },
  /** The record with this Message-ID when the caller looked it up already; null when there is none. */
  known?: MailRow | null,
): MailRow | undefined {
  // The record whose message is at exactly this place: one message, whether or not it has a Message-ID.
  const there = store.recordAt(account, place.folder, place.uid, place.uidValidity);
  if (there && (!place.id || !there.messageId || there.messageId === place.id || MADE_UP_ID.test(there.messageId))) return there;
  if (!place.id) return undefined;
  const row = known === undefined ? store.storedFor(account, [place.id]).get(place.id) : known ?? undefined;
  if (!row || row.folder !== place.folder) return undefined;
  // Remembered elsewhere in this version of the folder, this is another message with its Message-ID, unless the
  // mailbox said (as `first`) that the remembered UID no longer carries it and this is the first from its sender.
  const same = Boolean(place.sender && row.sender) && place.sender!.toLowerCase() === row.sender!.toLowerCase();
  // From the record's sender, and the first such message in the folder, as the mailbox said under the listing's lock.
  if (!same || place.first !== place.uid) return undefined;
  // The listing read it from the record's sender, where the record is: its place, from now on.
  try {
    store.rememberUid(row.dedupKey, place.folder, place.uid, place.uidValidity);
  } catch (error) {
    log.warn(`A message's place in its mailbox could not be noted: ${String(error).slice(0, 120)}`);
  }
  return row;
}

const MOVES = new Set<WebMailAction>(['move', 'archive', 'trash', 'inbox', 'spam', 'not_spam']);

/**
 * A message mailsift never stored, about to be moved by the owner, is filed
 * as theirs under its Message-ID before the move is sent: should the answer
 * be lost after the server did it, the poll still does not take it for new
 * mail where it lands. Filing one that then did not move is harmless: the
 * poll had not taken it where it is, and moving it later is the owner's doing
 * too. One without a Message-ID is filed once the server says where it
 * landed, under the id the poller would make up for it there (see keepBooks).
 */
export function fileBeforeMoving(db: StateStore, target: MailTarget, action: WebMailAction): void {
  if (target.row || !target.handle || !MOVES.has(action) || !target.messageId) return;
  try {
    db.fileByOwner(`${target.account.username}|${target.messageId}`, target.account.username);
  } catch (error) {
    log.warn(`A message the owner moved could not be noted: ${String(error).slice(0, 120)}`);
  }
}

/**
 * Whether what an action touched is the stored record's own message: the one
 * at the record's remembered place, or, found anywhere else, one from the
 * record's sender. The lookup already holds to this (see MessageHint.sender);
 * the books hold to it again, so a record never follows another message.
 */
function actedOnRecord(db: StateStore, row: MailRow, result: WebMailActionResult): boolean {
  // A mailbox that did not say what it acted on is believed, as before.
  if (result.sourceUid === undefined) return true;
  const at = db.placeOf(row.dedupKey);
  if (at && result.sourceFolder === row.folder && at.uid === result.sourceUid && at.uidValidity === result.sourceUidValidity) return true;
  if (!row.sender || result.sourceFrom === undefined) return !row.sender;
  return result.sourceFrom.toLowerCase() === row.sender.toLowerCase();
}

/** The stored record a handle's message may be, untied: its Message-ID, in its folder, and a sender to check it by. */
function untiedRecord(store: StateStore, account: string, handle: LiveHandle): MailRow | undefined {
  if (!handle.messageId || MADE_UP_ID.test(handle.messageId)) return undefined;
  const row = store.storedFor(account, [handle.messageId]).get(handle.messageId);
  return row && row.folder === handle.folder && row.sender ? row : undefined;
}

/** A record made from a handle alone, for a message nothing was stored about. */
function handleRow(handle: LiveHandle, ref: string, account: Account): MailRow {
  return {
    dedupKey: ref, messageId: handle.messageId || null, threadKey: null, account: account.username, accountLabel: account.name,
    subject: null, sender: null, senderName: null, folder: handle.folder, inSpam: false, importance: null, category: null,
    summary: null, reason: null, deadline: null, decidedBy: null, pushed: false, withheld: false, mailDate: null,
    createdAt: '', handledAt: null, snoozedUntil: null, ...NOBODYS,
  };
}

/**
 * What a key or a handle names, or the answer that refuses it. A string
 * shaped like a handle only ever names a live message; one that is also the
 * key or the Message-ID of a stored record is refused rather than guessed
 * between, since a sender can write a Message-ID that spells a handle.
 */
export function resolveTarget(store: StateStore, ref: string): { target: MailTarget } | { refused: WebResponse } {
  if (!handleShaped(ref)) {
    const row = ref ? store.getMail(ref) : undefined;
    if (!row) return { refused: json(404, { ok: false, error: { code: 'notFound', message: 'not found' } }) };
    const account = accountOf(row);
    if (!account) return { refused: json(409, { ok: false, error: { code: 'unconfigured', message: 'this mailbox is no longer configured' } }) };
    const hint = whereabouts(store, row);
    return {
      target: {
        row, view: row, account, messageId: row.messageId ?? '', hint,
        place: hint ? { ...(hint.folder ? { folderHint: hint.folder } : {}), hint } : {}, ref, cacheKey: row.dedupKey,
      },
    };
  }
  useHandleKey(store);
  const handle = parseLiveHandle(ref);
  if (!handle) return { refused: json(400, { ok: false, error: { code: 'badHandle', message: 'not a live handle this server made' } }) };
  if (store.recordsFor(ref.trim()).length) {
    return {
      refused: json(400, {
        ok: false,
        error: { code: 'ambiguousHandle', message: 'this is a live handle and also the key or Message-ID of a stored message; name the stored message by its key' },
      }),
    };
  }
  const account = configuredAccounts().find((candidate) => candidate.username === handle.account);
  if (!account) return { refused: json(409, { ok: false, error: { code: 'unconfigured', message: 'this mailbox is not configured' } }) };
  const canonical = liveHandle(handle);
  // The record of this very message, never of another that shares its Message-ID.
  const row = recordOf(store, account.username, {
    id: handle.messageId, folder: handle.folder, uid: handle.uid, uidValidity: handle.uidValidity,
  });
  // A record with this Message-ID in this folder that no listing tied (it could not ask, or the record's place is
  // gone): an action decides it under its own lock, with the record's own lookup (see MessageHint.recordHint).
  const untied = row ? undefined : untiedRecord(store, account.username, handle);
  const recordHint = untied ? whereabouts(store, untied) : undefined;
  const hint: MessageHint = { ...exactHint(handle), ...(recordHint ? { recordHint } : {}) };
  return {
    target: {
      row, view: row ?? handleRow(handle, canonical, account), account, messageId: handle.messageId, hint,
      place: { folderHint: handle.folder, hint }, handle, ref: canonical, cacheKey: canonical, ...(untied ? { untied } : {}),
    },
  };
}

/** What a mail action's audit row names a message by: its Message-ID, or where it is when it has none. */
function auditId(target: MailTarget): string {
  return target.messageId || (target.handle ? `uid ${target.handle.uid} in ${target.handle.folder}` : target.view.dedupKey);
}

/**
 * The answer for a live handle that no longer fits: the folder is gone, was
 * rebuilt, or no longer has that message at that UID. Nothing was read or
 * changed; the folder is to be listed again.
 */
export function staleHandle(error: LiveMailError): WebResponse {
  const words = {
    folder: 'the folder this message was listed in is gone',
    stale: 'the folder was rebuilt since it was listed; list it again',
    moved: 'the message is no longer where the folder listed it; list the folder again',
    cursor: 'the folder changed since it was listed; list it again from the top',
  }[error.code];
  return json(error.code === 'folder' ? 404 : 409, { ok: false, error: { code: error.code === 'cursor' ? 'liveCursor' : 'liveStale', message: words, reason: error.code } });
}

/** The stored record a key or a handle names, for what only a stored message has: done, later, feedback. */
function storedKey(store: StateStore, ref: string): { key: string } | { refused: WebResponse } {
  if (!handleShaped(ref)) return { key: ref };
  const resolved = resolveTarget(store, ref);
  if ('refused' in resolved) return resolved;
  if (!resolved.target.row) {
    return {
      refused: json(409, {
        ok: false,
        error: { code: 'notStored', message: 'mailsift has not stored this message, so it has no place in the queue or a judgement to correct' },
      }),
    };
  }
  return { key: resolved.target.row.dedupKey };
}

// ---- Shared pieces ----

export interface ActionContext {
  session: Session;
  backend: WebBackend;
  lang: Language;
  client: string;
  /** A stored row as the list shows it: with its provider and its link out. */
  decorate: (row: MailRow) => Record<string, unknown>;
  /**
   * Whether this session may mark mail dealt with and manage every device's
   * notifications: a write session, or any session where no write token is
   * configured and the single credential is therefore the owner's.
   */
  mayMark: boolean;
  /** A mark of the token this session holds (see credentialMark); '' when none is required. */
  credential: string;
  /** Set for a caller that is not the page. Its calls are audited under the tool's own name by whoever made them. */
  origin?: 'mcp';
  /**
   * Who is acting, as the ledger writes them (`owner`, `agent:<name>`), and
   * what they said of it. Written on a message that is settled, so the owner
   * reads who settled it and why. Absent, it is the owner at the page.
   */
  actor?: string;
  note?: string;
  /** Whether rows are given with their provider and link (see withLink): the owner's view. */
  links?: boolean;
  /**
   * Whether this caller's spam and not-spam votes count toward the sender
   * rules: the owner's do, an agent's only while its rules grant stands.
   * Absent, they count.
   */
  votes?: boolean;
  /**
   * Whether this caller is shown what a message carrying a verification code,
   * a sign-in link or a credential says, and may quote or forward one: the
   * owner, and an agent granted codes. Absent, it is.
   */
  codes?: boolean;
}

/**
 * Whether the message a target names carries a verification code, a sign-in
 * link or a credential: `secret`, `clear`, `gone` (no longer where it was) or
 * `unknown` (the mailbox did not say). This decides what a caller who may not
 * see codes is given of it, and anything but `clear` gives it nothing.
 *
 * A stored message filed as such mail is one. Any other is read as the reader
 * reads it, quoted text included (from the copy kept a few minutes, else the
 * mailbox): the poller judged a message without what it quotes, and before
 * credentials were looked for at all.
 */
export async function secretVerdict(target: MailTarget, backend: WebBackend): Promise<'secret' | 'clear' | 'gone' | 'unknown'> {
  if (target.row && (target.row.verificationCode || SENSITIVE_SUBJECTS.has(target.row.subject ?? ''))) return 'secret';
  try {
    const live = await within(liveRead(target, backend), LIVE_TIMEOUT_MS, 'live_read');
    if (timedOut(live)) return 'unknown';
    if (!live) return 'gone';
    const r = live.readable;
    return secretKindOf(r.subject || target.view.subject || '', everythingSaid(r)) ? 'secret' : 'clear';
  } catch (error) {
    return error instanceof LiveMailError ? 'gone' : 'unknown';
  }
}

/**
 * All a message read live says, for judging whether it carries a code, a
 * sign-in link or a credential: its text, what it quotes, and its HTML as
 * text, which may say what a stub of a plain part does not.
 */
export function everythingSaid(r: { text: string; quoted: string; html?: string | null }): string {
  if (!r.html) return `${r.text}\n${r.quoted}`;
  // What the links point at, which the text of an HTML part does not show: a sign-in link is often only there.
  const targets = [...r.html.matchAll(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)].map((match) => match[1] ?? match[2] ?? match[3] ?? '');
  return `${r.text}\n${r.quoted}\n${htmlToText(r.html)}\n${targets.join('\n')}`;
}

/**
 * Files that are a key by their name alone, whatever bytes they hold: an SSH
 * key, and the containers of keys that cannot be read as text. A `.pem`, a
 * `.key` or an `.asc` is judged by what it holds instead (a certificate, a
 * Keynote file or a PGP signature is no secret; a private key in one is).
 */
const KEY_FILE = /(?:^|[\\/])(?:id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|[^\\/]*\.(?:p12|pfx|ppk|kdbx|jks|keystore|ovpn))$/i;
/** A message carried as a file, by its type or its name. */
const MESSAGE_FILE = /^message\/(?:rfc822|global)\b/i;

/**
 * Whether a file carries a code, a sign-in link or a credential: a key by its
 * name, a message forwarded as a file by what it says, any other by its first
 * 256 KiB read as text. Decides what a caller who may not see codes is given.
 */
export async function fileCarriesSecret(filename: string, contentType: string, content: Buffer): Promise<boolean> {
  if (KEY_FILE.test(filename.trim())) return true;
  if (MESSAGE_FILE.test(contentType) || /\.eml$/i.test(filename.trim())) {
    const inner = await parseReadable(content);
    if (secretKindOf(inner.subject ?? '', everythingSaid(inner))) return true;
  }
  // Read as text three ways: UTF-8; with the zero bytes of UTF-16 taken out, which leaves its ASCII as it was;
  // and as GB18030, in which Chinese mail around a code is often written.
  const head = content.subarray(0, 256 * 1024);
  const readings = [head.toString('utf8'), head.toString('latin1').replace(/\u0000/g, '')];
  try { readings.push(new TextDecoder('gb18030').decode(head)); } catch { /* no such decoder here: two readings */ }
  return readings.some((text) => Boolean(secretKindOf(filename, text)));
}

/** The subjects a sensitive message is stored under in place of its own (see the watcher). */
const SENSITIVE_SUBJECTS = new Set(Object.values(SENSITIVE_WORDS).map((words) => words.subject));

/** What each kind of sensitive message carries, as a refusal names it. */
const SENSITIVE_CARRIES: Record<SensitiveKind, string> = {
  code: 'a verification code', link: 'a sign-in link', secret: 'a credential',
};

/**
 * The refusal of a quote or a forward of a message that carries a code, a
 * sign-in link or a credential, to a caller who is not shown those: either
 * would put it in a letter. Undefined for any other message or caller.
 */
function notQuoted(ctx: ActionContext, subject: string, r: { text: string; quoted: string; html?: string | null }): WebResponse | undefined {
  if (ctx.codes !== false) return undefined;
  const kind = secretKindOf(subject, everythingSaid(r));
  if (!kind) return undefined;
  return json(403, {
        ok: false,
        error: { code: 'sensitive', message: `this message carries ${SENSITIVE_CARRIES[kind]}, which this caller is not shown, so it is neither quoted nor forwarded`, kind },
      });
}

const LIVE_TIMEOUT_MS = 25_000;
const ACTION_TIMEOUT_MS = 30_000;
const SEND_TIMEOUT_MS = 60_000;
const AI_TIMEOUT_MS = 50_000;

/** A person asking the model questions, not a loop: twenty a minute is generous. */
const allowAssistantMinute = rateWindow(20);

/**
 * Every model call the page makes in a day, across all sessions.
 *
 * The per-minute window is per client; this is the ceiling on what the page
 * can spend whoever is asking, including a holder of the read token. Counted
 * in memory: a restart forgives the day, which costs less than a table.
 */
const assistantDay = { day: '', used: 0 };

function assistantDailyLimit(): number {
  // An empty setting is "not set", not zero.
  const raw = envTextOpt('WEB_ASSISTANT_DAILY_LIMIT');
  const value = raw ? Number(raw) : 300;
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 300;
}

export function resetAssistantBudget(): void {
  assistantDay.day = '';
  assistantDay.used = 0;
}

/**
 * The day a budget is counted in: the date on the server's clock (TZ), the
 * one the page means by "it resets tomorrow". Not the UTC date, which turns
 * at 08:00 in China and at 19:00 the evening before in New York.
 */
function localDay(now: Date): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

/** Take one model call from the budgets, or say which one is spent. */
function assistantBudget(client: string, now = new Date()): WebResponse | undefined {
  const day = localDay(now);
  if (assistantDay.day !== day) {
    assistantDay.day = day;
    assistantDay.used = 0;
  }
  if (assistantDay.used >= assistantDailyLimit()) {
    return json(429, { ok: false, error: { code: 'assistant_daily', message: "today's assistant budget is spent" } });
  }
  if (!allowAssistantMinute(client)) {
    return { ...json(429, { ok: false, error: { code: 'assistant_rate', message: 'too many requests; wait a minute' } }), headers: { 'retry-after': '60' } };
  }
  assistantDay.used += 1;
  return undefined;
}

/** Give back a call taken from the budgets that never reached the model: refused, or with nothing to send it. */
function refundAssistant(client: string, now = new Date()): void {
  if (assistantDay.day === localDay(now) && assistantDay.used > 0) assistantDay.used -= 1;
  allowAssistantMinute.giveBack(client);
}

/** Whether a failed assistant call stopped before the model was asked: nothing to give it, or not to be given. */
const neverAsked = (error: unknown): boolean =>
  error instanceof AssistantError && (error.code === 'refused' || error.code === 'unavailable');
/** Mail leaves under the owner's name; ten a minute is more than a person types. */
let allowSend = rateWindow(10);

/**
 * Whether the request a piece of work belongs to has been answered.
 *
 * The database handle a request is given is closed when its answer goes out.
 * A mailbox action or a send can finish after that: the page was told it
 * timed out, and then the server took the message after all. What happened
 * still has to be written down, or the audit says "failed" about mail that
 * left and the page offers to send it again.
 */
export interface Life { over: boolean }

/**
 * Run bookkeeping on the request's own handle while the request is alive, and
 * on a handle of its own once the request has been answered.
 */
export function record<T>(ctx: ActionContext, store: StateStore, life: Life, work: (db: StateStore) => T): T {
  if (!life.over) return work(store);
  const own = ctx.backend.openStore();
  try {
    return work(own);
  } finally {
    own.close();
  }
}

/** Bookkeeping that must not undo what it is recording: a failure here is logged, never thrown. */
export function quietly(what: string, work: () => void): void {
  try {
    work();
  } catch (error) {
    log.warn(`${what} could not be recorded: ${String(error).slice(0, 160)}`);
  }
}

/** Who is acting, for the row a message is settled on: the owner at the page, unless the context names an agent. */
export const whoOf = (ctx: ActionContext): { actor: string; note?: string; votes?: boolean } =>
  ({ actor: ctx.actor ?? 'owner', ...(ctx.note ? { note: ctx.note } : {}), ...(ctx.votes === false ? { votes: false } : {}) });

export const readOnly = (): WebResponse =>
  json(403, { ok: false, error: { code: 'readOnly', message: 'this session is read-only; sign in with the write token to act on mail' } });

const badRequest = (error: string): WebResponse => json(400, { ok: false, error: { code: 'badRequest', message: error } });

/**
 * The answer for a mailbox request that failed.
 *
 * A provider that is not answering is said as that, in words of the page's
 * own: it is nobody's fault here and trying again is the whole remedy. Any
 * other failure keeps its code and its detail.
 */
export function mailboxFailure(error: unknown, code: string, what: string): WebResponse {
  if (error instanceof LiveMailError) return staleHandle(error);
  if (error instanceof MailboxUnreachableError) {
    return {
      ...json(503, { ok: false, error: { code: 'mailboxUnreachable', message: 'the mail provider is not answering right now' } }),
      headers: { 'retry-after': '15' },
    };
  }
  const detail = String(error).slice(0, 200);
  return json(502, { ok: false, error: { code: code, message: `${what}: ${detail}`, detail } });
}

function accountOf(row: MailRow): Account | undefined {
  return configuredAccounts().find((candidate) => candidate.username === row.account);
}

function assistantFailure(error: unknown): WebResponse {
  if (error instanceof AssistantError) {
    const status = { unavailable: 503, refused: 422, timeout: 504, failed: 502 }[error.code];
    return json(status, { ok: false, error: { code: `assistant_${error.code}`, message: error.message } });
  }
  // The model's own words and the mail it was shown stay out of the log.
  log.warn(`Assistant request failed: ${String(error).slice(0, 120)}`);
  return json(502, { ok: false, error: { code: 'assistant_failed', message: 'the assistant request failed' } });
}

// ---- Dealt with ----

/** What may be asked for a message: by the page, and by an MCP caller holding the write credential. */
const PAGE_ACTIONS = new Set<WebMailAction>(MAIL_ACTIONS);

/**
 * The page's actions for a caller that is not a browser.
 *
 * The MCP server gives a caller holding the write credential what a write
 * session of the page has, and it does so by running the page's own code:
 * markHandled, snoozeMail, actOnMail, sendMessage, replyDraft, forwardDraft
 * and saveSignature below are what the routes call. There is one implementation
 * of each action and of every check around it, so the two cannot drift
 * apart. Work one of them starts may
 * outlast the call; `life` is ended when the call returns, as it is for a
 * request, so such work finishes on a database handle of its own.
 */
export async function asWriteSession<T>(
  client: string, backend: Partial<WebBackend> | undefined, run: (ctx: ActionContext, life: Life) => Promise<T>,
  lang: Language = 'en',
  who?: { actor: string; note?: string | undefined; owner?: boolean | undefined; votes?: boolean | undefined; codes?: boolean | undefined },
): Promise<T> {
  const life: Life = { over: false };
  const ctx: ActionContext = {
    session: 'write', backend: { ...defaultBackend, ...(backend ?? {}) }, lang, client,
    // The owner is shown each message with its provider and its way out to the provider's own page.
    decorate: who?.owner ? withLink : (row) => ({ ...row }), mayMark: true, credential: who?.owner ? 'owner' : '', origin: 'mcp',
    ...(who?.owner ? { links: true } : {}),
    ...(who ? {
      actor: who.actor, ...(who.note ? { note: who.note } : {}),
      ...(who.votes === false ? { votes: false } : {}), ...(who.codes === false ? { codes: false } : {}),
    } : {}),
  };
  try {
    return await run(ctx, life);
  } finally {
    life.over = true;
  }
}

async function handleHandled(req: IncomingMessage, store: StateStore, ctx: ActionContext, life: Life): Promise<WebResponse> {
  if (!ctx.mayMark) return readOnly();
  return markHandled(await readJson(req), store, ctx, life);
}

/** Say a message is dealt with, or put it back. `body`: key, and handled (false to put it back). */
export async function markHandled(
  body: Record<string, unknown> | undefined, store: StateStore, ctx: ActionContext, life: Life,
): Promise<WebResponse> {
  if (!ctx.mayMark) return readOnly();
  const ref = text(body?.['key'], 5000);
  if (!ref) return badRequest('key is required');
  const stored = storedKey(store, ref);
  if ('refused' in stored) return stored.refused;
  const key = stored.key;
  const handled = body?.['handled'] !== false;
  const row = store.setHandled(key, handled, false, whoOf(ctx));
  if (!row) return json(404, { ok: false, error: { code: 'notFound', message: 'not found' } });
  if (ctx.origin !== 'mcp') store.recordMcpAudit(handled ? 'web:handled' : 'web:unhandled', ctx.client, true, row.dedupKey);
  // "Done" here should mean done there too: where the session may write, the
  // message is marked read in its mailbox. Not awaited, because the queue has
  // already moved on, and not fatal, because the page's own state is what
  // the reader asked to change. It is a change to a mailbox all the same, so
  // it goes on record like one.
  if (handled && ctx.session === 'write' && row.messageId) {
    const account = accountOf(row);
    if (account) {
      const messageId = row.messageId;
      const audit = {
        account: row.account, messageId, action: 'mark_read', client: ctx.client,
        ...(row.folder ? { sourceFolder: row.folder } : {}),
      };
      void ctx.backend.act(account, messageId, 'mark_read', actHint(store, row)).then(
        (result) => {
          forgetLive(row.dedupKey);
          quietly('Marking a handled message read', () => record(ctx, store, life, (db) => db.recordMailAction(
            result ? { ...audit, success: true, sourceFolder: result.sourceFolder } : { ...audit, success: false, error: 'not found' },
          )));
        },
        (error: unknown) => {
          log.warn(`Marking a handled message read failed: ${String(error).slice(0, 160)}`);
          quietly('Marking a handled message read', () => record(ctx, store, life, (db) => db.recordMailAction(
            { ...audit, success: false, error: String(error).slice(0, 300) },
          )));
        },
      );
    }
  }
  return json(200, { key: row.dedupKey, handled, handledAt: row.handledAt, attention: store.attentionCount() });
}

// ---- Later: put off until a time ----

/** A reminder further off than this is a note for a calendar, not a to-do put off. */
const SNOOZE_MAX_DAYS = 366;

/**
 * The moment a reminder is asked for, as an ISO 8601 UTC time, or a reason it
 * cannot be one. Only a time that says its offset is taken: a bare "09:00"
 * means a different moment on the server than where it was meant.
 */
export function snoozeTime(value: unknown, now = Date.now()): { at: string } | { refused: string; code: string } {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(value.trim())) {
    return { refused: 'until must be an ISO 8601 time with its offset, \'now\' or null', code: 'badRequest' };
  }
  const at = Date.parse(value.trim());
  if (!Number.isFinite(at)) return { refused: 'until is not a time', code: 'badRequest' };
  if (at <= now) return { refused: 'until is in the past; a reminder needs a time still to come', code: 'snoozePast' };
  if (at > now + SNOOZE_MAX_DAYS * 86_400_000) return { refused: 'until is more than a year ahead', code: 'snoozeFar' };
  return { at: new Date(at).toISOString() };
}

async function handleSnooze(req: IncomingMessage, store: StateStore, ctx: ActionContext, life: Life): Promise<WebResponse> {
  if (!ctx.mayMark) return readOnly();
  return snoozeMail(await readJson(req), store, ctx, life);
}

/**
 * Put a message off until a time, bring it back now, or cancel its reminder.
 * `body`: key, and until: an ISO 8601 time with its offset; 'now'; or null.
 *
 * 'now' is "Back now": the reminder counts as having come, so the message is
 * in the queue whatever it was judged, as it would have been at its time
 * (see StateStore.wakeNow), and nobody is notified, since the one who asked
 * is the owner. It is also how the page undoes putting off again a reminder
 * that had already come. null takes the reminder away and leaves the message
 * to its judgement, which is the way back from putting off a message that
 * had none.
 *
 * The queue's own bookkeeping, like marking done, so it is open to the same
 * sessions and changes nothing in the mailbox. Who may mark mail done may
 * say when to be reminded of it. `inQueue` says where the message is now.
 */
export async function snoozeMail(
  body: Record<string, unknown> | undefined, store: StateStore, ctx: ActionContext, _life: Life,
): Promise<WebResponse> {
  if (!ctx.mayMark) return readOnly();
  const ref = text(body?.['key'], 5000);
  if (!ref) return badRequest('key is required');
  if (!body || !('until' in body)) {
    return badRequest('until is required: a time, \'now\' to bring the message back now, or null to cancel the reminder');
  }
  const stored = storedKey(store, ref);
  if ('refused' in stored) return stored.refused;
  const key = stored.key;
  let row: MailRow | undefined;
  let audit: string;
  if (body['until'] === 'now') {
    row = store.wakeNow(key);
    audit = 'web:wake';
  } else if (body['until'] === null) {
    row = store.setSnoozed(key, null);
    audit = 'web:unsnooze';
  } else {
    const parsed = snoozeTime(body['until']);
    if ('refused' in parsed) return json(400, { ok: false, error: { code: parsed.code, message: parsed.refused } });
    row = store.setSnoozed(key, parsed.at);
    audit = 'web:snooze';
  }
  if (!row) return json(404, { ok: false, error: { code: 'notFound', message: 'not found' } });
  if (ctx.origin !== 'mcp') store.recordMcpAudit(audit, ctx.client, true, row.dedupKey);
  return json(200, {
    key: row.dedupKey, snoozedUntil: row.snoozedUntil, handledAt: row.handledAt,
    inQueue: store.inAttention(row.dedupKey), row: ctx.decorate(row), attention: store.attentionCount(),
  });
}

async function handleAction(req: IncomingMessage, store: StateStore, ctx: ActionContext, life: Life): Promise<WebResponse> {
  if (ctx.session !== 'write') return readOnly();
  return actOnMail(await readJson(req), store, ctx, life);
}

/**
 * Do one thing to a message in its mailbox. `body`: key (a stored record's
 * key, or a live handle), action, and for a move its destination folder.
 *
 * A message named by a handle is acted on exactly where the handle says, and
 * refused when it is no longer there. What only a stored message has (being
 * dealt with, where the page will look for it next) is kept for the stored
 * record when there is one.
 */
export async function actOnMail(
  body: Record<string, unknown> | undefined, store: StateStore, ctx: ActionContext, life: Life,
): Promise<WebResponse> {
  if (ctx.session !== 'write') return readOnly();
  const ref = text(body?.['key'], 5000);
  const action = text(body?.['action'], 40) as WebMailAction;
  if (!ref || !PAGE_ACTIONS.has(action)) return badRequest('key and a supported action are required');
  const destination = action === 'move' ? text(body?.['destination'], 500) : '';
  if (action === 'move' && !destination) return badRequest('a move needs a destination folder');
  const resolved = resolveTarget(store, ref);
  if ('refused' in resolved) return resolved.refused;
  const target = resolved.target;
  if (!target.messageId && !target.handle) return json(404, { ok: false, error: { code: 'notFound', message: 'not found' } });
  const account = target.account;

  const audit = mailAudit(target, action, ctx.client, destination);
  // What the mailbox said, written down and turned into an answer. This runs
  // when the mailbox answers, which may be after the page stopped waiting:
  // the message has moved either way, and the row has to follow it.
  const settle = (db: StateStore, result: WebMailActionResult | undefined): WebResponse => {
    if (!result) {
      db.recordMailAction({ ...audit, success: false, error: 'not found' });
      return json(404, { ok: false, error: { code: 'actionNotFound', message: 'message not found in the mailbox' } });
    }
    const before = action === 'spam' ? db.feedbackRuleHints(2) : undefined;
    const kept = keepBooks(db, target, action, result, audit, whoOf(ctx));
    // A vote that made a rule is said, as the judgement line says it: it changes how the sender's mail is judged.
    const muted = before ? newlyMuted(before, db.feedbackRuleHints(2)) : [];
    return json(200, {
      ok: true, action, ...(kept.after ? { row: ctx.decorate(kept.after) } : {}), attention: db.attentionCount(),
      ...(result.already ? { already: true } : {}),
      ...(muted.length ? { muted } : {}),
      // Where a live message is now, and its handle there when the server said its new UID.
      ...(kept.moved ? { moved: kept.moved } : {}),
    });
  };
  const refused = (error: unknown): WebResponse => {
    if (error instanceof LiveMailError) return staleHandle(error);
    if (error instanceof MailActionError) return json(409, { ok: false, error: { code: `action_${error.code}`, message: error.message } });
    // Said as the reader and the folders say it, not as the connection's own error.
    if (error instanceof MailboxUnreachableError) return mailboxFailure(error, 'actionFailed', 'the mailbox action failed');
    return json(502, { ok: false, error: { code: 'actionFailed', message: 'the mailbox action failed', detail: String(error).slice(0, 200) } });
  };
  fileBeforeMoving(store, target, action);
  const work: Promise<WebResponse> = ctx.backend.act(
    account, target.messageId, action, { ...target.place, ...(destination ? { destination } : {}) },
  ).then(
    (result) => record(ctx, store, life, (db) => settle(db, result)),
    (error: unknown) => {
      quietly('A failed mailbox action', () => record(ctx, store, life, (db) => db.recordMailAction(
        { ...audit, success: false, error: String(error).slice(0, 300) },
      )));
      return refused(error);
    },
  );
  try {
    const answer = await within(work, ACTION_TIMEOUT_MS, 'action');
    if (!timedOut(answer)) return answer;
    // Not known to have failed. If the mailbox does it after all, that is recorded then.
    store.recordMailAction({ ...audit, success: false, error: 'timeout' });
    return json(504, { ok: false, error: { code: 'actionTimeout', message: 'the mailbox did not answer in time' } });
  } catch (error) {
    // The mailbox did it and the bookkeeping failed: say so rather than report a failed action.
    log.warn(`A mailbox action could not be recorded: ${String(error).slice(0, 160)}`);
    return json(500, { ok: false, error: { code: 'actionFailed', message: 'the action was applied but could not be recorded', detail: 'bookkeeping' } });
  }
}

/** The audit row of one mail action, before what came of it is known. */
export function mailAudit(target: MailTarget, action: WebMailAction, client: string, destination = ''): {
  account: string; messageId: string; action: string; client: string; sourceFolder?: string; destinationFolder?: string;
} {
  return {
    account: target.account.username, messageId: auditId(target), action, client,
    ...(target.view.folder ? { sourceFolder: target.view.folder } : {}),
    // Where a move was aimed, so a refused one can still be traced; a move that goes through records where it landed.
    ...(destination ? { destinationFolder: destination } : {}),
  };
}

/**
 * What one action that went through leaves behind: its audit row, and for
 * a stored message its books. The record follows the message to its new
 * folder; filing it away (archive, bin, spam) is dealing with it; and spam
 * or not spam is feedback the triage learns from, as the owner said it.
 */
export function keepBooks(
  db: StateStore, target: MailTarget, action: WebMailAction, result: WebMailActionResult, audit: ReturnType<typeof mailAudit>,
  who: { actor?: string | undefined; note?: string | undefined; votes?: boolean | undefined } = {},
): { after?: MailRow; moved?: { folder: string; handle?: string } } {
  db.recordMailAction({
    ...audit, success: true, sourceFolder: result.sourceFolder,
    ...(result.destinationFolder ? { destinationFolder: result.destinationFolder } : {}),
  });
  forgetLive(target.cacheKey);
  if (target.row) forgetLive(target.row.dedupKey);
  // An untied record whose own lookup, under the action's lock, picked this very message: it is the record's.
  const mine = target.row ?? (target.untied && result.recordPicks ? target.untied : undefined);
  // The books are the record's only when the message acted on is the record's own (see actedOnRecord).
  const row = mine && actedOnRecord(db, mine, result) ? mine : undefined;
  // Placed where it was found, when the action did not move it (a move records where it landed, below).
  if (row && !target.row && target.handle && !result.destinationFolder) {
    db.rememberUid(row.dedupKey, target.handle.folder, target.handle.uid, target.handle.uidValidity);
  }
  // The row follows the message, so the next read looks where it now is.
  if (row && result.destinationFolder) {
    db.updateMailLocation(row.dedupKey, result.destinationFolder, Boolean(result.destinationIsSpam), {
      ...(result.destinationUid && result.destinationUidValidity
        ? { uid: result.destinationUid, uidValidity: result.destinationUidValidity } : {}),
    });
  }
  // Filing a message away is dealing with it, and so is putting it in the bin by the bin's name, or in spam.
  if (row && (action === 'archive' || action === 'trash' || action === 'spam' || result.destinationIsTrash)) {
    // Done because it was put in spam is remembered as that: taken out of spam again, it is open again.
    db.setHandled(row.dedupKey, true, action === 'spam', who);
  }
  if (row && action === 'not_spam') db.undoSpamDone(row.dedupKey);
  // Once per message: pressed again on a message already in spam, it is not a second vote against its sender.
  if (row && (action === 'spam' || action === 'not_spam') && !result.already) {
    // Against this record, by its key: its Message-ID alone could name another one.
    db.recordFeedback(row.messageId ?? row.dedupKey, action, '', row.dedupKey, who.votes !== false);
  }
  // A message mailsift never stored, moved by the owner: where it lands it is not new mail to judge. Nor is a
  // stored one without a Message-ID, which the poller would know there by another made-up id (its new UID's).
  if (result.destinationFolder && result.destinationId && (!target.row || result.destinationId !== target.row.messageId)) {
    db.fileByOwner(`${target.account.username}|${result.destinationId}`, target.account.username);
  }
  const after = row ? db.getMail(row.dedupKey) ?? row : undefined;
  return { ...(after ? { after } : {}), ...(result.destinationFolder ? { moved: movedTo(target, result) } : {}) };
}

/** Senders whose mail a vote just made low priority: those in the second rule list and not in the first. */
export function newlyMuted(before: { neverImportant: string[] }, after: { neverImportant: string[] }): string[] {
  return after.neverImportant.filter((sender) => !before.neverImportant.includes(sender));
}

/** Where a message is after a move: its folder, and its new handle when the server said where it landed. */
function movedTo(target: MailTarget, result: WebMailActionResult): { folder: string; handle?: string } {
  const folder = result.destinationFolder!;
  if (!result.destinationUid || !result.destinationUidValidity) return { folder };
  return {
    folder,
    handle: liveHandle({
      account: target.account.username, folder, uidValidity: result.destinationUidValidity, uid: result.destinationUid,
      messageId: target.handle ? target.handle.messageId : target.messageId,
      ...(target.handle?.idDigest ? { idDigest: target.handle.idDigest } : {}),
    }),
  };
}

const FEEDBACK_LABELS = new Set(['false_positive', 'missed', 'correct']);

async function handleFeedback(req: IncomingMessage, store: StateStore, ctx: ActionContext): Promise<WebResponse> {
  if (ctx.session !== 'write') return readOnly();
  const body = await readJson(req);
  const ref = text(body?.['key'], 5000);
  const label = text(body?.['label'], 40);
  if (!ref || !FEEDBACK_LABELS.has(label)) return badRequest('key and a known label are required');
  const stored = storedKey(store, ref);
  if ('refused' in stored) return stored.refused;
  const row = store.getMail(stored.key);
  if (!row) return json(404, { ok: false, error: { code: 'notFound', message: 'not found' } });
  // Against this record, by its key: its Message-ID alone could name another one.
  store.recordFeedback(row.messageId ?? row.dedupKey, label as 'false_positive' | 'missed' | 'correct', '', row.dedupKey);
  store.recordMcpAudit('web:feedback', ctx.client, true, row.dedupKey);
  // Two messages from one sender marked the same way become a rule. Say so
  // when this vote was the one that made it, since that changes future mail.
  const hints = store.feedbackRuleHints(2);
  const sender = (row.sender ?? '').toLowerCase();
  const rule = !sender ? null
    : hints.neverImportant.includes(sender) ? 'never'
      : hints.alwaysImportant.includes(sender) ? 'always' : null;
  return json(200, { recorded: true, label, rule, sender: row.sender });
}

// ---- Signatures ----

/** A signature is a few lines under a letter, not a second letter. */
export const SIGNATURE_MAX_CHARS = 2000;

/** Each mailbox's own, since each signs as someone slightly different. */
const signatureKey = (address: string): string => `signature:${address}`;

/** The signature of a mailbox, '' when it has none. */
export function signatureOf(store: StateStore, address: string): string {
  return store.getMeta(signatureKey(address)) ?? '';
}

/**
 * The text of a letter as it leaves: what was written, then the signature
 * under the standard delimiter (two dashes and a space on a line of their
 * own, which mail clients know to set apart), then what the letter carries
 * along: the original quoted, for an answer, or the forwarded message. The
 * page puts its letters together the same way in the browser, to the
 * character. A forward may say nothing of its own, and then starts with the
 * signature, or with the forwarded message, rather than with blank lines.
 */
export function letterText(body: string, signature: string, carried = ''): string {
  let out = body.replace(/\s+$/, '');
  if (signature.trim()) out += `${out ? '\n\n' : ''}-- \n${signature}`;
  if (carried) out += `${out ? '\n\n' : ''}${carried}`;
  return out;
}

/**
 * A signature as it is kept: plain lines, nothing invisible, no blank lines
 * around it, and without a delimiter of its own, which is added when the
 * letter is put together and would otherwise be there twice.
 */
function cleanSignature(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .replace(/^(?:[ \t]*\n)+/, '')
    .replace(/^--[ \t]*(?:\n|$)/, '')
    .replace(/^(?:[ \t]*\n)+/, '')
    .replace(/\s+$/, '');
}

async function handleSignature(req: IncomingMessage, store: StateStore, ctx: ActionContext): Promise<WebResponse> {
  if (ctx.session !== 'write') return readOnly();
  // Two thousand characters, each of which JSON may spell in twelve bytes.
  return saveSignature(await readJson(req, 32 * 1024), store, ctx);
}

/**
 * Set the signature of one mailbox, or with empty text remove it. `body`:
 * account (the mailbox's address) and text. Only a session that may send
 * may change what is sent under the owner's name.
 */
export function saveSignature(
  body: Record<string, unknown> | undefined, store: StateStore, ctx: ActionContext,
): WebResponse {
  if (ctx.session !== 'write') return readOnly();
  const address = text(body?.['account'], 320).trim();
  if (!address) return badRequest('account is required');
  const given = body?.['text'];
  if (given !== undefined && given !== null && typeof given !== 'string') return badRequest('text must be text');
  const account = configuredAccounts().find((candidate) => candidate.username === address);
  if (!account) return json(409, { ok: false, error: { code: 'unconfigured', message: 'this mailbox is not configured' } });
  const signature = cleanSignature(typeof given === 'string' ? given : '');
  // Characters as a person counts them, so a signature with an emoji is not short-changed.
  if (Array.from(signature).length > SIGNATURE_MAX_CHARS) {
    return json(400, {
        ok: false,
        error: { code: 'signature_too_long', message: `a signature may be at most ${SIGNATURE_MAX_CHARS} characters`, maxChars: SIGNATURE_MAX_CHARS },
      });
  }
  if (signature) store.setMeta(signatureKey(account.username), signature);
  else store.deleteMeta(signatureKey(account.username));
  // That it changed, and for which mailbox; never what it says.
  if (ctx.origin !== 'mcp') store.recordMcpAudit('web:signature', ctx.client, true, account.username);
  return json(200, { account: account.username, signature });
}

// ---- Writing ----

async function handleReply(params: URLSearchParams, store: StateStore, ctx: ActionContext): Promise<WebResponse> {
  return replyDraft({ key: params.get('key')?.trim() ?? '', mode: params.get('mode') ?? '' }, store, ctx);
}

/**
 * A message read live for something done with it (an answer, a forward, a
 * draft), or the answer that says why it could not be. Where a stored message
 * was found is kept, so the next reading of it is a fetch.
 */
async function readTarget(
  target: MailTarget, store: StateStore, backend: WebBackend,
): Promise<{ live: LiveMessage } | { refused: WebResponse }> {
  if (!target.messageId && !target.handle) return { refused: json(404, { ok: false, error: { code: 'actionNotFound', message: 'message not found in the mailbox' } }) };
  try {
    const found = await within(liveRead(target, backend), LIVE_TIMEOUT_MS, 'live_read');
    if (timedOut(found)) return { refused: json(504, { ok: false, error: { code: 'timeout', message: 'the mailbox did not return this message in time' } }) };
    if (!found) return { refused: json(404, { ok: false, error: { code: 'actionNotFound', message: 'message not found in the mailbox' } }) };
    // Only a stored message found its own way is remembered where it was found; a handle never moves the record.
    if (target.row && !target.handle) rememberWhereabouts(store, target.row, found);
    return { live: found };
  } catch (error) {
    return { refused: mailboxFailure(error, 'readFailed', 'mailbox read failed') };
  }
}

/** What an answer to a message starts from: who it goes to, its subject, the thread it continues, the original quoted. */
export async function replyDraft(
  asked: { key: string; mode?: string }, store: StateStore, ctx: ActionContext,
): Promise<WebResponse> {
  const resolved = resolveTarget(store, asked.key);
  if ('refused' in resolved) return resolved.refused;
  const target = resolved.target;
  const row = target.view;
  const account = target.account;
  const read = await readTarget(target, store, ctx.backend);
  if ('refused' in read) return read.refused;
  const live = read.live;
  const r = live.readable;
  const withheld = notQuoted(ctx, r.subject || row.subject || '', r);
  if (withheld) return withheld;
  const self = configuredAccounts().map((candidate) => candidate.username);
  const envelope = replyEnvelope(
    {
      from: r.from, to: r.to, cc: r.cc, replyTo: r.replyTo, subject: r.subject || row.subject || '',
      date: r.date ?? row.mailDate, messageId: r.messageId ?? row.messageId, references: r.references, text: r.text,
    },
    self,
    asked.mode === 'replyAll' ? 'replyAll' : 'reply',
    ctx.lang,
  );
  const sending = ctx.backend.sending(account);
  // An answer that would go to another domain than the message came from: what
  // the reader's safety clues warn about, said here where the answer is addressed.
  const domain = (address: string): string => address.slice(address.lastIndexOf('@') + 1).trim().toLowerCase();
  const sender = r.from?.address ?? '';
  // A sender with no address to compare is no reassurance: answers are still asked for somewhere of the message's choosing.
  const replyToElsewhere = envelope.addressedTo === 'replyTo'
    && envelope.to.some((address) => !sender || domain(address) !== domain(sender));
  return json(200, {
    key: target.ref, account: account.username, accountName: account.name,
    ...envelope,
    sender, replyToElsewhere,
    canSend: sending.available, ...(sending.reason ? { reason: sending.reason } : {}),
    // What goes under the answer, from the mailbox it leaves from, for the session that may send it.
    ...(ctx.session === 'write' ? { signature: signatureOf(store, account.username) } : {}),
  });
}

async function handleForward(params: URLSearchParams, store: StateStore, ctx: ActionContext): Promise<WebResponse> {
  if (ctx.session !== 'write') return readOnly();
  return forwardDraft({ key: params.get('key')?.trim() ?? '', language: params.get('language') ?? '' }, store, ctx);
}

/**
 * The size a mailbox gives for a part is its encoded size; what it decodes
 * to is about three quarters of that in base64. Said a little over rather
 * than under, so a limit checked against it is not passed by surprise.
 */
function decodedSize(item: { sizeBytes?: number; transferEncoding?: string }): number | null {
  if (item.sizeBytes === undefined) return null;
  return item.transferEncoding === 'base64' ? Math.ceil(item.sizeBytes * 3 / 4) : item.sizeBytes;
}

/**
 * A part that is itself a container of parts: a Mac file sent as
 * multipart/appledouble, or any multipart named as if it were a file. It has
 * no bytes of its own to send on. Asked for it, the mailbox gives its
 * children run together between boundary lines whose header is not part of
 * what it gives, and that would arrive under the file's name as something
 * that is not the file. A forward does not offer it, and refuses it if asked.
 */
const isContainer = (contentType: string): boolean => contentType.trim().toLowerCase().startsWith('multipart/');

/**
 * Whether a part is a picture of the original's own body: an image, sent
 * inline, whose Content-ID the markup shows (logos, icons, a portrait in a
 * signature). A plain-text forward would carry each of those as a file
 * nobody attached, so they go only when asked for. Anything else sent inline
 * is a file like the rest: Apple Mail sends a PDF or a photo that way, with
 * no Content-ID and no markup that shows it.
 */
function bodyPicture(
  item: { contentType: string; inline: boolean; contentId?: string }, shown: Set<string> | undefined,
): boolean {
  const id = item.contentId?.trim().toLowerCase();
  if (!item.inline || !item.contentType.trim().toLowerCase().startsWith('image/') || !id) return false;
  // Unknown only for a message too large to have its markup read for the
  // pictures it shows: an inline image with a Content-ID is then taken to be one.
  return shown ? shown.has(id) : true;
}

/**
 * What a forward of a message starts from: its subject, the forwarded block
 * (who it was from, when, to whom, then its text), and the original's
 * attachments, which a forward sends on by reference without the browser
 * ever holding them. `language` words the block; the page's own by default.
 */
export async function forwardDraft(
  asked: { key: string; language?: string }, store: StateStore, ctx: ActionContext,
): Promise<WebResponse> {
  const resolved = resolveTarget(store, asked.key);
  if ('refused' in resolved) return resolved.refused;
  const target = resolved.target;
  const row = target.view;
  const account = target.account;
  const read = await readTarget(target, store, ctx.backend);
  if ('refused' in read) return read.refused;
  const live = read.live;
  const r = live.readable;
  const withheld = notQuoted(ctx, r.subject || row.subject || '', r);
  if (withheld) return withheld;
  const lang: Language = asked.language === 'en' || asked.language === 'zh-CN' ? asked.language : ctx.lang;
  const envelope = forwardEnvelope({
    from: r.from, to: r.to, cc: r.cc, subject: r.subject || row.subject || '', date: r.date ?? row.mailDate,
    text: r.text, quoted: r.quoted,
    ...(r.toTruncated ? { toCut: true } : {}), ...(r.ccTruncated ? { ccCut: true } : {}),
  }, lang);

  // The files go with the forward unless they are taken off. A list that
  // cannot be read now does not stop the forward from being written: the
  // page says so, and asks before the letter goes without them.
  const attachments: Array<{ partId: string; filename: string; contentType: string; size: number | null; inline: boolean }> = [];
  const notForwardable: Array<{ partId: string; filename: string; contentType: string }> = [];
  let unavailable = false;
  try {
    // Asked where the read just found it, which is now on record (or exactly where a handle says).
    const found = target.messageId || target.handle
      ? await within(ctx.backend.attachments(
        account, target.messageId, target.row && !target.handle ? whereabouts(store, target.row) : target.hint,
      ), LIVE_TIMEOUT_MS, 'attachments')
      : undefined;
    if (timedOut(found) || !found) unavailable = true;
    else {
      const shown = r.bodyCids ? new Set(r.bodyCids) : r.html === null && r.htmlOmitted ? undefined : new Set<string>();
      for (const item of found.manifest.items) {
        const filename = attachmentFilename(item.filename);
        if (isContainer(item.contentType)) {
          notForwardable.push({ partId: item.partId, filename, contentType: item.contentType });
          continue;
        }
        attachments.push({
          partId: item.partId, filename, contentType: attachmentContentType(item.contentType), size: decodedSize(item),
          inline: bodyPicture(item, shown),
        });
      }
    }
  } catch (error) {
    // A handle that no longer fits is said as that: the forward could not carry what it would.
    if (error instanceof LiveMailError) return staleHandle(error);
    log.warn(`The attachments of a message being forwarded could not be listed: ${String(error).slice(0, 160)}`);
    unavailable = true;
  }
  const sending = ctx.backend.sending(account);
  return json(200, {
    key: target.ref, account: account.username, accountName: account.name,
    subject: envelope.subject, forwarded: envelope.forwarded,
    attachments, ...(notForwardable.length ? { notForwardable } : {}), ...(unavailable ? { attachmentsUnavailable: true } : {}),
    canSend: sending.available, ...(sending.reason ? { reason: sending.reason } : {}),
    ...(ctx.session === 'write' ? { signature: signatureOf(store, account.username) } : {}),
  });
}

function sendFailure(error: unknown): WebResponse {
  if (error instanceof SendError) {
    // The connection ended after the message was handed over: it may have left.
    if (error.code === 'unknown') return SEND_UNCERTAIN();
    const status = { invalid: 400, not_configured: 409, rejected: 422, auth: 502, connection: 502 }[error.code];
    return json(status, { ok: false, error: { code: `send_${error.code}`, message: error.message, ...(error.detail ? { detail: error.detail } : {}) } });
  }
  log.warn(`Sending failed: ${String(error).slice(0, 160)}`);
  return json(502, { ok: false, error: { code: 'send_connection', message: 'sending failed' } });
}

/**
 * Sends in progress or done, by the id the page gave them.
 *
 * A send that outlasts its request leaves the page not knowing whether the
 * mail left. Trying again must not send it twice, so the page names each
 * letter, and a second request with the same name is given the first one's
 * outcome instead of a second send. Kept in memory for a while, for a send
 * that is still running or that went through. One that ended in an error is
 * forgotten at once, so that it can be tried again.
 */
const SEND_MEMORY_MS = 15 * 60_000;
const SEND_MEMORY_MAX = 200;
/**
 * When whoever is waiting for a letter stops, which a forward moves once it
 * knows the size of its files. Kept as a number the send updates, never as a
 * function made by the send: such a function would keep everything the send
 * holds (every file it carries, a forward's read from the mailbox included)
 * in memory for as long as the letter is remembered.
 */
interface SendPace { until: number }
const sendJobs = new Map<string, { at: number; outcome: Promise<WebResponse>; pace: SendPace }>();

/** For tests: no memory of letters sent, and nobody's count of them. */
export function forgetSends(): void {
  sendJobs.clear();
  allowSend = rateWindow(10);
}

/** What became, or is becoming, of a letter already asked for under this name; undefined when there was none. */
export function earlierSend(id: string, now = Date.now()): Promise<WebResponse> | undefined {
  const job = sendJobs.get(id);
  return job && now - job.at <= SEND_MEMORY_MS ? job.outcome : undefined;
}

/**
 * What became of a letter already asked for under this name, waited for as
 * long as the first request waits for it, and never less than any send is
 * given; undefined when there was none. A repeat from the page and one from
 * MCP both wait here, so that neither calls a letter unconfirmed while it is
 * still being put together or handed over.
 */
export function awaitEarlierSend(id: string): Promise<WebResponse | TimedOut> | undefined {
  const job = sendJobs.get(id);
  if (!job || Date.now() - job.at > SEND_MEMORY_MS) return undefined;
  const asked = Date.now() + SEND_TIMEOUT_MS;
  return withinUntil(job.outcome, () => Math.max(asked, job.pace.until));
}

function rememberSend(id: string, outcome: Promise<WebResponse>, pace: SendPace, now = Date.now()): void {
  for (const [known, job] of sendJobs) {
    if (now - job.at > SEND_MEMORY_MS || sendJobs.size >= SEND_MEMORY_MAX) sendJobs.delete(known);
    else break;
  }
  sendJobs.set(id, { at: now, outcome, pace });
}

const SEND_UNCERTAIN = (): WebResponse =>
  json(504, { ok: false, error: { code: 'send_timeout', message: 'the mail server did not confirm the message; check Sent before trying again' } });

/**
 * Wait for work until a time that may move while it runs: a send knows how
 * long it may fairly take only once it has every file in hand.
 */
async function withinUntil<T>(work: Promise<T>, until: () => number): Promise<T | TimedOut> {
  for (;;) {
    const answer = await within(work, Math.max(0, until() - Date.now()));
    if (!timedOut(answer) || until() <= Date.now()) return answer;
  }
}

/**
 * The most a letter's request may be: its files in base64, which is a third
 * larger than they are, and the letter itself, which was allowed 700 KiB
 * before it could carry anything. 28 MiB with the default limit on files.
 */
export function sendBodyLimit(): number {
  return Math.max(28 * 1024 * 1024, Math.ceil(attachmentLimitBytes() / 3) * 4 + 700 * 1024 + MAX_ATTACHMENTS * 1024);
}

/** A modest uplink: about half a megabit a second, what a weak mobile connection still manages. */
const MODEST_UPLOAD_BYTES_PER_SECOND = 64 * 1024;

/**
 * How long one request may take to arrive whole. Node gives every request
 * five minutes, in which the largest letter arrives only over a link faster
 * than about three quarters of a megabit; past that it would be cut off with
 * a 408 before mailsift saw it. This is the time the largest letter takes at
 * a modest rate, and never less than Node's own. Headers still have to
 * arrive within Node's minute, however long the body may take.
 */
export function requestTimeoutMs(): number {
  return Math.max(300_000, Math.ceil(sendBodyLimit() / MODEST_UPLOAD_BYTES_PER_SECOND) * 1000);
}

async function handleSend(req: IncomingMessage, store: StateStore, ctx: ActionContext, life: Life): Promise<WebResponse> {
  if (ctx.session !== 'write') return readOnly();
  const read = await readJsonOrSize(req, sendBodyLimit());
  if (read.tooLarge) return sendTooLarge('bytes');
  return sendMessage(read.body, store, ctx, life);
}

/**
 * A letter with more attached than one message may carry. The limit is said
 * in words, and in numbers for the page to say in its own.
 */
function sendTooLarge(why: 'files' | 'bytes', file?: string): WebResponse {
  const limit = attachmentLimitBytes();
  const most = `${describeBytes(limit)}, the most one message may carry`;
  const error = why === 'files'
    ? `a message may carry at most ${MAX_ATTACHMENTS} files`
    : file ? `with ${file} the attachments come to more than ${most}` : `the attachments come to more than ${most}`;
  return json(413, { ok: false, error: { code: 'send_too_large', message: error, maxBytes: limit, maxFiles: MAX_ATTACHMENTS, ...(file ? { file } : {}) } });
}

/** A file a forward was to carry, named, could not be had, so nothing was sent. */
function forwardUnavailable(status: number, error: string, file: string): WebResponse {
  return json(status, { ok: false, error: { code: 'forward_attachment_unavailable', message: `${error}; nothing was sent`, file } });
}

/**
 * The message a forward carries files from could not be read for them, so
 * nothing was sent. There is no one file to name, and what to do next differs:
 * a message moved or deleted in its mailbox, or that no longer has a file it
 * had (404), is found again and forwarded from there, where trying again
 * would only fail again; a mailbox that did not answer is tried again.
 */
function forwardOriginalFailed(status: 404 | 502 | 504, error: string): WebResponse {
  return json(status, {
        ok: false,
        error: { code: status === 404 ? 'forward_original_gone' : 'forward_original_unavailable', message: `${error}; nothing was sent` },
      });
}

/** Bytes from base64 that decodes cleanly, or nothing. */
function strictBase64(value: string): Buffer | undefined {
  if (value.length % 4 !== 0) return undefined;
  const bytes = Buffer.from(value, 'base64');
  // Node passes over what is not base64 instead of refusing it. Encoding the
  // bytes again gives back exactly what was sent only when nothing was skipped.
  return bytes.toString('base64') === value ? bytes : undefined;
}

/** How many bytes base64 of this length decodes to, worked out without decoding it. */
const base64Bytes = (value: string): number =>
  Math.floor(value.length / 4) * 3 - (value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0);

/**
 * The files a letter brings with it, or the answer that refuses them.
 * `value` is [{ name, type, data }], data in base64. What can be checked
 * without decoding is checked first: how many, then how large from the
 * length of the encoding. Then each file's encoding, strictly: a file that
 * would arrive with bytes missing is not sent at all.
 */
function uploadedFiles(value: unknown, forwarding: number): { files: OutgoingAttachment[] } | { refused: WebResponse } {
  const given = value ?? [];
  if (!Array.isArray(given)) return { refused: badRequest('attachments must be a list') };
  if (given.length + forwarding > MAX_ATTACHMENTS) return { refused: sendTooLarge('files') };
  const entries: Array<{ name: unknown; type: unknown; data: string }> = [];
  let total = 0;
  for (const entry of given) {
    const file = typeof entry === 'object' && entry !== null && !Array.isArray(entry) ? entry as Record<string, unknown> : {};
    const data = file['data'];
    if (typeof data !== 'string') return { refused: badRequest('each attachment needs its data, in base64') };
    total += base64Bytes(data);
    entries.push({ name: file['name'], type: file['type'], data });
  }
  if (total > attachmentLimitBytes()) return { refused: sendTooLarge('bytes') };
  const files: OutgoingAttachment[] = [];
  for (const entry of entries) {
    const filename = attachmentFilename(entry.name);
    const content = strictBase64(entry.data);
    if (!content) {
      return { refused: json(400, { ok: false, error: { code: 'send_attachment_invalid', message: `${filename} is not cleanly encoded in base64`, file: filename } }) };
    }
    files.push({ filename, content, contentType: attachmentContentType(entry.type) });
  }
  return { files };
}

const PART_ID = /^\d+(?:\.\d+)*$/;

/** The parts of the original a forward sends on, each named once; undefined when the list is not one. */
function forwardedParts(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return undefined;
  if (value.some((part) => typeof part !== 'string' || part.length > 40 || !PART_ID.test(part))) return undefined;
  return [...new Set(value as string[])];
}

/** All the reading a forward's files may take before the letter itself is handed over. */
const FORWARD_FETCH_MS = 90_000;

/**
 * Read the files a forward sends on from the original's own mailbox, within
 * what the message may still carry. All of them or none: a forward that
 * arrived without a file its writer saw in it would say something they did
 * not mean. The list is read first, so that each part asked for is known to
 * be one of the original's attachments and a file that cannot be had is
 * named. Never throws.
 */
async function forwardedFiles(
  backend: WebBackend, source: Account, messageId: string, hint: MessageHint | undefined, parts: string[], room: number,
): Promise<{ files: OutgoingAttachment[] } | { refused: WebResponse }> {
  const deadline = Date.now() + FORWARD_FETCH_MS;
  const left = (): number => Math.max(0, deadline - Date.now());
  let listed: AttachmentManifestLookup | undefined;
  try {
    const found = await within(backend.attachments(source, messageId, hint), Math.min(LIVE_TIMEOUT_MS, left()), 'attachments');
    if (timedOut(found)) {
      return { refused: forwardOriginalFailed(504, 'the mailbox did not list the attachments of the message being forwarded in time') };
    }
    listed = found;
  } catch (error) {
    if (error instanceof LiveMailError) {
      return { refused: forwardOriginalFailed(404, 'the message being forwarded is no longer where its folder listed it') };
    }
    log.warn(`The attachments of a message being forwarded could not be listed: ${String(error).slice(0, 160)}`);
    return { refused: forwardOriginalFailed(502, 'the attachments of the message being forwarded could not be read from its mailbox') };
  }
  if (!listed) return { refused: forwardOriginalFailed(404, 'the message being forwarded is no longer in its mailbox') };

  const files: OutgoingAttachment[] = [];
  let free = room;
  for (const part of parts) {
    const item = listed.manifest.items.find((candidate) => candidate.partId === part);
    if (!item) return { refused: forwardOriginalFailed(404, `the message being forwarded no longer has attachment ${part}`) };
    const filename = attachmentFilename(item.filename);
    if (isContainer(item.contentType)) {
      return {
        refused: json(422, {
        ok: false,
        error: { code: 'forward_attachment_container', message: `${filename} holds other parts rather than being one file, and cannot be forwarded; nothing was sent`, file: filename },
      }),
      };
    }
    let got: DownloadedAttachment | undefined;
    try {
      const fetched = await within(backend.attachment(source, messageId, part, hint, free), left(), 'attachment');
      if (timedOut(fetched)) return { refused: forwardUnavailable(504, `${filename} did not arrive from the mailbox in time`, filename) };
      got = fetched;
    } catch (error) {
      if (error instanceof AttachmentTooLargeError) return { refused: sendTooLarge('bytes', filename) };
      if (error instanceof LiveMailError) {
        return { refused: forwardOriginalFailed(404, 'the message being forwarded is no longer where its folder listed it') };
      }
      if (error instanceof AttachmentNotFoundError) {
        return { refused: forwardUnavailable(404, `${filename} is no longer in the message being forwarded`, filename) };
      }
      log.warn(`An attachment of a message being forwarded could not be read: ${String(error).slice(0, 160)}`);
      return { refused: forwardUnavailable(502, `${filename} could not be read from the mailbox`, filename) };
    }
    if (!got) return { refused: forwardUnavailable(404, `${filename} is no longer in the message being forwarded`, filename) };
    if (got.content.length > free) return { refused: sendTooLarge('bytes', filename) };
    free -= got.content.length;
    // The bytes as the sender attached them; a text file keeps the character set they are in.
    const contentType = attachmentContentType(item.contentType);
    const charset = contentType.startsWith('text/') ? attachmentCharset(got.charset) : undefined;
    files.push({ filename, content: got.content, contentType, ...(charset ? { charset } : {}) });
  }
  return { files };
}

/**
 * Send one message from a mailbox. `body`: to, cc, bcc, subject, text, and
 * attachments ([{ name, type, data }], data in base64); for an answer replyTo
 * (the stored message's key or Message-ID) and references; for a forward
 * forwardOf (the same) and forwardAttachments (part ids of the original's
 * attachments, which are read from its mailbox here and never pass through
 * the browser); for a new message, or a forward from another mailbox than
 * the one it arrived in, account; and id, a name for this letter, under
 * which asking again does not send it twice.
 */
export async function sendMessage(
  body: Record<string, unknown> | undefined, store: StateStore, ctx: ActionContext, life: Life,
): Promise<WebResponse> {
  if (ctx.session !== 'write') return readOnly();
  if (!body) return badRequest('a JSON body is required');

  // The same letter again: answer with what became of it the first time.
  const named = text(body['id'], 80);
  const sendId = /^[A-Za-z0-9_-]{8,64}$/.test(named) ? named : '';
  const earlier = sendId ? awaitEarlierSend(sendId) : undefined;
  if (earlier) {
    const answer = await earlier;
    return timedOut(answer) ? SEND_UNCERTAIN() : { ...answer };
  }

  // Whom it is for is checked before anything else is done for the letter: a
  // forward would otherwise read every file it carries from the mailbox, and
  // spend a send, only to be refused for an address with no dot in it.
  const recipients = { to: textList(body['to']), cc: textList(body['cc']), bcc: textList(body['bcc']) };
  try {
    addressed(recipients);
  } catch (error) {
    return sendFailure(error);
  }

  if (!allowSend(ctx.client)) {
    return { ...json(429, { ok: false, error: { code: 'send_rate', message: 'too many messages; wait a minute' } }), headers: { 'retry-after': '60' } };
  }

  // A reply leaves from the mailbox that received the original: answering
  // from another address is how a thread loses its other half.
  const replyKey = text(body['replyTo'], 5000);
  const forwardKey = text(body['forwardOf'], 5000);
  if (replyKey && forwardKey) return badRequest('a letter answers a message or forwards one, not both');
  // A stored record's key, or a live handle. Read now: by the time the message has left, this handle may be closed.
  const answering = replyKey ? resolveTarget(store, replyKey) : undefined;
  if (answering && 'refused' in answering) {
    return answering.refused.status === 404
      ? json(404, { ok: false, error: { code: 'notFound', message: 'the message being answered was not found' } }) : answering.refused;
  }
  const original = answering?.target;
  const originalPlace: ActHint = original ? original.place : {};
  const passing = forwardKey ? resolveTarget(store, forwardKey) : undefined;
  if (passing && 'refused' in passing) {
    return passing.refused.status === 404
      ? json(404, { ok: false, error: { code: 'notFound', message: 'the message being forwarded was not found' } }) : passing.refused;
  }
  const forwarded = passing?.target;
  const parts = forwardedParts(body['forwardAttachments']);
  if (!parts) return badRequest('forwardAttachments must be a list of attachment part ids');
  if (parts.length && !forwarded) return badRequest('forwardAttachments needs forwardOf, the message they belong to');
  // A forward is a new letter about an old one, so it may leave from any of
  // the owner's mailboxes; by default, the one the original arrived in.
  const address = original ? original.account.username : text(body['account'], 320) || (forwarded?.account.username ?? '');
  const account = configuredAccounts().find((candidate) => candidate.username === address);
  if (!account) return json(409, { ok: false, error: { code: 'unconfigured', message: 'this mailbox is not configured' } });
  const sending = ctx.backend.sending(account);
  if (!sending.available) {
    return json(409, { ok: false, error: { code: 'send_not_configured', message: 'this mailbox cannot send', reason: sending.reason ?? 'no_smtp' } });
  }

  const uploads = uploadedFiles(body['attachments'], parts.length);
  if ('refused' in uploads) return uploads.refused;
  // The forwarded files are read from the mailbox the original is in, which
  // need not be the one the forward leaves from.
  const source = forwarded && parts.length ? forwarded.account : undefined;
  if (forwarded && parts.length && !forwarded.messageId && !forwarded.handle) {
    return forwardOriginalFailed(404, 'the message being forwarded cannot be found in its mailbox');
  }
  const forwardPlace = forwarded?.hint;
  const forwardMessageId = forwarded?.messageId ?? '';

  const mail: OutgoingMail = {
    ...recipients,
    subject: text(body['subject'], 2000),
    text: text(body['text'], 500_000),
    ...(uploads.files.length ? { attachments: uploads.files } : {}),
  };
  // Only an answer continues a thread. A forward starts a conversation of its own.
  if (original?.messageId && !original.messageId.startsWith('<generated-')) {
    mail.inReplyTo = original.messageId;
    mail.references = [...textList(body['references'], 30, 998), original.messageId];
  }

  const audit = { account: account.username, action: 'send', client: ctx.client };
  const about = original ? auditId(original) : forwarded ? auditId(forwarded) : '(new message)';
  // Answering a message deals with it, and so does passing it on to whoever
  // it is for. A forward to nobody but the owner's own mailboxes (to deal with
  // it at work rather than at home) has dealt with nothing: the copy that
  // arrives there is ruled a forwarded copy of a message already judged and
  // is not put before the owner again, so the original has to stay where it is.
  // That holds only where the copy is in fact ruled one: with SUPPRESS_SELF_FORWARDS
  // on, and when it arrives in another of the owner's mailboxes than the one it left.
  const own = new Set(configuredAccounts().map((candidate) => candidate.username.toLowerCase()));
  const leftFrom = account.username.toLowerCase();
  const toSelfOnly = suppressSelfForwards() && [...recipients.to, ...recipients.cc, ...recipients.bcc]
    .every((address) => { const a = address.trim().toLowerCase(); return own.has(a) && a !== leftFrom; });
  const dealtWith = Boolean(original) || (Boolean(forwarded) && !toSelfOnly);
  // Only a stored message is in the queue to be dealt with; one listed live has no place in it.
  const settles = original ? original.row : forwarded?.row;
  // How long the request waits for the letter: the time any letter is given,
  // and on top of it the time its files take to travel, base64 and all: to
  // the mail server, as long again for the server to answer once it has them
  // (see smtpTransportOptions), and once more to Sent for a provider whose
  // copy is filed from here (allowed for every letter: waiting longer than
  // needed costs nothing when the answer comes sooner). A forward's files are
  // known only once they are read, so it is first given the time reading them
  // may take, and then the time for what was read.
  const travel = (files: OutgoingAttachment[]): number =>
    3 * transferAllowanceMs(Math.ceil(files.reduce((sum, file) => sum + file.content.length, 0) / 3) * 4);
  const pace: SendPace = { until: Date.now() + SEND_TIMEOUT_MS + travel(uploads.files) + (parts.length ? FORWARD_FETCH_MS : 0) };
  // The whole of a send, from reading what a forward carries to the server
  // taking the message to the last note about it. It never rejects, and it
  // runs to its end whether or not the request that started it is still waiting.
  const outcome = (async (): Promise<WebResponse> => {
    // Every file a forward carries is in hand before anything is handed over.
    if (source && parts.length) {
      const room = attachmentLimitBytes() - uploads.files.reduce((sum, file) => sum + file.content.length, 0);
      const gathered = await forwardedFiles(ctx.backend, source, forwardMessageId, forwardPlace, parts, room);
      if ('refused' in gathered) {
        quietly('A forward that could not carry its files', () => record(ctx, store, life, (db) => db.recordMailAction({
          ...audit, messageId: about, success: false, error: 'forward_attachment',
        })));
        // Nothing was sent: asking again is a new attempt.
        if (sendId) sendJobs.delete(sendId);
        return gathered.refused;
      }
      // A file that is a key, or carries a code, goes on only from a caller who may see such things.
      if (ctx.codes === false) {
        for (const file of gathered.files) {
          if (await fileCarriesSecret(file.filename, file.contentType, file.content)) {
            if (sendId) sendJobs.delete(sendId);
            return json(403, {
        ok: false,
        error: { code: 'sensitive', message: `the file ${file.filename} is a key, or carries a verification code, a sign-in link or a credential, which this caller is not shown, so it is not forwarded` },
      });
          }
        }
      }
      mail.attachments = [...(mail.attachments ?? []), ...gathered.files];
      pace.until = Date.now() + SEND_TIMEOUT_MS + travel(mail.attachments);
    }

    let sent: SentMail;
    try {
      sent = await ctx.backend.send(account, mail);
    } catch (error) {
      quietly('A failed send', () => record(ctx, store, life, (db) => db.recordMailAction({
        ...audit, messageId: about, success: false,
        error: error instanceof SendError ? error.code : 'failed',
      })));
      // Nothing more will be learned about this attempt, so the name is
      // released: pressing send again is a new send. Where the line dropped
      // after the message was handed over, the page has told the reader to
      // look in Sent first, and whether to send again is theirs to decide.
      if (sendId) sendJobs.delete(sendId);
      return sendFailure(error);
    }

    // From here the message has left. Nothing below can turn that into a failure.
    // Recorded without recipients, text or file names: that a message left, from where, and when.
    quietly('A sent message', () => record(ctx, store, life, (db) => db.recordMailAction(
      { ...audit, messageId: sent.messageId, success: true },
    )));
    // The letter itself joins its conversation at once, with its exact
    // recipients and text, rather than when a poll next reads Sent. Stored
    // like the mail that arrives, and for the conversation only.
    if (sentMailEnabled()) {
      quietly('A sent message for its conversation', () => record(ctx, store, life, (db) => {
        db.recordSent(outgoingRecord(account, mail, sent, ctx.origin === 'mcp' ? 'mcp' : 'page'));
      }));
    }

    // Where the provider does not file its own copy, put one in Sent, or the
    // reply exists only in the other person's mailbox.
    let savedCopy = true;
    if (!ctx.backend.savesSentCopy(account)) {
      try {
        const folder = await within(ctx.backend.appendSent(account, sent.copy), ACTION_TIMEOUT_MS + transferAllowanceMs(sent.copy.length), 'append_sent');
        savedCopy = !timedOut(folder) && Boolean(folder);
      } catch (error) {
        savedCopy = false;
        log.warn(`Filing the sent copy failed: ${String(error).slice(0, 160)}`);
      }
    }

    // The message answered, or passed on to someone else, is dealt with (see
    // dealtWith). Only an answer is flagged answered in the mailbox: a forward is not one.
    let attention: number | undefined;
    quietly('An answered or forwarded message', () => record(ctx, store, life, (db) => {
      if (original?.row) db.setHandled(original.row.dedupKey, true, false, whoOf(ctx));
      if (forwarded?.row && dealtWith) db.setHandled(forwarded.row.dedupKey, true, false, whoOf(ctx));
      attention = db.attentionCount();
    }));
    if (original) {
      forgetLive(original.cacheKey);
      if (original.row) forgetLive(original.row.dedupKey);
      if (original.messageId || original.handle) {
        const messageId = original.messageId;
        const flagged = {
          account: account.username, messageId: auditId(original), action: 'answered', client: ctx.client,
          ...(original.view.folder ? { sourceFolder: original.view.folder } : {}),
        };
        void ctx.backend.act(account, messageId, 'answered', originalPlace).then(
          (result) => quietly('Marking a message answered', () => record(ctx, store, life, (db) => db.recordMailAction(
            result ? { ...flagged, success: true, sourceFolder: result.sourceFolder } : { ...flagged, success: false, error: 'not found' },
          ))),
          (error: unknown) => {
            log.warn(`Marking a message answered failed: ${String(error).slice(0, 160)}`);
            quietly('Marking a message answered', () => record(ctx, store, life, (db) => db.recordMailAction(
              { ...flagged, success: false, error: String(error).slice(0, 300) },
            )));
          },
        );
      }
    }
    return json(200, {
      sent: true, messageId: sent.messageId, accepted: sent.accepted.length, rejected: sent.rejected,
      savedCopy, ...(attention !== undefined ? { attention } : {}),
      // Whether the message answered or forwarded now counts as dealt with,
      // for the page to follow rather than decide for itself.
      ...(settles ? { handled: dealtWith } : {}),
    });
  })();
  if (sendId) rememberSend(sendId, outcome, pace);

  const answer = await withinUntil(outcome, () => pace.until);
  if (!timedOut(answer)) return answer;
  // Not known to have failed: the server may still take it, and that is recorded when it does.
  store.recordMailAction({ ...audit, messageId: about, success: false, error: 'timeout' });
  return SEND_UNCERTAIN();
}

async function handleDraft(req: IncomingMessage, store: StateStore, ctx: ActionContext): Promise<WebResponse> {
  if (ctx.session !== 'write') return readOnly();
  const body = await readJson(req, 32 * 1024);
  if (!body) return badRequest('a JSON body is required');
  if (!ctx.backend.assistant()) return json(503, { ok: false, error: { code: 'assistant_unavailable', message: 'no model is configured' } });
  const instruction = text(body['instruction'], 1000);
  const key = text(body['key'], 5000);
  // A new letter, or a forward's note, is written from a line of the owner's: without one there is nothing to ask.
  if (!key && !instruction.trim()) return json(400, { ok: false, error: { code: 'draftNeedsLine', message: 'say what the message should say' } });
  const spent = assistantBudget(ctx.client);
  if (spent) return spent;
  // What is refused before the model is asked costs nothing of the budget.
  const free = (answer: WebResponse): WebResponse => { refundAssistant(ctx.client); return answer; };
  let input: DraftInput = { subject: text(body['subject'], 300), from: '', text: '', instruction, lang: ctx.lang };
  if (key) {
    const resolved = resolveTarget(store, key);
    if ('refused' in resolved) return free(resolved.refused);
    const row = resolved.target.view;
    const account = resolved.target.account;
    const read = await readTarget(resolved.target, store, ctx.backend);
    if ('refused' in read) return free(read.refused);
    const live = read.live;
    const from = live.readable.from;
    input = {
      subject: live.readable.subject || row.subject || '',
      from: from ? (from.name ? `${from.name} <${from.address}>` : from.address) : row.sender ?? '',
      text: live.readable.text,
      instruction,
      lang: ctx.lang,
      ...(account.fromName ? { selfName: account.fromName } : {}),
    };
  }
  try {
    const result = await within(ctx.backend.draft(input), AI_TIMEOUT_MS, 'ai_draft');
    if (timedOut(result)) return json(504, { ok: false, error: { code: 'assistant_timeout', message: 'the model did not answer in time' } });
    store.recordMcpAudit('web:draft', ctx.client, true, key || undefined);
    return json(200, { draft: result.draft });
  } catch (error) {
    store.recordMcpAudit('web:draft', ctx.client, false, key || undefined);
    return neverAsked(error) ? free(assistantFailure(error)) : assistantFailure(error);
  }
}

async function handleAsk(req: IncomingMessage, store: StateStore, ctx: ActionContext): Promise<WebResponse> {
  const body = await readJson(req, 8 * 1024);
  const question = text(body?.['question'], 600).trim();
  if (!question) return badRequest('a question is required');
  if (!ctx.backend.assistant()) return json(503, { ok: false, error: { code: 'assistant_unavailable', message: 'no model is configured' } });
  const spent = assistantBudget(ctx.client);
  if (spent) return spent;
  try {
    const result = await within(ctx.backend.ask(store, question, { lang: ctx.lang }), AI_TIMEOUT_MS, 'ai_ask');
    if (timedOut(result)) return json(504, { ok: false, error: { code: 'assistant_timeout', message: 'the model did not answer in time' } });
    store.recordMcpAudit('web:ask', ctx.client, true);
    // Each citation travels with its row, so the page can show and open it
    // without a request per source.
    const citations = result.citations.flatMap((citation) => {
      const row = store.getMail(citation.key);
      return row ? [{ n: citation.n, key: row.dedupKey, row: ctx.decorate(row) }] : [];
    });
    return json(200, { answer: result.answer, citations, considered: result.considered });
  } catch (error) {
    store.recordMcpAudit('web:ask', ctx.client, false);
    if (neverAsked(error)) refundAssistant(ctx.client);
    return assistantFailure(error);
  }
}

// ---- Notifications to this device ----

function validPushKeys(p256dh: string, auth: string): boolean {
  try {
    const point = Buffer.from(p256dh, 'base64url');
    return point.length === 65 && point[0] === 4 && Buffer.from(auth, 'base64url').length === 16;
  } catch {
    return false;
  }
}

/** The https origin a subscription was made from, for the contact a push service is given. */
function requestOrigin(req: IncomingMessage): string | undefined {
  const origin = String(req.headers.origin ?? '');
  return /^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(origin) ? origin : undefined;
}

/** A name for a device that is safe to hand to the page: not the endpoint, which is where pushes go. */
export const deviceId = (endpoint: string): string => createHash('sha256').update(endpoint, 'utf8').digest('hex').slice(0, 16);

/**
 * The page's notification routes: which devices are told about mail by push,
 * and subscribing one, unsubscribing it and testing it. The MCP server runs
 * the listing and the removal for a caller that is not a browser, with a
 * request of its own making.
 */
export async function handlePush(path: string, req: IncomingMessage, store: StateStore, ctx: ActionContext): Promise<WebResponse> {
  if (!webPushEnabled()) return json(404, { ok: false, error: { code: 'pushDisabled', message: 'notifications are switched off on this server' } });
  if (path === '/api/push/key' && req.method === 'GET') {
    return json(200, { publicKey: vapidKeys(store).publicKey });
  }
  if (req.method !== 'POST') return json(404, { ok: false, error: { code: 'notFound', message: 'not found' } });
  const body = await readJson(req);
  const endpoint = text(body?.['endpoint'], 2100);

  // Which devices are told about mail. Anyone who can read the mail may see
  // the list; it holds a label and two dates, never an address to push to.
  if (path === '/api/push/devices') {
    const devices = store.listPushSubscriptions().map((sub) => ({
      id: deviceId(sub.endpoint), label: sub.label, since: sub.createdAt, lastOkAt: sub.lastOkAt,
      level: sub.level, codes: sub.codes, current: endpoint !== '' && sub.endpoint === endpoint,
    }));
    return json(200, { devices, canRemove: ctx.mayMark });
  }
  // Ending another device's notifications is the owner's call.
  if (path === '/api/push/remove') {
    if (!ctx.mayMark) return readOnly();
    const id = text(body?.['id'], 40);
    const target = store.listPushSubscriptions().find((sub) => deviceId(sub.endpoint) === id);
    if (!target) return json(404, { ok: false, error: { code: 'notFound', message: 'not found' } });
    store.deletePushSubscription(target.endpoint);
    store.recordMcpAudit('web:push-remove', ctx.client, true);
    return json(200, { removed: true });
  }
  // A name the owner will know a device by. Two phones may both come as "iPhone · Safari";
  // the owner is the one who knows which is which.
  if (path === '/api/push/rename') {
    if (!ctx.mayMark) return readOnly();
    const id = text(body?.['id'], 40);
    const target = store.listPushSubscriptions().find((sub) => deviceId(sub.endpoint) === id);
    if (!target) return json(404, { ok: false, error: { code: 'notFound', message: 'not found' } });
    const label = text(body?.['label'], 60).trim() || null;
    store.renamePushSubscription(target.endpoint, label);
    store.recordMcpAudit('web:push-rename', ctx.client, true);
    return json(200, { renamed: true, label });
  }

  if (!endpoint) return badRequest('endpoint is required');
  if (path === '/api/push/state') {
    const sub = store.getPushSubscription(endpoint);
    return json(200, sub ? { subscribed: true, level: sub.level, codes: sub.codes } : { subscribed: false });
  }
  if (path === '/api/push/subscribe') {
    const keys = (body?.['keys'] ?? {}) as Record<string, unknown>;
    const p256dh = text(keys['p256dh'], 200);
    const auth = text(keys['auth'], 100);
    // The endpoint is where this server will POST, so it is checked against
    // the push services browsers actually use before it is ever stored.
    if (!isPushEndpoint(endpoint)) return json(400, { ok: false, error: { code: 'pushEndpoint', message: 'not a known push service' } });
    if (!validPushKeys(p256dh, auth)) return badRequest('subscription keys are malformed');
    const origin = requestOrigin(req);
    const saved = store.savePushSubscription({
      endpoint, p256dh, auth,
      level: body?.['level'] === 'critical' ? 'critical' : 'warning',
      codes: body?.['codes'] !== false,
      lang: ctx.lang,
      // Tied to the token this session holds: when that token is replaced,
      // the subscription ends with it.
      credential: ctx.credential,
      ...(text(body?.['label'], 80) ? { label: text(body?.['label'], 80) } : {}),
      ...(origin ? { origin } : {}),
    });
    store.recordMcpAudit('web:push-subscribe', ctx.client, saved);
    if (!saved) return json(409, { ok: false, error: { code: 'pushFull', message: 'too many devices are subscribed; remove one first' } });
    return json(200, { subscribed: true });
  }
  if (path === '/api/push/unsubscribe') {
    const removed = store.deletePushSubscription(endpoint);
    store.recordMcpAudit('web:push-unsubscribe', ctx.client, removed);
    return json(200, { subscribed: false });
  }
  if (path === '/api/push/test') {
    const result = await within(ctx.backend.testPush(store, endpoint), 20_000, 'test_push');
    return json(200, { result: timedOut(result) ? 'failed' : result });
  }
  return json(404, { ok: false, error: { code: 'notFound', message: 'not found' } });
}

/**
 * Answer one of this file's routes, or undefined when the path is not one.
 *
 * The caller has already established the session and refused cross-site POSTs.
 */
export async function routeActions(
  req: IncomingMessage,
  url: URL,
  store: StateStore,
  ctx: ActionContext,
): Promise<WebResponse | undefined> {
  const path = url.pathname;
  // Work a handler starts may outlast its answer; from the moment this
  // returns, such work must use a database handle of its own (see `record`).
  const life: Life = { over: false };
  try {
    const answer = await (async (): Promise<WebResponse | undefined> => {
      if (path.startsWith('/api/push/')) return handlePush(path, req, store, ctx);
      if (path === '/api/reply' && req.method === 'GET') return handleReply(url.searchParams, store, ctx);
      if (path === '/api/forward' && req.method === 'GET') return handleForward(url.searchParams, store, ctx);
      if (req.method !== 'POST') return undefined;
      if (path === '/api/handled') return handleHandled(req, store, ctx, life);
      if (path === '/api/snooze') return handleSnooze(req, store, ctx, life);
      if (path === '/api/action') return handleAction(req, store, ctx, life);
      if (path === '/api/feedback') return handleFeedback(req, store, ctx);
      if (path === '/api/send') return handleSend(req, store, ctx, life);
      if (path === '/api/signature') return handleSignature(req, store, ctx);
      if (path === '/api/draft') return handleDraft(req, store, ctx);
      if (path === '/api/ask') return handleAsk(req, store, ctx);
      return undefined;
    })();
    if (answer) answer.cacheControl = 'no-store';
    return answer;
  } finally {
    life.over = true;
  }
}
