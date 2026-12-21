/**
 * Pub/sub for server-initiated updates.
 *
 * Components subscribe to topics with `this.subscribe(topic, handler)` and
 * publish with `this.broadcast(topic, payload)` (or `server.broadcast(...)`
 * from anywhere, e.g. an HTTP route). Delivery goes through a pluggable
 * `PubSubAdapter`; the default `InMemoryPubSub` works within one process.
 * To fan out across several server processes, pass an adapter backed by a
 * shared broker (Redis, NATS, Postgres LISTEN/NOTIFY, ...) as
 * `new LiveTSServer({ pubsub })`; see the README for a Redis sketch.
 */

/** Receives a published payload. Errors are caught and logged by the caller. */
import { defaultErrorReporter } from './errors';

export type PubSubHandler = (payload: unknown, topic: string) => void | Promise<void>;

/** Stops a subscription. Calling it more than once is harmless. */
export type Unsubscribe = () => void | Promise<void>;

export interface PubSubAdapter {
  /**
   * Delivers `payload` to every subscriber of `topic` (on every node, for a
   * distributed adapter), including subscribers in the publishing process.
   * Payloads must be JSON-serializable if the adapter crosses processes.
   */
  publish(topic: string, payload: unknown): void | Promise<void>;
  /** Registers `handler` for `topic`; resolves to a function that removes it. */
  subscribe(topic: string, handler: PubSubHandler): Unsubscribe | Promise<Unsubscribe>;
}

/**
 * Process-local pub/sub. Delivery is asynchronous (a microtask after
 * `publish`), so a handler that publishes again never re-enters itself, and
 * a throwing handler never affects other subscribers or the publisher.
 */
export interface InMemoryPubSubOptions {
  /** Called when a handler throws or rejects. Default: a coded LTS0010 log line. */
  onHandlerError?: (topic: string, error: unknown) => void;
}

export class InMemoryPubSub implements PubSubAdapter {
  private topics: Map<string, Set<PubSubHandler>> = new Map();
  private readonly onHandlerError: (topic: string, error: unknown) => void;

  constructor(options: InMemoryPubSubOptions = {}) {
    this.onHandlerError = options.onHandlerError ?? logHandlerError;
  }

  publish(topic: string, payload: unknown): void {
    const handlers = this.topics.get(topic);
    if (!handlers || handlers.size === 0) return;
    const snapshot = [...handlers];
    queueMicrotask(() => {
      for (const handler of snapshot) {
        // Skip handlers removed between publish and delivery
        if (!handlers.has(handler)) continue;
        try {
          const result = handler(payload, topic);
          if (result && typeof (result as Promise<void>).catch === 'function') {
            (result as Promise<void>).catch(e => this.onHandlerError(topic, e));
          }
        } catch (e) {
          this.onHandlerError(topic, e);
        }
      }
    });
  }

  subscribe(topic: string, handler: PubSubHandler): Unsubscribe {
    // Wrap so the same function can be subscribed twice and removed independently
    const entry: PubSubHandler = (payload, t) => handler(payload, t);
    let handlers = this.topics.get(topic);
    if (!handlers) {
      handlers = new Set();
      this.topics.set(topic, handlers);
    }
    handlers.add(entry);
    return () => {
      const current = this.topics.get(topic);
      if (!current) return;
      current.delete(entry);
      if (current.size === 0) this.topics.delete(topic);
    };
  }

  /** Number of live subscriptions to `topic` (or to all topics). For diagnostics and tests. */
  subscriberCount(topic?: string): number {
    if (topic !== undefined) return this.topics.get(topic)?.size ?? 0;
    let total = 0;
    for (const handlers of this.topics.values()) total += handlers.size;
    return total;
  }
}

function logHandlerError(topic: string, error: unknown): void {
  defaultErrorReporter.report({
    code: 'LTS0010',
    message: `Error in pub/sub handler for topic '${topic}': ${error instanceof Error ? error.message : String(error)}`,
    error
  });
}
