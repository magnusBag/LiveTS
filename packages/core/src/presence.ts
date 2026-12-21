/**
 * Presence: who is in a topic right now, with metadata, across nodes.
 *
 * Every entry is owned by the node that tracked it and only that node changes
 * it, so nodes replicate with ordered per-topic diffs (plus full-state sync on
 * demand) over the PubSubAdapter, and detect dead nodes with heartbeats and a
 * TTL. Changes are coalesced per topic before watchers hear about them.
 * See docs/design/presence.md for the model and its trade-offs.
 */

import { randomUUID } from 'crypto';
import type { PubSubAdapter, Unsubscribe } from './pubsub';

/** Fields LiveTS adds to every tracked meta. */
export interface PresenceMetaInfo {
  /** Unique per tracked connection (tab); stable until it leaves or updates. */
  presenceRef: string;
  /** When it was tracked (ms since epoch, clock of the tracking node). */
  onlineAt: number;
}

export type PresenceMeta<M = Record<string, unknown>> = M & PresenceMetaInfo;

/** One key (e.g. a user id) and the metas of each of its connections. */
export interface PresenceEntry<M = Record<string, unknown>> {
  key: string;
  metas: PresenceMeta<M>[];
}

/** What changed in a topic during one coalescing window. */
export interface PresenceDiff<M = Record<string, unknown>> {
  /** Keys with the metas that joined (a key may already have been online). */
  joins: PresenceEntry<M>[];
  /** Keys with the metas that left (a key may still be online). */
  leaves: PresenceEntry<M>[];
  /** Keys that went from no metas to at least one. */
  joined: string[];
  /** Keys that went from at least one meta to none. */
  left: string[];
}

export type PresenceListener = (diff: PresenceDiff<any>, topic: string) => void;

export interface PresenceOptions {
  /** Id of this node; default random per process. Must be unique per process. */
  nodeId?: string;
  /** How often this node announces itself while it tracks anything. Default 5000 ms. */
  heartbeatMs?: number;
  /** Drop a node's entries when not heard from this long. Default 3 × heartbeatMs. */
  ttlMs?: number;
  /** Changes are coalesced for this long before watchers and peers hear of them. Default 50 ms. */
  batchMs?: number;
  /** Max JSON size of one meta. Default 1024 bytes. */
  maxMetaBytes?: number;
  /** Max entries this node tracks in one topic. Default 2000. */
  maxEntriesPerTopic?: number;
  /**
   * How long other nodes keep this node's entries after it drains, so clients
   * reconnecting elsewhere don't flap offline. Default: the drain's reconnect
   * window + the server's reconnect grace. Read by LiveTSServer#drain.
   */
  handoffMs?: number;
}

export const PRESENCE_CHANNEL = 'livets:presence';
export const PRESENCE_TOPIC_PREFIX = 'livets:presence:t:';
const MAX_NAME_LENGTH = 256;
const MAX_HOLD_MS = 10 * 60 * 1000;

type Meta = Record<string, unknown>;

interface Item {
  ref: string;
  key: string;
  meta: Meta;
  at: number;
}

type WireItem = [ref: string, key: string, meta: Meta, at: number];

type Message =
  | { k: 'd'; n: string; seq: number; prev: number; j: WireItem[]; l: string[] }
  | { k: 'q'; n: string }
  | { k: 's'; n: string; seq: number; st: WireItem[] }
  | { k: 'h'; n: string; t: Record<string, number> }
  | { k: 'x'; n: string; hold: number };

interface TopicState {
  topic: string;
  /** node id -> ref -> item (this node included). */
  nodes: Map<string, Map<string, Item>>;
  /** Remote node id -> last seq applied for this topic. */
  seen: Map<string, number>;
  watchers: Set<PresenceListener>;
  unsubscribe?: Promise<Unsubscribe | undefined>;
  // Watcher-side coalescing
  keysBefore?: Set<string>;
  pendingJoins: Map<string, Item>;
  pendingLeaves: Map<string, Item>;
  flushTimer?: ReturnType<typeof setTimeout>;
  // Outbound (this node's own changes)
  lastSeq?: number;
  outJoins: Map<string, Item>;
  outLeaves: Set<string>;
  syncRequested: boolean;
  outTimer?: ReturnType<typeof setTimeout>;
}

interface PeerState {
  lastSeen: number;
  holdTimer?: ReturnType<typeof setTimeout>;
}

export class PresenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PresenceError';
  }
}

/**
 * The presence tracker of one server (node). Created by LiveTSServer; reach it
 * with `server.getPresence()`. Components use `this.track` / `this.presence`.
 */
export class Presence {
  readonly nodeId: string;
  private readonly heartbeatMs: number;
  private readonly ttlMs: number;
  private readonly batchMs: number;
  private readonly maxMetaBytes: number;
  private readonly maxEntriesPerTopic: number;
  private topics: Map<string, TopicState> = new Map();
  private localRefs: Map<string, string> = new Map();
  private peers: Map<string, PeerState> = new Map();
  private refCounter = 0;
  private clock = 0;
  private globalSub?: Promise<Unsubscribe | undefined>;
  private ticker?: ReturnType<typeof setInterval>;
  private muted = false;
  private closed = false;
  private warnedPeers: Set<string> = new Set();

  constructor(
    private readonly pubsub: PubSubAdapter,
    options: PresenceOptions = {}
  ) {
    this.nodeId = options.nodeId ?? randomUUID();
    this.heartbeatMs = positive(options.heartbeatMs, 5000);
    this.ttlMs = positive(options.ttlMs, this.heartbeatMs * 3);
    this.batchMs = Math.max(0, options.batchMs ?? 50);
    this.maxMetaBytes = positive(options.maxMetaBytes, 1024);
    this.maxEntriesPerTopic = positive(options.maxEntriesPerTopic, 2000);
  }

  // ===== Public API =====

  /**
   * Tracks `key` with `meta` in `topic` until `untrack(ref)`. Returns the
   * entry's ref. Throws PresenceError for an invalid topic/key, an oversized
   * or non-JSON meta, or past `maxEntriesPerTopic`.
   */
  track(topic: string, key: string, meta: object = {}): string {
    if (this.closed) throw new PresenceError('Presence is closed');
    const json = this.validate(topic, key, meta);
    const state = this.ensureTopic(topic);
    const mine = this.nodeItems(state, this.nodeId);
    if (mine.size >= this.maxEntriesPerTopic) {
      throw new PresenceError(
        `Presence topic '${topic}' already has ${mine.size} entries on this node (maxEntriesPerTopic)`
      );
    }
    const item: Item = {
      ref: `${this.nodeId.slice(0, 8)}.${(++this.refCounter).toString(36)}`,
      key,
      meta: JSON.parse(json) as Meta,
      at: Date.now()
    };
    this.beginChange(state);
    mine.set(item.ref, item);
    this.localRefs.set(item.ref, topic);
    this.recordJoin(state, item);
    state.outJoins.set(item.ref, item);
    this.scheduleOut(topic, state);
    return item.ref;
  }

  /**
   * Checks what `track` would check about its arguments (not the entry
   * limit) and returns the meta as JSON. Throws PresenceError.
   */
  validate(topic: string, key: string, meta: object = {}): string {
    checkName('topic', topic);
    checkName('key', key);
    let json: string | undefined;
    try {
      json = JSON.stringify(meta ?? {});
    } catch {
      json = undefined;
    }
    if (json === undefined || !json.startsWith('{')) {
      throw new PresenceError('Presence meta must be a JSON object');
    }
    const bytes = Buffer.byteLength(json);
    if (bytes > this.maxMetaBytes) {
      throw new PresenceError(
        `Presence meta for '${key}' is ${bytes} bytes; the limit is ${this.maxMetaBytes} (maxMetaBytes)`
      );
    }
    return json;
  }

  /** Stops tracking an entry returned by `track`. Unknown refs are ignored. */
  untrack(ref: string): void {
    const topic = this.localRefs.get(ref);
    if (topic === undefined) return;
    this.localRefs.delete(ref);
    const state = this.topics.get(topic);
    const item = state?.nodes.get(this.nodeId)?.get(ref);
    if (!state || !item) return;
    this.beginChange(state);
    state.nodes.get(this.nodeId)!.delete(ref);
    this.recordLeave(state, item);
    // Never published: peers never knew it
    if (!state.outJoins.delete(ref)) state.outLeaves.add(ref);
    this.scheduleOut(topic, state);
  }

  /** Current presence in `topic`, one entry per key, oldest key first. */
  list<M = Meta>(topic: string): PresenceEntry<M>[] {
    const state = this.topics.get(topic);
    if (!state) return [];
    const byKey = new Map<string, Item[]>();
    for (const items of state.nodes.values()) {
      for (const item of items.values()) {
        let list = byKey.get(item.key);
        if (!list) byKey.set(item.key, (list = []));
        list.push(item);
      }
    }
    const entries = [...byKey].map(([key, items]) => {
      items.sort((a, b) => a.at - b.at || cmp(a.ref, b.ref));
      return { key, first: items[0]!.at, items };
    });
    entries.sort((a, b) => a.first - b.first || cmp(a.key, b.key));
    return entries.map(e => ({ key: e.key, metas: e.items.map(toMeta) as PresenceMeta<M>[] }));
  }

  /**
   * Calls `listener` with a coalesced diff whenever `topic` changes; also makes
   * this node fetch the topic's presence from other nodes. Returns a stop function.
   */
  watch(topic: string, listener: PresenceListener): () => void {
    checkName('topic', topic);
    if (this.closed) return () => {};
    const state = this.ensureTopic(topic);
    state.watchers.add(listener);
    return () => {
      const current = this.topics.get(topic);
      if (!current || !current.watchers.delete(listener)) return;
      this.maybeRelease(topic, current);
    };
  }

  /** Counts for diagnostics: topics this node holds and entries it tracks. */
  stats(): { topics: number; localEntries: number; peers: number } {
    return { topics: this.topics.size, localEntries: this.localRefs.size, peers: this.peers.size };
  }

  /**
   * This node is going away: tell peers to keep its entries `holdMs` (so
   * clients that reconnect elsewhere don't flap), then stop publishing.
   * Entries untracked afterwards (components unmounting on close) are not
   * announced. Idempotent.
   */
  shutdown(holdMs: number): void {
    if (this.muted || this.closed) return;
    // Send what is pending first, so peers hold an accurate picture
    for (const [topic, state] of this.topics) this.flushOut(topic, state);
    this.muted = true;
    if (this.globalSub || this.localRefs.size > 0) {
      const hold = Math.min(MAX_HOLD_MS, Math.max(0, Math.floor(holdMs) || 0));
      this.publish(PRESENCE_CHANNEL, { k: 'x', n: this.nodeId, hold });
    }
  }

  /** Stops timers and subscriptions; peers drop this node's entries at once. */
  close(): void {
    if (this.closed) return;
    this.shutdown(0);
    this.closed = true;
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = undefined;
    for (const peer of this.peers.values()) {
      if (peer.holdTimer) clearTimeout(peer.holdTimer);
    }
    this.peers.clear();
    for (const state of this.topics.values()) {
      if (state.flushTimer) clearTimeout(state.flushTimer);
      if (state.outTimer) clearTimeout(state.outTimer);
      release(state.unsubscribe);
    }
    this.topics.clear();
    this.localRefs.clear();
    release(this.globalSub);
    this.globalSub = undefined;
  }

  // ===== Topic lifecycle =====

  private ensureTopic(topic: string): TopicState {
    let state = this.topics.get(topic);
    if (state) return state;
    state = {
      topic,
      nodes: new Map(),
      seen: new Map(),
      watchers: new Set(),
      pendingJoins: new Map(),
      pendingLeaves: new Map(),
      outJoins: new Map(),
      outLeaves: new Set(),
      syncRequested: false
    };
    this.topics.set(topic, state);
    this.start();
    const created = state;
    state.unsubscribe = Promise.resolve()
      .then(() =>
        this.pubsub.subscribe(PRESENCE_TOPIC_PREFIX + topic, payload =>
          this.onTopicMessage(topic, payload)
        )
      )
      .then(
        unsubscribe => {
          if (this.topics.get(topic) !== created) {
            void Promise.resolve(unsubscribe()).catch(() => {});
            return undefined;
          }
          // Ask peers for what they already hold in this topic
          if (!this.muted) this.publish(PRESENCE_TOPIC_PREFIX + topic, { k: 'q', n: this.nodeId });
          return unsubscribe;
        },
        error => {
          console.error(`Presence: failed to subscribe to '${topic}':`, error);
          return undefined;
        }
      );
    return state;
  }

  /** Forgets a topic nobody here tracks or watches any more. */
  private maybeRelease(topic: string, state: TopicState): void {
    if (state.watchers.size > 0) return;
    if ((state.nodes.get(this.nodeId)?.size ?? 0) > 0) return;
    if (state.outJoins.size > 0 || state.outLeaves.size > 0) return; // after the flush
    if (state.flushTimer) clearTimeout(state.flushTimer);
    if (state.outTimer) clearTimeout(state.outTimer);
    this.topics.delete(topic);
    release(state.unsubscribe);
  }

  private start(): void {
    if (this.ticker || this.closed) return;
    this.globalSub = Promise.resolve()
      .then(() => this.pubsub.subscribe(PRESENCE_CHANNEL, payload => this.onGlobalMessage(payload)))
      .catch(error => {
        console.error('Presence: failed to subscribe to the presence channel:', error);
        return undefined;
      });
    this.ticker = setInterval(() => this.tick(), this.heartbeatMs);
    this.ticker.unref?.();
  }

  private tick(): void {
    const now = Date.now();
    for (const [node, peer] of this.peers) {
      if (!peer.holdTimer && now - peer.lastSeen > this.ttlMs) this.dropPeer(node);
    }
    if (this.muted || this.localRefs.size === 0) return;
    const t: Record<string, number> = {};
    for (const [topic, state] of this.topics) {
      if (state.lastSeq !== undefined && (state.nodes.get(this.nodeId)?.size ?? 0) > 0) {
        t[topic] = state.lastSeq;
      }
    }
    this.publish(PRESENCE_CHANNEL, { k: 'h', n: this.nodeId, t });
  }

  // ===== Outbound =====

  private scheduleOut(topic: string, state: TopicState): void {
    if (state.outTimer || this.closed) return;
    state.outTimer = setTimeout(() => {
      state.outTimer = undefined;
      this.flushOut(topic, state);
      this.maybeRelease(topic, state);
    }, this.batchMs);
    state.outTimer.unref?.();
  }

  private flushOut(topic: string, state: TopicState): void {
    if (state.outTimer) {
      clearTimeout(state.outTimer);
      state.outTimer = undefined;
    }
    const joins = [...state.outJoins.values()];
    const leaves = [...state.outLeaves];
    state.outJoins.clear();
    state.outLeaves.clear();
    const syncRequested = state.syncRequested;
    state.syncRequested = false;
    if (this.muted) return;
    const channel = PRESENCE_TOPIC_PREFIX + topic;
    if (joins.length > 0 || leaves.length > 0) {
      const seq = ++this.clock;
      this.publish(channel, {
        k: 'd',
        n: this.nodeId,
        seq,
        prev: state.lastSeq ?? 0,
        j: joins.map(toWire),
        l: leaves
      });
      state.lastSeq = seq;
    }
    if (syncRequested && state.lastSeq !== undefined) {
      const mine = [...(state.nodes.get(this.nodeId)?.values() ?? [])];
      this.publish(channel, { k: 's', n: this.nodeId, seq: state.lastSeq, st: mine.map(toWire) });
    }
  }

  private publish(channel: string, message: Message): void {
    void Promise.resolve()
      .then(() => this.pubsub.publish(channel, message))
      .catch(error => console.error(`Presence: failed to publish on '${channel}':`, error));
  }

  // ===== Inbound =====

  private onGlobalMessage(payload: unknown): void {
    if (this.closed) return;
    const msg = parseMessage(payload);
    if (!msg) return this.warnMalformed(payload);
    if (msg.n === this.nodeId) return;
    if (msg.k === 'h') this.onHeartbeat(msg.n, msg.t);
    else if (msg.k === 'x') this.onHandoff(msg.n, msg.hold);
  }

  private onHeartbeat(node: string, seqs: Record<string, number>): void {
    this.touch(node);
    for (const [topic, state] of this.topics) {
      const seq = Object.prototype.hasOwnProperty.call(seqs, topic) ? seqs[topic] : undefined;
      const held = state.seen.get(node);
      if (seq !== undefined) {
        if (held === undefined || seq > held) this.requestSync(topic);
      } else if (state.nodes.has(node)) {
        // We missed its leaves: it no longer has entries here
        this.replaceNode(state, node, []);
        state.seen.delete(node);
      }
    }
  }

  private onHandoff(node: string, holdMs: number): void {
    const peer = this.touch(node);
    if (peer.holdTimer) clearTimeout(peer.holdTimer);
    peer.holdTimer = setTimeout(() => this.dropPeer(node), holdMs);
    peer.holdTimer.unref?.();
  }

  private onTopicMessage(topic: string, payload: unknown): void {
    const state = this.topics.get(topic);
    if (!state || this.closed) return;
    const msg = parseMessage(payload);
    if (!msg) return this.warnMalformed(payload);
    if (msg.n === this.nodeId) return;
    if (msg.k === 'q') {
      if (!this.muted && state.lastSeq !== undefined) {
        state.syncRequested = true;
        this.scheduleOut(topic, state);
      }
      return;
    }
    // A node handing off is frozen until its hold expires
    if (this.peers.get(msg.n)?.holdTimer) return;
    if (msg.k === 'd') this.applyDiff(topic, state, msg);
    else if (msg.k === 's') this.applySync(state, msg);
  }

  private applyDiff(topic: string, state: TopicState, msg: Extract<Message, { k: 'd' }>): void {
    this.touch(msg.n);
    const held = state.seen.get(msg.n);
    if (held !== undefined && msg.seq <= held) return; // duplicate
    if (msg.prev !== (held ?? 0)) {
      this.requestSync(topic); // missed one: get the full state
      return;
    }
    const items = this.nodeItems(state, msg.n);
    this.beginChange(state);
    for (const ref of msg.l) {
      const item = items.get(ref);
      if (!item) continue;
      items.delete(ref);
      this.recordLeave(state, item);
    }
    for (const wire of msg.j) {
      const item = fromWire(wire);
      if (items.has(item.ref)) continue;
      items.set(item.ref, item);
      this.recordJoin(state, item);
    }
    if (items.size === 0) state.nodes.delete(msg.n);
    state.seen.set(msg.n, msg.seq);
  }

  private applySync(state: TopicState, msg: Extract<Message, { k: 's' }>): void {
    this.touch(msg.n);
    const held = state.seen.get(msg.n);
    if (held !== undefined && msg.seq < held) return; // stale
    this.replaceNode(state, msg.n, msg.st.map(fromWire));
    state.seen.set(msg.n, msg.seq);
  }

  private requestSync(topic: string): void {
    if (this.muted) return;
    this.publish(PRESENCE_TOPIC_PREFIX + topic, { k: 'q', n: this.nodeId });
  }

  private touch(node: string): PeerState {
    let peer = this.peers.get(node);
    if (!peer) this.peers.set(node, (peer = { lastSeen: 0 }));
    peer.lastSeen = Date.now();
    return peer;
  }

  /** Removes every entry of a dead (or departed) node. */
  private dropPeer(node: string): void {
    const peer = this.peers.get(node);
    if (peer?.holdTimer) clearTimeout(peer.holdTimer);
    this.peers.delete(node);
    for (const state of this.topics.values()) {
      this.replaceNode(state, node, []);
      state.seen.delete(node);
    }
  }

  private replaceNode(state: TopicState, node: string, items: Item[]): void {
    const current = this.nodeItems(state, node);
    const next = new Map(items.map(i => [i.ref, i]));
    let changed = false;
    for (const [ref, item] of current) {
      if (next.has(ref)) continue;
      if (!changed) this.beginChange(state);
      changed = true;
      current.delete(ref);
      this.recordLeave(state, item);
    }
    for (const [ref, item] of next) {
      if (current.has(ref)) continue;
      if (!changed) this.beginChange(state);
      changed = true;
      current.set(ref, item);
      this.recordJoin(state, item);
    }
    if (current.size === 0) state.nodes.delete(node);
  }

  private warnMalformed(payload: unknown): void {
    const node =
      payload && typeof payload === 'object' && typeof (payload as { n?: unknown }).n === 'string'
        ? (payload as { n: string }).n
        : '?';
    if (this.warnedPeers.has(node)) return;
    this.warnedPeers.add(node);
    console.warn(`Presence: dropped a malformed message from node ${node.slice(0, 64)}`);
  }

  // ===== Watcher-side coalescing =====

  private nodeItems(state: TopicState, node: string): Map<string, Item> {
    let items = state.nodes.get(node);
    if (!items) state.nodes.set(node, (items = new Map()));
    return items;
  }

  /** Call before mutating a topic: snapshots keys and schedules the flush. */
  private beginChange(state: TopicState): void {
    if (!state.keysBefore) state.keysBefore = keySet(state);
    if (state.flushTimer || this.closed) return;
    state.flushTimer = setTimeout(() => this.flushWatchers(state), this.batchMs);
    state.flushTimer.unref?.();
  }

  private recordJoin(state: TopicState, item: Item): void {
    if (!state.pendingLeaves.delete(item.ref)) state.pendingJoins.set(item.ref, item);
  }

  private recordLeave(state: TopicState, item: Item): void {
    // Joined and left within one window: nobody needs to hear about it
    if (!state.pendingJoins.delete(item.ref)) state.pendingLeaves.set(item.ref, item);
  }

  private flushWatchers(state: TopicState): void {
    state.flushTimer = undefined;
    const before = state.keysBefore ?? new Set<string>();
    state.keysBefore = undefined;
    const joins = [...state.pendingJoins.values()];
    const leaves = [...state.pendingLeaves.values()];
    state.pendingJoins.clear();
    state.pendingLeaves.clear();
    if (joins.length === 0 && leaves.length === 0) return;
    const topic = state.topic;
    const now = keySet(state);
    const diff: PresenceDiff = {
      joins: groupByKey(joins),
      leaves: groupByKey(leaves),
      joined: [...now].filter(k => !before.has(k)),
      left: [...before].filter(k => !now.has(k))
    };
    for (const listener of [...state.watchers]) {
      try {
        listener(diff, topic);
      } catch (error) {
        console.error(`Presence: error in a listener for '${topic}':`, error);
      }
    }
  }
}

// ===== Helpers =====

function positive(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function checkName(what: string, value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_NAME_LENGTH) {
    throw new PresenceError(`Presence ${what} must be a string of 1-${MAX_NAME_LENGTH} characters`);
  }
}

function cmp(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function keySet(state: TopicState): Set<string> {
  const keys = new Set<string>();
  for (const items of state.nodes.values()) for (const item of items.values()) keys.add(item.key);
  return keys;
}

function toMeta(item: Item): PresenceMeta<Meta> {
  return { ...item.meta, presenceRef: item.ref, onlineAt: item.at };
}

function groupByKey(items: Item[]): PresenceEntry[] {
  const byKey = new Map<string, PresenceMeta<Meta>[]>();
  for (const item of items.sort((a, b) => a.at - b.at || cmp(a.ref, b.ref))) {
    let metas = byKey.get(item.key);
    if (!metas) byKey.set(item.key, (metas = []));
    metas.push(toMeta(item));
  }
  return [...byKey].map(([key, metas]) => ({ key, metas }));
}

function toWire(item: Item): WireItem {
  return [item.ref, item.key, item.meta, item.at];
}

function fromWire(wire: WireItem): Item {
  return { ref: wire[0], key: wire[1], meta: wire[2], at: wire[3] };
}

function release(sub: Promise<Unsubscribe | undefined> | undefined): void {
  if (!sub) return;
  void sub
    .then(unsubscribe => unsubscribe?.())
    .catch(error => console.error('Presence: error unsubscribing:', error));
}

const isInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isStr = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= MAX_NAME_LENGTH;

function isWireItem(v: unknown): v is WireItem {
  return (
    Array.isArray(v) &&
    v.length === 4 &&
    isStr(v[0]) &&
    isStr(v[1]) &&
    typeof v[2] === 'object' &&
    v[2] !== null &&
    !Array.isArray(v[2]) &&
    typeof v[3] === 'number' &&
    Number.isFinite(v[3])
  );
}

/** Shape-checks a message from another node; null if it is not one. */
function parseMessage(payload: unknown): Message | null {
  if (!payload || typeof payload !== 'object') return null;
  const m = payload as Record<string, unknown>;
  if (!isStr(m.n)) return null;
  switch (m.k) {
    case 'q':
      return m as Message;
    case 'd':
      return isInt(m.seq) &&
        isInt(m.prev) &&
        Array.isArray(m.j) &&
        m.j.every(isWireItem) &&
        Array.isArray(m.l) &&
        m.l.every(isStr)
        ? (m as Message)
        : null;
    case 's':
      return isInt(m.seq) && Array.isArray(m.st) && m.st.every(isWireItem) ? (m as Message) : null;
    case 'h':
      return m.t &&
        typeof m.t === 'object' &&
        !Array.isArray(m.t) &&
        Object.values(m.t as object).every(isInt)
        ? (m as Message)
        : null;
    case 'x':
      return isInt(m.hold) ? { k: 'x', n: m.n, hold: Math.min(m.hold, MAX_HOLD_MS) } : null;
    default:
      return null;
  }
}
