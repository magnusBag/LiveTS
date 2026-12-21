import type { LiveViewClock, TimerHandle } from '@magnusbag/livets-core';

interface FakeTimer {
  id: number;
  at: number;
  fn: () => void;
  /** Repeat period for intervals; undefined for timeouts. */
  every?: number;
}

/** Handles are plain objects; only this clock understands them. */
interface FakeHandle {
  readonly fakeTimerId: number;
}

/**
 * Deterministic clock for a component's managed timers (`this.setTimeout`,
 * `this.setInterval`). Time only moves when `advance()` (or
 * TestView#advanceTime) is called. The global timers are never touched.
 */
export class FakeClock implements LiveViewClock {
  private nowMs = 0;
  private nextId = 1;
  private readonly timers = new Map<number, FakeTimer>();

  /** Milliseconds advanced since the clock was created. */
  now(): number {
    return this.nowMs;
  }

  /** Number of scheduled timeouts and intervals. */
  pending(): number {
    return this.timers.size;
  }

  setTimeout(fn: () => void, ms: number): TimerHandle {
    return this.schedule(fn, ms);
  }

  setInterval(fn: () => void, ms: number): TimerHandle {
    // Like Node: a period below 1ms runs every 1ms (and never loops forever)
    return this.schedule(fn, ms, Math.max(1, normalizeDelay(ms)));
  }

  clear(handle: TimerHandle): void {
    const id = (handle as unknown as FakeHandle | undefined)?.fakeTimerId;
    if (typeof id === 'number') this.timers.delete(id);
  }

  /**
   * Removes and returns the next timer due at or before `until`, moving the
   * clock to its due time (intervals are rescheduled). Returns undefined, and
   * moves the clock to `until`, when none is due.
   */
  takeNextDue(until: number): (() => void) | undefined {
    let next: FakeTimer | undefined;
    for (const timer of this.timers.values()) {
      if (timer.at > until) continue;
      if (!next || timer.at < next.at || (timer.at === next.at && timer.id < next.id)) {
        next = timer;
      }
    }
    if (!next) {
      this.nowMs = Math.max(this.nowMs, until);
      return undefined;
    }
    this.nowMs = Math.max(this.nowMs, next.at);
    if (next.every !== undefined) {
      next.at += next.every;
    } else {
      this.timers.delete(next.id);
    }
    return next.fn;
  }

  /** Runs every timer due within `ms` synchronously, in due order. */
  advance(ms: number): void {
    const until = this.nowMs + normalizeDelay(ms);
    for (let fn = this.takeNextDue(until); fn; fn = this.takeNextDue(until)) fn();
  }

  private schedule(fn: () => void, ms: number, every?: number): TimerHandle {
    const id = this.nextId++;
    this.timers.set(id, { id, at: this.nowMs + (every ?? normalizeDelay(ms)), fn, every });
    const handle: FakeHandle = { fakeTimerId: id };
    return handle as unknown as TimerHandle;
  }
}

function normalizeDelay(ms: number): number {
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}
