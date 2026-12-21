# State and server push

State lives on the server, in the component instance. `setState` merges
changes, and the server re-renders and patches the page. This works the same
from an event handler, a timer, a pub/sub message or an async callback.

## Minimal correct example

```ts
import { LiveView, Event, html } from '@magnusbag/livets-core';

export class Clock extends LiveView {
  mount() {
    this.setState({ now: new Date().toISOString(), running: true });
    // Owned by the component: cleared automatically when it goes away
    this.setInterval(() => {
      if (this.state.running) this.setState({ now: new Date().toISOString() });
    }, 1000);
  }

  render() {
    return html`<div>
      <time>${this.state.now}</time>
      <button ts-on:click="toggle">${this.state.running ? 'Pause' : 'Resume'}</button>
    </div>`;
  }

  @Event() toggle() {
    this.setState({ running: !this.state.running });
  }
}
```

## `setState`

- `this.setState(partial)` shallow-merges into `this.state`. Replace arrays
  and objects instead of mutating them: `[...list, item]`.
- `this.getState()` returns a frozen copy.
- Typing: declare a field initializer, e.g.
  `protected state: MyState = { count: 0 };`.

## Server push (`setState` outside an event)

- Batched: several `setState` calls in a row give one render and one patch.
- Serialized: server-initiated renders run on the same per-component queue
  as client events, never in the middle of a handler. A `setState` inside a
  handler (also after an `await`) is covered by that event's own render.
- Before the browser joins, `setState` only updates state; the join sends
  what changed since the page was loaded.
- While disconnected (within `reconnectGraceMs`, default 10 s), timers and
  subscriptions keep running and pushes are skipped. On re-join the server
  replaces the component root with the current HTML.

## Timers

| Method                     | Description                                       |
| -------------------------- | ------------------------------------------------- |
| `this.setInterval(fn, ms)` | like the global, owned by the component           |
| `this.setTimeout(fn, ms)`  | like the global, owned by the component           |
| `this.clearTimer(handle)`  | cancels either kind                               |

They are cleared on unmount: when nobody joined the component in time
(`joinTimeoutMs`, default 30 s), after the reconnect grace period, on
`server.close()`, and when `mount()` throws. Errors in callbacks are caught
and logged; an interval keeps running.

## Async work

```ts
@Event() async load() {
  this.setState({ loading: true });
  const rows = await db.query('…');
  this.setState({ rows, loading: false });
}
```

The `loading: true` state is not sent separately: the event's render after the
handler returns covers it. For in-flight feedback, use `ts-loading` /
`ts-disable-with` (see `loading-states.md`), or start the slow work without
awaiting it and `setState` when it finishes (that becomes a server push).

## Lifecycle hooks

`updated()` runs after each `setState` once mounted. `unmount()` runs when the
component goes away; managed timers and subscriptions are already cleaned up
for you.

## Common wrong guesses

| Wrong                                          | Right                                       |
| ---------------------------------------------- | ------------------------------------------- |
| `this.state.count++` / `this.state.list.push()` | `this.setState({ count: this.state.count + 1 })` |
| global `setInterval` in `mount()`              | `this.setInterval` (no leak after close)    |
| `this.forceUpdate()`, `this.render()` to refresh | `setState` triggers the render            |
| `assign(socket, …)`, `useState`, stores, signals | `this.setState`                           |
| polling the server from the browser            | push with `setState` from a timer/pub/sub   |
| putting functions, sockets or class instances in state you persist | JSON-safe values only |
