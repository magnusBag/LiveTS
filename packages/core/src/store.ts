/**
 * Shared stores: state that several components use, per browser session,
 * per user or global. Design and consistency model: docs/design/stores.md.
 *
 *   export const cart = defineStore('cart', {
 *     scope: 'session',
 *     initial: { items: [] as string[] },
 *     actions: { add: (state, sku: string) => ({ items: [...state.items, sku] }) }
 *   });
 *
 *   // in a LiveView
 *   mount() { this.cart = this.use(cart); }
 *   render() { return html`${this.cart.state.items.length}`; }
 *   @Event() add(e) { this.cart.actions.add(e.target.value); }
 *
 * Several nodes: last writer wins per store key, ordered by
 * (version, nodeId). Nodes converge; concurrent actions on different nodes
 * against the same version lose all but one. Actions on one node never
 * conflict.
 */

import { createHmac, randomBytes, randomUUID } from 'crypto';
import type { PubSubAdapter, Unsubscribe } from './pubsub';
import type { StateStore } from './state-store';

export type StoreScope = 'global' | 'session' | 'user';

/** A reducer: returns the new value; must not mutate `state` (it is frozen). */
export type StoreAction<S> = (state: Readonly<S>, ...args: any[]) => S;
export type StoreActions<S> = Record<string, StoreAction<S>>;

export interface StoreOptions<S, A extends StoreActions<S>> {
  scope: StoreScope;
  /** Starting value; must survive JSON round-tripping. */
  initial: S;
  actions: A;
}

export interface StoreDefinition<S = unknown, A extends StoreActions<S> = StoreActions<S>> {
  readonly name: string;
  readonly scope: StoreScope;
  readonly initial: S;
  readonly actions: A;
}

/** The actions of a definition, bound to one store value. */
export type BoundStoreActions<A> = {
  [K in keyof A]: A[K] extends (state: any, ...args: infer P) => any ? (...args: P) => void : never;
};

/** What `this.use(def)` returns. */
export interface StoreHandle<D extends StoreDefinition<any, any>> {
  /** The current value (deep-frozen). */
  readonly state: Readonly<StoreValue<D>>;
  readonly actions: BoundStoreActions<D['actions']>;
}

/** The value type of a store definition. */
export type StoreValue<D> = D extends StoreDefinition<infer S, any> ? S : never;

const STORE_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const SCOPES: readonly StoreScope[] = ['global', 'session', 'user'];

/**
 * Defines a store. Holds no state: every server keeps its own values, per
 * scope key, and shares changes with other nodes over its pub/sub adapter.
 */
export function defineStore<S, A extends StoreActions<S>>(
  name: string,
  options: StoreOptions<S, A>
): StoreDefinition<S, A> {
  if (typeof name !== 'string' || !STORE_NAME.test(name)) {
    throw new Error(`Store name must match ${STORE_NAME} (got ${JSON.stringify(name)})`);
  }
  if (!SCOPES.includes(options?.scope)) {
    throw new Error(`Store '${name}': scope must be one of ${SCOPES.join(', ')}`);
  }
  const actions = options.actions ?? ({} as A);
  for (const [key, fn] of Object.entries(actions)) {
    if (typeof fn !== 'function')
      throw new Error(`Store '${name}': action '${key}' is not a function`);
  }
  definedStores++;
  return Object.freeze({
    name,
    scope: options.scope,
    initial: toFrozenJson(options.initial, `initial value of store '${name}'`) as S,
    actions: Object.freeze({ ...actions })
  });
}

/** Scope keys of a component: derived from the session id / user id. */
export interface StoreScopeKeys {
  session?: string;
  user?: string;
}

/** A fresh session id for the `livets_sid` cookie (128 random bits). */
export function newSessionId(): string {
  return randomBytes(16).toString('base64url');
}

export function isSessionId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{22,64}$/.test(value);
}

/**
 * Scope key for a session or user id: an HMAC, so the key can sit in a
 * page-readable join token and in StateStore keys without revealing the id.
 */
export function deriveScopeKey(
  secret: string | Buffer,
  kind: 'session' | 'user',
  id: string
): string {
  return createHmac('sha256', secret)
    .update(`livets-store-${kind}:${id}`)
    .digest('base64url')
    .slice(0, 32);
}

/** Whoever uses a store value: told when it changes. */
export interface StoreSubscriber {
  onStoreChange(): void;
}

/** A component's claim on a store value (internal). */
export interface StoreLease<D extends StoreDefinition<any, any> = StoreDefinition<any, any>> {
  readonly handle: StoreHandle<D>;
  /** Resolves once the value is loaded (never rejects). */
  readonly ready: Promise<void>;
  release(): void;
}

interface Entry {
  key: string;
  def: StoreDefinition<any, any>;
  value: unknown;
  version: number;
  node: string;
  loaded: boolean;
  ready: Promise<void>;
  users: Set<StoreSubscriber>;
  subscription?: Promise<Unsubscribe | undefined>;
  idleTimer?: ReturnType<typeof setTimeout>;
  persistTail: Promise<void>;
  handle: StoreHandle<any>;
}

/** Pub/sub and StateStore record: version, node, state. */
interface StoreRecord {
  v: number;
  n: string;
  s: unknown;
}

export interface StoreHubOptions {
  pubsub: PubSubAdapter;
  stateStore?: StateStore;
  /** TTL of session and user values in the StateStore. */
  stateTtlMs: number;
  /** Drop a session/user value nobody on this node uses after this long. */
  idleMs: number;
  /**
   * Dev reload only: why a saved value does not fit the store's current
   * `initial` value (it is then dropped), or null if it does.
   */
  savedValueMismatch?: (saved: unknown, initial: unknown) => string | null;
}

let definedStores = 0;

/** How many times defineStore() ran (dev reload: did loading a module define stores?). */
export function definedStoreCount(): number {
  return definedStores;
}

export const STORE_KEY_PREFIX = 'livets:store:';
export const DEFAULT_STORE_IDLE_MS = 30 * 60 * 1000;

/**
 * One server's store values (internal; created by LiveTSServer). Keeps one
 * entry per store key with the value and the components using it.
 */
export class StoreHub {
  readonly nodeId = randomUUID();
  private entries = new Map<string, Entry>();
  private definitions = new Map<string, StoreDefinition<any, any>>();
  private closed = false;

  constructor(private readonly options: StoreHubOptions) {}

  /** Uses the value of `def` for `keys`; `subscriber` is told about changes. */
  acquire<D extends StoreDefinition<any, any>>(
    def: D,
    keys: StoreScopeKeys,
    subscriber: StoreSubscriber
  ): StoreLease<D> {
    const entry = this.entryFor(def, keys);
    entry.users.add(subscriber);
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    let released = false;
    return {
      handle: entry.handle,
      ready: entry.ready,
      release: () => {
        if (released) return;
        released = true;
        entry.users.delete(subscriber);
        if (entry.users.size === 0) this.scheduleIdle(entry);
      }
    };
  }

  /** Loaded handle for a global store (for code outside components). */
  async global<D extends StoreDefinition<any, any>>(def: D): Promise<StoreHandle<D>> {
    if (def?.scope !== 'global') {
      throw new Error(`server.store() only serves global stores ('${def?.name}' is ${def?.scope})`);
    }
    const entry = this.entryFor(def, {});
    await entry.ready;
    return entry.handle;
  }

  /** Number of store values held on this node. */
  get size(): number {
    return this.entries.size;
  }

  /** Stops timers and subscriptions and waits for pending StateStore writes. */
  async close(): Promise<void> {
    this.closed = true;
    const entries = [...this.entries.values()];
    this.entries.clear();
    for (const entry of entries) {
      if (entry.idleTimer) clearTimeout(entry.idleTimer);
      entry.users.clear();
    }
    await Promise.all(entries.map(entry => this.unsubscribe(entry)));
    await Promise.all(entries.map(entry => entry.persistTail));
  }

  private entryFor(def: StoreDefinition<any, any>, keys: StoreScopeKeys): Entry {
    if (this.closed) throw new Error('Server is closed');
    const known = this.definitions.get(def?.name);
    if (known && known !== def) {
      throw new Error(`Two different stores are named '${def.name}'; store names must be unique`);
    }
    if (!known) this.definitions.set(def.name, def);

    const key = storeKey(def, keys);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = this.createEntry(def, key);
      this.entries.set(key, entry);
    }
    return entry;
  }

  private createEntry(def: StoreDefinition<any, any>, key: string): Entry {
    const entry = {
      key,
      def,
      value: def.initial,
      version: 0,
      node: '',
      loaded: false,
      users: new Set<StoreSubscriber>(),
      persistTail: Promise.resolve()
    } as Entry;
    const actions: Record<string, (...args: unknown[]) => void> = {};
    for (const name of Object.keys(def.actions)) {
      actions[name] = (...args: unknown[]) => this.dispatch(entry, name, args);
    }
    Object.freeze(actions);
    entry.handle = Object.freeze({
      get state() {
        return entry.value;
      },
      actions
    }) as StoreHandle<any>;
    entry.ready = this.load(entry);
    return entry;
  }

  /** Subscribe first, then read the StateStore: keeps the newest of both. */
  private async load(entry: Entry): Promise<void> {
    const subscription = Promise.resolve()
      .then(() =>
        this.options.pubsub.subscribe(STORE_KEY_PREFIX + entry.key, payload =>
          this.receive(entry, payload)
        )
      )
      .catch(error => {
        console.error(`Store '${entry.key}': pub/sub subscribe failed:`, error);
        return undefined;
      });
    entry.subscription = subscription;
    await subscription;

    const store = this.options.stateStore;
    if (store) {
      try {
        const raw = await store.get(STORE_KEY_PREFIX + entry.key);
        const record = raw === undefined ? undefined : parseRecord(JSON.parse(raw));
        const mismatch = record && this.options.savedValueMismatch?.(record.s, entry.def.initial);
        if (mismatch) {
          console.warn(
            `[livets] dev: store '${entry.def.name}' value no longer fits (${mismatch}), starting fresh`
          );
          await store.delete(STORE_KEY_PREFIX + entry.key);
        } else if (record) {
          this.adopt(entry, record);
        }
      } catch (error) {
        console.error(
          `Store '${entry.key}': StateStore read failed, using the current value:`,
          error
        );
      }
    }
    entry.loaded = true;
    // Components that called use() after mount() render the loaded value
    this.notify(entry);
  }

  private dispatch(entry: Entry, action: string, args: unknown[]): void {
    if (!entry.loaded) {
      throw new Error(
        `Store '${entry.def.name}' is still loading: call use() in mount() so it is ready for events`
      );
    }
    const reducer = entry.def.actions[action] as (state: unknown, ...rest: unknown[]) => unknown;
    const next = reducer(entry.value, ...args);
    if (next === entry.value) return; // unchanged
    const value = toFrozenJson(next, `result of ${entry.def.name}.${action}()`);
    entry.value = value;
    entry.version += 1;
    entry.node = this.nodeId;
    this.notify(entry);

    const record: StoreRecord = { v: entry.version, n: entry.node, s: value };
    this.persist(entry, record);
    void Promise.resolve()
      .then(() => this.options.pubsub.publish(STORE_KEY_PREFIX + entry.key, record))
      .catch(error => console.error(`Store '${entry.key}': publish failed:`, error));
  }

  private receive(entry: Entry, payload: unknown): void {
    const record = parseRecord(payload);
    if (!record || record.n === this.nodeId) return;
    if (this.adopt(entry, record) && entry.loaded) this.notify(entry);
  }

  /** Takes `record` if it is newer than the entry's value. */
  private adopt(entry: Entry, record: StoreRecord): boolean {
    if (!isNewer(record.v, record.n, entry.version, entry.node)) return false;
    let value: unknown;
    try {
      value = toFrozenJson(record.s, `value of store '${entry.key}'`);
    } catch {
      return false;
    }
    entry.value = value;
    entry.version = record.v;
    entry.node = record.n;
    return true;
  }

  private notify(entry: Entry): void {
    for (const user of [...entry.users]) {
      try {
        user.onStoreChange();
      } catch (error) {
        console.error(`Store '${entry.key}': change handler failed:`, error);
      }
    }
  }

  private persist(entry: Entry, record: StoreRecord): void {
    const store = this.options.stateStore;
    if (!store) return;
    const json = JSON.stringify(record);
    const ttl = entry.def.scope === 'global' ? undefined : this.options.stateTtlMs;
    entry.persistTail = entry.persistTail
      .then(() => store.set(STORE_KEY_PREFIX + entry.key, json, ttl))
      .catch(error => console.error(`Store '${entry.key}': StateStore write failed:`, error));
  }

  private scheduleIdle(entry: Entry): void {
    if (entry.def.scope === 'global' || this.closed) return;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = undefined;
      if (entry.users.size > 0 || this.entries.get(entry.key) !== entry) return;
      this.entries.delete(entry.key);
      void this.unsubscribe(entry);
    }, this.options.idleMs);
    entry.idleTimer.unref?.();
  }

  private async unsubscribe(entry: Entry): Promise<void> {
    try {
      const off = await entry.subscription;
      await off?.();
    } catch (error) {
      console.error(`Store '${entry.key}': unsubscribe failed:`, error);
    }
  }
}

function storeKey(def: StoreDefinition<any, any>, keys: StoreScopeKeys): string {
  switch (def.scope) {
    case 'global':
      return def.name;
    case 'session':
      if (!keys.session) {
        throw new Error(
          `Store '${def.name}' has session scope, but this component was not rendered for a browser session`
        );
      }
      return `${def.name}:s:${keys.session}`;
    case 'user':
      if (!keys.user) {
        throw new Error(
          `Store '${def.name}' has user scope, but this component was rendered without a user ` +
            '(resolveUser returned nothing, or the server has no resolveUser option)'
        );
      }
      return `${def.name}:u:${keys.user}`;
  }
}

function isNewer(v1: number, n1: string, v2: number, n2: string): boolean {
  return v1 > v2 || (v1 === v2 && n1 > n2);
}

function parseRecord(value: unknown): StoreRecord | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { v, n, s } = value as Record<string, unknown>;
  if (!Number.isSafeInteger(v) || (v as number) < 1 || typeof n !== 'string' || s === undefined) {
    return undefined;
  }
  return { v: v as number, n, s };
}

/** JSON round-trip (so every node holds the same value) and deep-freeze. */
function toFrozenJson(value: unknown, what: string): unknown {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch (error) {
    throw new Error(`The ${what} is not JSON-serializable: ${(error as Error).message}`);
  }
  if (json === undefined) throw new Error(`The ${what} is not JSON-serializable`);
  return deepFreeze(JSON.parse(json));
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}
