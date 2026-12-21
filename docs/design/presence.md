# Presence

Status: implemented in `packages/core/src/presence.ts` (this note came first).

Presence answers "who is here right now" for a topic (a chat room, a
document, a board), with metadata per connection, and keeps that answer
correct across tabs, disconnects, deploys and several server nodes. It is
built on the existing `PubSubAdapter`, so it works with the in-memory default
in one process and with any shared broker (Redis, NATS, ...) across nodes.

## API

On a component:

```ts
interface UserMeta { name: string; status: 'online' | 'away' }

class Room extends LiveView {
  mount() {
    // Tracked from the first join of a browser, not during the HTTP render.
    this.track<UserMeta>(`room:${this.props.room}`, this.props.user, {
      name: this.props.name,
      status: 'online'
    });
  }

  render() {
    const online = this.presence<UserMeta>(`room:${this.props.room}`);
    // [{ key: 'u1', metas: [{ name, status, presenceRef, onlineAt }, ...] }, ...]
    return html`<ul>${online.map(p => html`<li>${p.metas[0].name} (${p.metas.length} tabs)</li>`)}</ul>`;
  }

  // Optional: called once per coalesced batch, before the re-render.
  onPresenceDiff(topic: string, diff: PresenceDiff<UserMeta>) {
    if (diff.joined.length) this.setState({ lastJoined: diff.joined.at(-1) });
  }

  @Event() away() {
    this.track(`room:${this.props.room}`, this.props.user, { name: this.props.name, status: 'away' });
  }
}
```

- `track(topic, key, meta)`: this component is present in `topic` under
  `key` with `meta`. Calling it again for the same topic replaces key/meta
  (an update: one leave plus one join in the diff). `untrack(topic)` stops it.
  A component has at most one presence per topic.
- `presence(topic)`: the current list, `PresenceEntry<M>[]`, one entry per
  key (`{ key, metas }`), ordered by when the key first came online. Each
  meta is the tracked object plus `presenceRef` (unique per tracked
  connection) and `onlineAt` (ms epoch on the tracking node).
- Any of `track`, `untrack` or `presence` on a topic makes the component a
  watcher of it: it re-renders when that topic's presence changes, and
  `onPresenceDiff(topic, diff)` is called first, if defined.
- `PresenceDiff<M>`: `joins` / `leaves` (entries with only the metas that
  joined or left), plus `joined` / `left`: keys that went from no metas to
  some, or from some to none. `joined`/`left` is what "X came online" UIs
  want; `joins`/`leaves` is the Phoenix-style detail.
- Outside components: `server.getPresence()` returns the tracker with
  `list(topic)`, `track(topic, key, meta) → ref`, `untrack(ref)` and
  `watch(topic, listener) → stop`, e.g. for an HTTP status route.

Why track from the first join, not from `mount()`: the HTTP render mounts the
component before any browser is connected (crawlers, prefetches, a page that
never loads JS). Like Phoenix's `connected?(socket)` guard, an intent recorded
in `mount()` is applied when a client first joins. A recovered component
(restart, other node) mounts and joins right away, so it is tracked again.

## Multiple tabs per user

Each tab is its own component, so it tracks its own meta (own
`presenceRef`) under the same key. `presence()` groups them: one entry with
several metas. The key is "online" while it has at least one meta, so closing
one of two tabs produces a meta-level leave but no key-level `left`.

## Cleanup

Presence is owned by the component, and released wherever the component's
other resources are (`_disposeResources`):

- **Unmount / navigation away** (`["l", id]`): released immediately.
- **Tab closed**: the client now sends `["l", id]` for its components on
  `pagehide` (not when the page goes into the back/forward cache), so the
  server unmounts at once and the leave is immediate. If that frame is lost,
  the socket close starts the normal reconnect grace (`reconnectGraceMs`,
  10 s default) and the reap releases it.
- **Network blip**: the component survives the grace period and keeps its
  presence. A reconnect within the grace causes no leave/join flap.
- **Handler or render crash**: errors in handlers are caught per component;
  a component that is destroyed for any reason goes through the same
  disposal, so presence never outlives the component.
- **Node crash**: see below; other nodes expire the dead node's entries.

## Multi-node model: per-node ownership, diffs + heartbeat/TTL

Choice: every entry is owned by the node that tracked it, and only that node
ever changes it. A node's view of a topic is the union of each node's
entries. Nodes replicate with ordered diffs per topic plus full-state sync on
demand, and detect dead nodes with heartbeats and a TTL.

Why not a full CRDT (Phoenix's ORSWOT with vector clocks)? A CRDT solves
concurrent writes to the same data from several replicas. Here there are
none: a ref is created, updated and removed by one node only, so
"last-writer-wins per owner" with a per-owner sequence number is already
conflict-free, and much smaller to implement and reason about. What Phoenix
does need, and we keep, is (a) delta replication, (b) a way to repair missed
deltas, and (c) failure detection. Why not only heartbeats carrying the full
state? Cost grows with state size times heartbeat rate; diffs are
proportional to change.

Channels on the `PubSubAdapter` (names are reserved):

- `livets:presence` (global): heartbeats and node-down notices.
- `livets:presence:t:<topic>`: diffs, sync requests and sync states for one
  topic. A node subscribes only to topics it has an interest in (a local
  tracker or watcher), so nodes do not receive presence for rooms nobody on
  them looks at.

Messages (all JSON, all carry the sender's random `node` id; a node ignores
its own):

| kind | channel | body | meaning |
| ---- | ------- | ---- | ------- |
| `d` | topic | `seq, prev, joins: [ref, key, meta, onlineAt][], leaves: ref[]` | my entries in this topic changed |
| `q` | topic | | please send your state for this topic |
| `s` | topic | `seq, state: [ref, key, meta, onlineAt][]` | all my entries in this topic, as of `seq` |
| `h` | global | `topics: {topic: seq}` | I am alive; my latest seq per topic where I have entries |
| `x` | global | `holdMs` | I am shutting down; keep my entries `holdMs`, then drop them |

`seq` is a counter per node; `prev` is the seq of the node's previous diff
for the same topic. A receiver applies a diff when `prev` equals the last seq
it holds for (node, topic); ignores it when `seq` is not newer (duplicate);
otherwise it has missed something and sends `q`. Every node with entries in
the topic answers `q` with `s` (debounced per topic), which replaces that
node's entries. A node that first gains interest in a topic sends `q` to get
the current state. Heartbeats repair silent loss: a seq newer than what the
receiver holds triggers `q`, and entries held for a node whose heartbeat no
longer lists the topic are dropped.

Failure detection: each node heartbeats every `heartbeatMs` (default 5 s)
while it has entries. A receiver drops every entry of a node not heard from
within `ttlMs` (default 3 heartbeats, 15 s). When a node crashes, its
clients reconnect to another node within the reconnect window and are
tracked there; the key stays online throughout because the crashed node's
metas are still held until the TTL, so viewers see no flap, only one
meta-level replace once the TTL passes.

## Drain and restart

`drain()` publishes `x` with `holdMs = reconnectWindowMs + reconnectGraceMs`
(configurable as `presence.handoffMs`) and from then on the node publishes no
more diffs: when `close()` unmounts its components, nothing leaves on the
wire. Other nodes keep the draining node's entries for `holdMs`; its clients
reconnect (with jitter inside the reconnect window) to the remaining nodes,
which track them again under the same keys. When the hold expires the old
metas drop; keys whose users came back stay online. Users that did not come
back go offline after the hold, which is the expected outcome.

`close()` without drain publishes `x` with `holdMs: 0`: no recovery is
expected, so the entries leave at once.

A single-node restart has no other node to keep state: the new process
starts empty and rebuilds as clients re-join (all within the reconnect
window). Views re-render whole on rejoin, so nobody sees individual leaves.

## Coalescing

All changes to a topic (local tracks, remote diffs, expiries) are buffered
and flushed after `batchMs` (default 50 ms): watchers get one
`onPresenceDiff` and one re-render per topic per window, however many joins
arrived. A meta that joins and leaves within one window cancels out.
Outgoing diffs are batched the same way, so 100 local joins in a burst are one
`d` message. Rendering itself is further coalesced by the server's existing
per-component render batching.

## Limits

Presence state is held in memory on every interested node and replicated as
pub/sub messages, so it is bounded:

| option | default | why |
| ------ | ------- | --- |
| `maxMetaBytes` | 1024 (JSON) | meta is replicated to every interested node and rendered; keep it to names/status, not documents |
| `maxEntriesPerTopic` | 2000 per node | bounds memory and the size of one `s` sync message (≈ entries × meta size) |
| key / topic length | 256 chars | keys are user ids, topics are room names |

An invalid topic or key, or an oversized meta, makes `track` throw (a
programming error the developer should see). Past `maxEntriesPerTopic` the new
entry is refused with a logged error; the component still works, it is just
not listed. Messages from other nodes that fail
shape validation are dropped and logged once per node.
