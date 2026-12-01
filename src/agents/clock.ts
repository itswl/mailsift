/**
 * The clock that keeps agents to their time.
 *
 * Three things here happen because time passed, not because somebody called:
 *
 * - a hold ends, and the owner's notification goes out on the outputs;
 * - an agent has kept a message past the time it may, and the message is
 *   given back, so an agent that stopped (a crash, a spent quota, a session
 *   cut short) cannot hold mail for good;
 * - a proposal has waited a week, and is dropped.
 *
 * It also sends the wakes that were asked for since it last looked.
 *
 * The poll comes every few minutes, which is far too coarse for a hold of two:
 * this looks every few seconds, and does nothing at all when nothing is due.
 * Browser notifications keep their own time in the push dispatcher, which
 * reads the same column.
 */
import { getLogger } from '../logger.js';
import { StateStore } from '../services/state.js';
import { expireProposals } from './proposals.js';
import { sendWakes } from './wake.js';
import { releaseOverdue } from './work.js';

const log = getLogger('clock');

const DEFAULT_INTERVAL_MS = 3_000;
const SLOW_EVERY_MS = 60_000;

export interface AttentionClockOptions {
  /** Send what waits in the outbox and is due. The watcher's own, so that it never runs beside a poll's. */
  flush?: () => Promise<void>;
  openStore?: () => StateStore;
  intervalMs?: number;
}

export class AttentionClock {
  private timer: NodeJS.Timeout | undefined;
  private store: StateStore | undefined;
  private running = false;
  private slowAt = 0;

  constructor(private readonly options: AttentionClockOptions = {}) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, this.options.intervalMs ?? DEFAULT_INTERVAL_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    try {
      this.store?.close();
    } catch {
      // Already closed.
    }
    this.store = undefined;
  }

  /** One look. Returns what it did, for the tests. */
  async tick(now = Date.now()): Promise<{ released: number; expired: number; flushed: boolean; woken: number }> {
    const did = { released: 0, expired: 0, flushed: false, woken: 0 };
    if (this.running) return did;
    this.running = true;
    try {
      const store = this.store ??= (this.options.openStore ?? (() => new StateStore()))();
      const at = new Date(now).toISOString();
      did.released = releaseOverdue(store, at).length;
      if (now - this.slowAt >= SLOW_EVERY_MS) {
        this.slowAt = now;
        did.expired = expireProposals(store, at);
      }
      // Only when something is due: the flush takes the watcher's turn, and most ticks have nothing.
      if (this.options.flush && store.pendingNotifications(1, true).length > 0) {
        await this.options.flush();
        did.flushed = true;
      }
      did.woken = await sendWakes(store);
    } catch (error) {
      log.warn(`The clock's pass failed: ${String(error).slice(0, 200)}`);
      try { this.store?.close(); } catch { /* the next pass opens a new one */ }
      this.store = undefined;
    } finally {
      this.running = false;
    }
    return did;
  }
}
