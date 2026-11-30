/**
 * What is being written. One letter at a time, over whatever place is open:
 * a new one, an answer, a forward, or an agent's letter the owner wants to
 * change before it goes.
 */
import { signal } from '@preact/signals';
import type { Proposal } from './state.ts';

export interface ComposeStart {
  mode: 'new' | 'reply' | 'replyAll' | 'forward';
  /** The message answered or forwarded, by its key or live handle. */
  messageId?: string;
  /** The mailbox a new message leaves from. */
  account?: string;
  /** An agent's letter, opened to be changed: sent, it goes in the owner's name and settles the proposal. */
  proposal?: Proposal;
}

export const composing = signal<ComposeStart | null>(null);

export function startCompose(start: ComposeStart): void {
  composing.value = start;
}
