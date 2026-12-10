/**
 * Which grant each operation needs: the one table that says who may do what.
 *
 * An operation is defined in the catalogue; what it takes to run it is said
 * here, in one place, so that the whole of what an agent can reach is read in
 * a screenful. A test holds the two together: an operation that is not listed
 * here does not ship.
 *
 * - `grant`: what the caller must be granted. `null` is reading, which any
 *   token that is still good may do. Where it depends on what is asked
 *   (`manage_mail` bins or merely files) it is worked out from the arguments.
 * - `effect`: `read` changes nothing. `write` is what the ledger records, and
 *   what becomes a proposal when the caller's grant stands on `ask`.
 * - `audience`: `owner` is the leash and what belongs to a browser. An agent
 *   is refused these whatever it is granted, and they are not MCP tools: the
 *   owner is a person at the page.
 */
import type {  Grant  } from '../agents/grants.js';

export interface Standing {
  grant: Grant | null | ((args: Record<string, unknown>) => Grant | null);
  effect: 'read' | 'write';
  audience: 'all' | 'owner';
  /**
   * The stored message a call is about, when it is about one: what a proposal
   * is filed under, so that it is shown with that message.
   */
  about?: (args: Record<string, unknown>) => { messageId?: string | undefined; account?: string | undefined };
  /** What a proposal of it would do, in a phrase. The page words its own; this is for a caller that only reads. */
  title?: (args: Record<string, unknown>) => string;
}

const read: Standing = { grant: null, effect: 'read', audience: 'all' };
const ownerRead: Standing = { grant: null, effect: 'read', audience: 'owner' };
const ownerWrite: Standing = { grant: null, effect: 'write', audience: 'owner' };

const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);
const oneMessage = (args: Record<string, unknown>): { messageId?: string | undefined; account?: string | undefined } => ({
  messageId: text(args['messageId']), account: text(args['account']),
});
const howMany = (args: Record<string, unknown>): string => {
  const ids = args['messageIds'];
  return Array.isArray(ids) ? `${ids.length} message${ids.length === 1 ? '' : 's'}` : 'a message';
};

/** Bin and spam leave the mailbox as the owner knows it; the rest of manage_mail can be put back with one more call. */
const DELETING = new Set(['trash', 'spam', 'not_spam']);

export const STANDING: Record<string, Standing> = {
  // ---- Who you are, and what there is to do ----
  whoami: read,
  list_operations: read,
  list_work: read,
  list_activity: read,
  list_proposals: read,
  overview: read,

  // ---- Reading what mailsift judged, and the mailbox live ----
  needs_you: read,
  list_mail: read,
  list_threads: read,
  get_conversation: read,
  search_mail: read,
  get_mail: read,
  mail_summary: read,
  list_digest: read,
  list_accounts: read,
  list_push_devices: read,
  list_deliveries: read,
  list_folders: read,
  browse_folder: read,
  search_mailbox: read,
  find_contacts: read,
  read_message: read,
  prepare_reply: read,
  prepare_forward: read,
  list_attachments: read,
  scan_attachment: read,
  inspect_mail_safety: read,
  health: read,
  recovery_status: read,
  list_dead_letters: read,
  observability: read,
  list_audit: read,
  feedback_rules: read,
  get_triage_rules: read,
  refresh: read,

  // ---- The queue ----
  take_mail: { grant: 'triage', effect: 'write', audience: 'all', about: oneMessage, title: () => 'take a message' },
  release_mail: { grant: 'triage', effect: 'write', audience: 'all', about: oneMessage, title: () => 'give a message back' },
  mark_handled: {
    grant: 'triage', effect: 'write', audience: 'all', about: oneMessage,
    title: (args) => `${args['handled'] === false ? 'put back' : 'mark done'} ${howMany(args)}`,
  },
  snooze: {
    grant: 'triage', effect: 'write', audience: 'all', about: oneMessage,
    title: (args) => `put ${howMany(args)} off until ${String(args['until'] ?? 'later')}`,
  },
  record_feedback: {
    grant: 'triage', effect: 'write', audience: 'all', about: oneMessage,
    title: (args) => `record that a judgement was ${String(args['label'] ?? 'wrong')}`,
  },
  retry_dead_letter: { grant: 'triage', effect: 'write', audience: 'all', title: () => 'retry a message that could not be read' },
  hand_to_owner: { grant: 'escalate', effect: 'write', audience: 'all', about: oneMessage, title: () => 'hand a message to you' },
  // An agent's own: taking back what it asked for needs no grant, and is on the record.
  withdraw_proposal: { grant: null, effect: 'write', audience: 'all', title: () => 'withdraw a proposal' },

  // ---- The mailbox ----
  manage_mail: {
    grant: (args) => (DELETING.has(String(args['action'])) ? 'delete' : 'organize'),
    effect: 'write', audience: 'all', about: oneMessage,
    title: (args) => `${String(args['action'] ?? 'act on').replace('_', ' ')} ${howMany(args)}`
      + (args['destination'] ? ` to ${String(args['destination'])}` : ''),
  },
  send_mail: {
    grant: 'send', effect: 'write', audience: 'all',
    about: (args) => ({ messageId: text(args['replyTo']) ?? text(args['forward']), account: text(args['account']) }),
    title: (args) => (args['replyTo'] ? 'send a reply' : args['forward'] ? 'forward a message' : 'send a new message'),
  },
  set_signature: {
    grant: 'send', effect: 'write', audience: 'all',
    title: (args) => `change the signature of ${String(args['account'] ?? 'a mailbox')}`,
  },

  // ---- How mail is judged, and how mailsift is set up ----
  set_triage_rules: { grant: 'rules', effect: 'write', audience: 'all', title: () => 'change the triage rules' },
  get_settings: { grant: 'settings', effect: 'read', audience: 'all' },
  update_settings: {
    grant: 'settings', effect: 'write', audience: 'all',
    title: (args) => {
      const values = args['values'];
      const keys = values && typeof values === 'object' ? Object.keys(values as Record<string, unknown>) : [];
      return `change ${keys.length === 1 ? keys[0] : `${keys.length} settings`}`;
    },
  },
  manage_mailbox: {
    grant: 'settings', effect: 'write', audience: 'all',
    title: (args) => `${String(args['action'] ?? 'change').replace(/_/g, ' ')} a mailbox`,
  },
  test_notifications: { grant: 'settings', effect: 'write', audience: 'all', title: () => 'send a test notification' },
  test_model: { grant: 'settings', effect: 'write', audience: 'all', title: () => 'ask the model once, as a test' },
  test_decider: { grant: 'settings', effect: 'write', audience: 'all', title: () => 'ask the decision model once, as a test' },
  remove_push_device: { grant: 'settings', effect: 'write', audience: 'all', title: () => 'stop notifying a device' },
  rename_push_device: {
    grant: 'settings', effect: 'write', audience: 'all',
    title: (args) => (typeof args['label'] === 'string' && args['label'].trim() ? `call a device "${args['label'].trim().slice(0, 60)}"` : 'take a device\'s name away'),
  },

  // ---- The leash: the owner's alone ----
  list_agents: ownerRead,
  make_agent: ownerWrite,
  revoke_agent: ownerWrite,
  forget_agent: ownerWrite,
  set_grants: ownerWrite,
  update_agent: ownerWrite,
  test_wake: ownerWrite,
  decide_proposal: ownerWrite,
  finish_setup: ownerWrite,

  // ---- What belongs to the browser the owner is using ----
  push_state: ownerRead,
  subscribe_push: ownerWrite,
  unsubscribe_push: ownerWrite,
  test_push: ownerWrite,
  test_recognition: ownerRead,
  ask_mail: ownerRead,
  draft_reply: ownerRead,
};

export function standingOf(name: string): Standing | undefined {
  return Object.hasOwn(STANDING, name) ? STANDING[name] : undefined;
}

/** The grant a call needs, worked out from what it asks. */
export function grantFor(standing: Standing, args: Record<string, unknown>): Grant | null {
  return typeof standing.grant === 'function' ? standing.grant(args) : standing.grant;
}

/** Every grant an operation can need, for a listing that has no arguments to go by. */
export function grantsOf(name: string): Grant[] {
  const standing = standingOf(name);
  if (!standing) return [];
  if (typeof standing.grant !== 'function') return standing.grant ? [standing.grant] : [];
  // The one operation whose grant depends on its arguments.
  return ['organize', 'delete'];
}
