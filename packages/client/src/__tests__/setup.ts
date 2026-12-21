/**
 * Test environment for the browser connector.
 *
 * Import this module *before* `../connector`: it installs a happy-dom window as
 * the global scope and a fake WebSocket, so the connector's auto-initialisation
 * (which runs on import) connects to the fake instead of a real server.
 * node:test runs each test file in its own process, so every file gets a fresh
 * window and a fresh connector.
 */
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { after } from 'node:test';

GlobalRegistrator.register({ url: 'http://localhost:3000/' });

// The connector starts intervals (ping) and timeouts (reconnect) on the window;
// closing it cancels them so the test process can exit.
after(() => GlobalRegistrator.unregister());

/** In-memory WebSocket: records sent frames and lets tests push server frames. */
export class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  readyState = FakeWebSocket.CONNECTING;
  /** Raw JSON strings passed to send(). */
  sent: string[] = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    if (this.readyState !== FakeWebSocket.OPEN)
      throw new Error('send() on a socket that is not open');
    this.sent.push(data);
  }

  close(code = 1000): void {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code });
  }

  // ----- test helpers -----

  /** Simulates the server accepting the connection. */
  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.({});
  }

  /** Simulates a frame from the server. */
  receive(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  /** Sent frames, parsed. */
  frames(): unknown[][] {
    return this.sent.map(s => JSON.parse(s));
  }

  /** Sent frames of one kind ("e", "j", "h", ...). */
  framesOf(kind: string): unknown[][] {
    return this.frames().filter(f => f[0] === kind);
  }
}

(globalThis as any).WebSocket = FakeWebSocket;

/** The socket the connector opened most recently. */
export function socket(): FakeWebSocket {
  const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
  if (!ws) throw new Error('connector has not opened a WebSocket');
  return ws;
}

/**
 * Deterministic clock: replaces setTimeout/clearTimeout (window === globalThis
 * under happy-dom) and Date.now until uninstall() is called.
 */
export function installFakeClock(start = 1_000_000) {
  const g = globalThis as any;
  const saved = { setTimeout: g.setTimeout, clearTimeout: g.clearTimeout, now: Date.now };
  let now = start;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();

  g.setTimeout = (fn: () => void, ms?: number) => {
    const id = nextId++;
    timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn });
    return id;
  };
  g.clearTimeout = (id?: number) => {
    if (id !== undefined) timers.delete(id);
  };
  Date.now = () => now;

  return {
    now: () => now,
    pending: () => timers.size,
    /** Advances time by `ms`, running due timers in order. */
    tick(ms: number): void {
      const end = now + ms;
      for (;;) {
        let due: [number, { at: number; fn: () => void }] | undefined;
        for (const entry of timers) {
          if (entry[1].at <= end && (!due || entry[1].at < due[1].at)) due = entry;
        }
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = end;
    },
    uninstall(): void {
      g.setTimeout = saved.setTimeout;
      g.clearTimeout = saved.clearTimeout;
      Date.now = saved.now;
    }
  };
}

/** Runs `fn` with console[method] silenced; returns the captured calls. */
export function capture(method: 'warn' | 'error' | 'log', fn: () => void): unknown[][] {
  const calls: unknown[][] = [];
  const original = console[method];
  console[method] = (...args: unknown[]) => void calls.push(args);
  try {
    fn();
  } finally {
    console[method] = original;
  }
  return calls;
}
