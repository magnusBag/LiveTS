# Design: shared stores

Status: implemented in `packages/core/src/store.ts`; user docs in the README's "Shared stores" section.

## Problem

Several components often show the same state: a cart badge in the header and
the cart page, a counter everyone sees, a feature flag. Today each app wires
this by hand with `subscribe` + `broadcast`: it picks topic names, keeps a
copy of the value in every component, decides who loads it, and forgets
about the component that renders before the first message arrives. Stores
give this one shape.

## API

One way to do it: define a store once, `use` it in `mount()`, change it only
through its actions.

```ts
import { defineStore, LiveView, Event, html, type StoreHandle } from '@magnusbag/livets-core';

export const cart = defineStore('cart', {
  scope: 'session', // 'session' | 'user' | 'global'
  initial: { items: [] as { sku: string; qty: number }[] },
  actions: {
    add(state, sku: string) {
      return { items: [...state.items, { sku, qty: 1 }] };
    },
    clear() {
      return { items: [] };
    }
  }
});

class CartBadge extends LiveView {
  private cart!: StoreHandle<typeof cart>;
  mount() {
    this.cart = this.use(cart);
  }
  render() {
    return html`<span>${this.cart.state.items.length}</span>`;
  }
  @Event() add(e: any) {
    this.cart.actions.add(e.target.value);
  }
}
```

- `defineStore(name, { scope, initial, actions })` returns a definition. It
  holds no state; the server that renders the component does.
- `this.use(def)` returns a handle `{ state, actions }`, typed from the
  definition. `state` is read-only (deep-frozen) and always the current value.
  Calling `use` twice with the same definition returns the same handle.
- An action is a pure, synchronous reducer `(state, ...args) => newState`.
  `handle.actions.add(sku)` runs it, replaces the value, and re-renders every
  component on this node that uses the store (and, through pub/sub, on every
  other node). It returns nothing and throws if the reducer throws (the value
  is then unchanged). Async work (a database call) goes in the event handler
  before the action.
- There is no `set()`. Direct writes make every caller re-implement the same
  merge, and a reducer is what lets every node apply a change the same way.
  An app that wants a setter writes the action `set(_, v) { return v; }`.
- Values must be JSON: they are persisted and sent between nodes. A value is
  JSON round-tripped when it is set, so a `Date` becomes a string on the node
  that set it too, not only on the others.
- `server.store(def)` gives the same handle outside components, for global
  stores only (an admin route that flips a feature flag). It is async because
  the value may have to be loaded first.

### Where `use()` may be called

`use` needs the server the component is attached to and the request's scope
keys. Both are set after the constructor and before `mount()`, so field
initializers are too early. **Call `use` in `mount()`** (or later). Loading
the value may be async (a `StateStore` read); the server waits for every
store the component used during `mount()` before its first render, so
`render()` never sees a placeholder. Calling an action before the value is
loaded (only possible when `use` is called after `mount()`) throws.

## Scopes and identity

| scope     | one value per                    | identity comes from                                       |
| --------- | -------------------------------- | --------------------------------------------------------- |
| `global`  | server cluster                   | nothing                                                   |
| `session` | browser session (all its tabs)   | an `HttpOnly` cookie `livets_sid` the server sets         |
| `user`    | user, across browsers and tabs   | the app's `resolveUser(c)` server option                  |

- **Session.** The server reads `livets_sid` on every page GET (including
  live navigation fetches) and mints one (128 random bits) if it is missing.
  The cookie is set only when the component used a session store during
  `mount()`, so apps that never use one get no cookie. It is `HttpOnly`,
  `SameSite=Lax`, `Path=/`, `Secure` on https, and has no expiry (a browser
  session). "Per connection" is not a separate scope: in LiveTS one page is
  one component, so the only things to share between are tabs and the next
  page, which is what a browser session is.
- **User.** What a user is belongs to the app: `new LiveTSServer({ app,
  resolveUser: c => c.get('userId') })` returns a stable id, or `undefined`
  for an anonymous request. `use()` of a user store on a component rendered
  without a user throws, so the page shows the error instead of silently
  sharing one anonymous value.
- **The ids never reach the page.** A component's join token carries the
  scope keys so it can be recovered (below), and join tokens are readable by
  page scripts. So the token holds `HMAC(secret, "session:" + sid)` and
  `HMAC(secret, "user:" + id)`, not the raw cookie or user id. The token is
  signed, so a client cannot swap in someone else's key.

## Re-rendering

Each node keeps one entry per store key (`name`, `name:s:<key>`,
`name:u:<key>`) with the value and the set of components using it. When the
value changes the entry asks each of them for a render. This is the same
path as `setState` from a timer: batched per microtask, serialized with
events, skipped while the client is disconnected (the rejoin re-renders).
The component whose event ran the action is re-rendered by that event, as
with `setState`.

## Several nodes: consistency

**Last writer wins, per store key, with a version.**

- Every value carries `(version, nodeId)`. An action on a node runs against
  that node's current value, sets `version + 1`, applies it locally at once,
  writes it through to the `StateStore` (if any) and publishes the whole new
  value on `livets:store:<key>`.
- A node receiving a value keeps it if its `(version, nodeId)` is greater than
  the one it holds (compared as a pair), and ignores it otherwise. Its own
  messages are ignored.
- So nodes converge on the same value once messages are delivered, and the
  value never moves backwards on a node.
- **What it does not give:** two actions that run on *different* nodes
  against the same version, before either sees the other, both produce
  version `n + 1`; one of them wins and the other is lost. Actions on the
  same node never conflict: they run one at a time, each on the latest value.
  Pub/sub is at-most-once (`InMemoryPubSub` is exactly-once in one process),
  so a lost message leaves a node behind until the next change.

Why not the alternatives:

- *Single owner per key* (actions forwarded to one node that serializes them)
  needs owner election, failover and request/response over pub/sub. Too much
  machinery for a first version; it can be added behind the same API.
- *Replaying actions on every node* in broker order needs a total order across
  subscribers and a snapshot for nodes that join late. Not every adapter
  provides the first, and the second is LWW again.

For a global counter on several nodes this means near-simultaneous clicks on
different nodes can drop an increment. Values that must not lose updates
(money, stock) belong in a database; a store shows them.

## Persistence

With a `stateStore` server option, every change is written through
(`livets:store:<key>`, JSON `{ v, n, s }`), in order per key. Session and user
entries expire after `stateTtlMs`; global entries do not expire. When a node
first uses a key it subscribes to pub/sub, then reads the store, and keeps
the highest version of the two, so a change made during the load is not lost.
Without a `stateStore`, values live in memory only and start from `initial`
after a restart.

## Cleanup

A component releases its stores when it unmounts. An entry nobody on the node
uses is dropped after `storeIdleMs` (default 30 minutes), which unsubscribes
its pub/sub topic; with a `stateStore` the value is read again on the next
use. Global entries are never dropped (there is one per definition). The idle
delay is what keeps a session cart alive between a full page load's unmount
of the old page and the mount of the next one when there is no `stateStore`.

## Recovery after a restart

A component re-mounted from its join token (restart, another node) gets the
scope keys from the token, so `use()` finds the same session or user store
without a request. The value comes from the `StateStore`, or from `initial`
without one. Stores need no `static persist`; they are separate from the
component's own persisted state.

## Not in this version

- A session id supplied by the app instead of the cookie.
- Store-level access control: the store key is the access control (a user
  store is only reachable with a token signed for that user).
- Partial updates on the wire: the whole value is sent and written. Keep
  stores small.
