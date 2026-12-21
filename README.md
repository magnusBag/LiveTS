# LiveTS

> Real-time server-rendered web applications with TypeScript and Rust

LiveTS is a modern framework for building real-time, server-rendered web applications. Inspired by Phoenix LiveView and Blazor Server, it combines the productivity of TypeScript with the performance of Rust.

[![CI](https://github.com/magnusbag/livets/workflows/CI/badge.svg)](https://github.com/magnusbag/livets/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@magnusbag/livets-core)](https://img.shields.io/npm/v/@magnusbag/livets-core)

## Features

- 🚀 **Real-time updates**: DOM patches over WebSockets, from user events, timers or pub/sub between users
- ⚡ **High performance**: Rust tree differ and WebSocket broker ([benchmarks](bench/RESULTS.md))
- 🎯 **TypeScript-first**: full type safety, `html` templates that escape by default
- 🔒 **Secure by default**: signed join tokens, allowlisted event handlers, one connection per component
- 🧩 **JS interop**: client hooks and `ts-update="ignore"` for charts, maps and pickers
- 🧭 **Live navigation**: `ts-nav` links swap views over the open socket
- ⏳ **Loading states and uploads**: `ts-loading`, `ts-disable-with`, streamed file uploads
- ♻️ **Deploy-safe**: clients recover after restarts or on another node, with optional persisted state
- 🛡️ **Rate limits and metrics**: per-connection limits in the Rust broker, per-handler and per-IP limits, Prometheus and OpenTelemetry hooks
- 🎨 **Framework agnostic**: works with any CSS framework (Tailwind, Bootstrap, etc.)

## Quick Start

### Installation

```bash
npm install @magnusbag/livets-core @magnusbag/livets-client @magnusbag/livets-rust-core
```

### Basic Counter Example

```typescript
// counter-component.ts
import { LiveView, Event, html } from '@magnusbag/livets-core';

export class CounterComponent extends LiveView {
  mount() {
    this.setState({ count: 0, step: 1 });
  }

  render() {
    const { count, step } = this.state;
    return html`
      <div class="counter">
        <h1>Count: ${count}</h1>
        <button ts-on:click="increment">+${step}</button>
        <button ts-on:click="decrement">-${step}</button>
        <input type="range" min="1" max="10" value="${step}" ts-on:input="setStep" />
      </div>
    `;
  }

  // Only methods marked with @Event() can be called from the browser.
  @Event() increment() {
    this.setState({ count: this.state.count + this.state.step });
  }

  @Event() decrement() {
    this.setState({ count: this.state.count - this.state.step });
  }

  @Event() setStep(payload: any) {
    const step = parseInt(payload.target.value, 10);
    if (step > 0) this.setState({ step });
  }
}
```

Decorators need `"experimentalDecorators": true` in your `tsconfig.json` (TC39 standard decorators also work).

```typescript
// server.ts
import { Hono } from 'hono';
import { LiveTSServer } from '@magnusbag/livets-core';
import { CounterComponent } from './counter-component';
import { serve } from '@hono/node-server';

// Create your own Hono app
const app = new Hono();
// Create LiveTSServer with your Hono app
const server = new LiveTSServer({ app });

// Add your custom routes
app.get('/api/status', c => {
  return c.json({ status: 'ok', framework: 'LiveTS', example: 'simple' });
});

// Register LiveTS components
server.registerComponent('/', CounterComponent);

// Start the Hono server
serve({
  fetch: app.fetch,
  port: 3000,
  hostname: 'localhost'
});

console.log('🚀 Simple counter running on http://localhost:3000');
```

## Architecture

- **TypeScript layer** (`@magnusbag/livets-core`): components, state, routing on Hono, the event queue per component, pub/sub and recovery.
- **Rust core** (`@magnusbag/livets-rust-core`, napi-rs): the WebSocket broker, frame parsing, the HTML cache and the HTML tree differ.
- **Client connector** (`@magnusbag/livets-client`): a small browser script that joins components, sends events and applies patches, plus hooks, navigation, loading states and uploads.

### How an event flows

```mermaid
sequenceDiagram
    participant Browser as Browser + connector
    participant Broker as WebSocket broker (Rust)
    participant Server as LiveTSServer (TS)
    participant Component as Your LiveView
    participant Differ as Differ (Rust)

    Browser->>Broker: ["e", id, "increment", "", false, "button", 7]
    Broker->>Server: frame (parsed in Rust)
    Server->>Server: joined on this connection? allowlisted handler?
    Server->>Component: handleEvent() on the component's queue
    Component->>Server: render() → new HTML
    Server->>Differ: diff(old HTML, new HTML)
    Differ->>Server: ["p", id, [["t", "1.0", "1"]]]
    Server->>Broker: patch frame + ref 7
    Broker->>Browser: applies patches, clears loading state
```

Server-initiated updates (timers, pub/sub) take the same path from
`render()` on, through the same per-component queue.

### Wire protocol (v2)

Every WebSocket frame is a JSON array. You only need this when debugging in the
browser's network tab; `packages/core/src/protocol.ts` is the reference.

| Direction       | Frame                                         | Meaning                                             |
| --------------- | --------------------------------------------- | --------------------------------------------------- |
| client → server | `["j", id, token]`                            | join a rendered component (signed token)            |
| client → server | `["e", id, event, value, checked, tag, ref?]` | DOM event; `ref` drives loading states              |
| client → server | `["h", id, event, payload]`                   | event from a client hook                            |
| client → server | `["l", id]`                                   | leave (navigated away)                              |
| client → server | `["p"]`                                       | ping                                                |
| server → client | `["p", id, patches, ref?]`                    | patches, with the ref of the event that caused them |
| server → client | `["a", id, ref]`                              | event done, nothing to patch                        |
| server → client | `["h", id, event, payload]`                   | push to client hooks                                |
| server → client | `["n", {to, kind, replace?}]`                 | navigate (`live` or `full`)                         |
| server → client | `["d", reconnectWindowMs]`                    | server draining: reconnect, no reload               |
| server → client | `["r"]`                                       | reload (component unknown and not recoverable)      |
| server → client | `["t", {scope, retryAfterMs, ...}]`           | rate limited: a frame was dropped                   |

A patch is `[op, target, ...args]`, where `target` is the path of element-child
indices from the component root (`""` is the root): `t` text, `a` set
attribute, `r` remove attribute, `h` innerHTML, `e` replace element,
`i` `[parent, index, html]` insert, `x` remove, `m` `[parent, from, to]` move.

## Key Concepts

### Components

LiveTS components are TypeScript classes that extend `LiveView`:

```typescript
export class MyComponent extends LiveView {
  mount() {
    /* initialize state with this.setState(...) */
  }
  render(): string {
    return html`...`;
  }

  // Event handlers callable from the browser
  @Event() handleClick() {
    /* ... */
  }
  @Event('input') handleInput(payload: any) {
    /* payload.target.value, payload.target.checked, ... */
  }
}
```

Handlers can also be listed in `static events = ['handleClick']` or registered with `this.on(name, fn)`. Any other method, including everything on `LiveView` itself and names starting with `_`, is refused.

### Templates

`render()` returns HTML built with the `html` tagged template. Interpolated values are escaped by default:

```typescript
import { html, raw, classNames } from '@magnusbag/livets-core';

render(): string {
  const { todos, isAdmin, title } = this.state;
  return html`
    <section class="${classNames('todos', { empty: todos.length === 0 })}">
      <h2 title="${title}">${title}</h2>
      <ul>
        ${todos.map(t => html`<li>${t.text}</li>`)}
      </ul>
      ${isAdmin && html`<button ts-on:click="clear">Clear</button>`}
      ${raw(trustedMarkup)}
    </section>
  `;
}
```

Interpolation rules:

| Value                                       | Renders as                                          |
| ------------------------------------------- | --------------------------------------------------- |
| string, number (incl. `0`), other objects   | stringified and HTML-escaped (`& < > " '`)          |
| nested `html` template result or `raw(...)` | inserted as-is                                      |
| array                                       | each item rendered by these rules, joined with `''` |
| `null`, `undefined`, `false`, `true`        | `''` (so ``${cond && html`...`}`` works)            |

Escaping makes values safe in text and quoted attributes. It does not make them safe inside `<script>`/`<style>`, unquoted attributes or URL attributes such as `href` (`javascript:` URLs are not filtered). Only pass HTML you control to `raw()`.

`html` returns an `Html` value: typed as a branded `string`, but at runtime a `String` object (`SafeHtml`) so nested templates can be recognised. It works with string methods, template literals and concatenation; use `String(value)` if you need a primitive (for `typeof` or `===` checks). `isSafeHtml(value)` tells you whether a value is trusted HTML. `escapeHtml(value)` is exported for manual use.

`classNames` accepts strings, `{ className: condition }` objects and nested arrays, and skips falsy values.

### State Management

- Components manage their own state with `setState()`
- After each client event the server re-renders the component, diffs it against the previous render in Rust and sends only the DOM patches
- `setState` outside a client event (a timer, a pub/sub message, an async callback) also re-renders and pushes patches; see [Server-initiated updates](#server-initiated-updates)

### Event Handling

Use `ts-on:` attributes to bind events:

```html
<button ts-on:click="handleClick">Click me</button>
<input ts-on:input="handleInput" />
<form ts-on:submit="handleSubmit">...</form>
<a href="/x" ts-on:click.prevent="open">Open</a>
```

Supported events: `click`, `input`, `change`, `submit`. `submit` always prevents the default; other events only with `.prevent`. `.stop` stops propagation and `.once` fires once.

### Server-initiated updates

A component can change without any user input: from a timer, a message from
another user, or the result of an async call. Calling `setState` is enough.
The server re-renders the component and pushes the patches over the
component's WebSocket.

```typescript
import { LiveView, Event, html } from '@magnusbag/livets-core';

export class Clock extends LiveView {
  mount() {
    this.setState({ now: new Date().toISOString() });
    // Cleared automatically when the component goes away
    this.setInterval(() => this.setState({ now: new Date().toISOString() }), 1000);
  }
  render() {
    return html`<time>${this.state.now}</time>`;
  }
}

export class Chat extends LiveView {
  mount() {
    this.setState({ messages: [], draft: '' });
    // Unsubscribed automatically when the component goes away
    this.subscribe('chat:lobby', message => {
      this.setState({ messages: [...this.state.messages, message] });
    });
  }
  render() {
    return html`<ul>
        ${this.state.messages.map((m: string) => html`<li>${m}</li>`)}
      </ul>
      <input value="${this.state.draft}" ts-on:input="draft" />
      <button ts-on:click="send">Send</button>`;
  }
  @Event() draft(e: any) {
    this.setState({ draft: e.target.value });
  }
  @Event() async send() {
    // Every subscriber gets it, this component included
    await this.broadcast('chat:lobby', this.state.draft);
    this.setState({ draft: '' });
  }
}
```

How it behaves:

- **Batched.** Several `setState` calls in a row produce one render and one
  patch frame (batched per microtask, and coalesced until the render starts).
- **Serialized with events.** Server-initiated renders run on the same
  per-component queue as client events, so they never interleave with an
  event handler. A `setState` inside an event handler (also after an `await`)
  causes no extra push: that event's own render covers it.
- **Before the client joins**, `setState` only updates state. When the page's
  WebSocket joins the component, the server diffs against the HTML the page
  was loaded with and sends what changed.
- **While disconnected** (within `reconnectGraceMs`), timers and
  subscriptions keep running and pushes are skipped. When the client
  re-joins, the server replaces the whole component root with the current
  HTML, because patches sent just before the drop may never have arrived.
- **Cleanup.** Timers and subscriptions belong to the component. They are
  cleared on unmount: when the server reaps a component nobody joined, after
  the reconnect grace period, on `server.close()`, and when `mount()` throws.
  Calls on a component that is already gone are ignored.
- **Errors** thrown (or rejected) by timer callbacks and subscription
  handlers are caught and logged; they never crash the server, and an
  interval keeps running.

#### Timers

| Method                     | Description                                                    |
| -------------------------- | -------------------------------------------------------------- |
| `this.setInterval(fn, ms)` | Like the global, but owned by the component. Returns a handle. |
| `this.setTimeout(fn, ms)`  | Like the global, but owned by the component. Returns a handle. |
| `this.clearTimer(handle)`  | Cancels either kind early.                                     |

Use these instead of the global `setInterval` / `setTimeout`, which keep
running (and keep the component in memory) after the page is closed.

#### Pub/sub

| API                                | Description                                                             |
| ---------------------------------- | ----------------------------------------------------------------------- |
| `this.subscribe(topic, handler)`   | `handler(payload, topic)` for every message; returns an unsubscribe fn. |
| `this.broadcast(topic, payload)`   | Publish to every subscriber. Returns a promise that never rejects.      |
| `server.broadcast(topic, payload)` | The same from outside components, e.g. an HTTP route.                   |
| `server.subscribe(topic, handler)` | Subscribe outside components; returns the unsubscribe fn.               |

```typescript
app.post('/api/announce', async c => {
  await server.broadcast('chat:lobby', (await c.req.json()).text);
  return c.json({ ok: true });
});
```

Delivery goes through a `PubSubAdapter`, set with the `pubsub` server option.
The default, `InMemoryPubSub`, delivers within one process, asynchronously (a
microtask after `publish`), and isolates handler errors.

```typescript
interface PubSubAdapter {
  publish(topic: string, payload: unknown): void | Promise<void>;
  subscribe(
    topic: string,
    handler: (payload: unknown, topic: string) => void | Promise<void>
  ): Unsubscribe | Promise<Unsubscribe>; // Unsubscribe = () => void | Promise<void>
}
```

#### Several server nodes

`InMemoryPubSub` only reaches components in the same process. Behind a load
balancer, give every node an adapter backed by a shared broker, so a
broadcast on one node reaches subscribers on all of them. A sketch using
Redis with [`ioredis`](https://github.com/redis/ioredis) (not a LiveTS
dependency):

```typescript
import Redis from 'ioredis';
import { InMemoryPubSub, type PubSubAdapter } from '@magnusbag/livets-core';

export function redisPubSub(url: string): PubSubAdapter {
  const pub = new Redis(url);
  const sub = new Redis(url); // a subscribing connection can't publish
  const local = new InMemoryPubSub(); // fans out to this node's components
  const counts = new Map<string, number>();

  sub.on('message', (topic: string, raw: string) => local.publish(topic, JSON.parse(raw)));

  return {
    async publish(topic, payload) {
      await pub.publish(topic, JSON.stringify(payload));
    },
    async subscribe(topic, handler) {
      const off = local.subscribe(topic, handler);
      const n = (counts.get(topic) ?? 0) + 1;
      counts.set(topic, n);
      if (n === 1) await sub.subscribe(topic); // one Redis subscription per topic per node
      return async () => {
        off();
        const left = (counts.get(topic) ?? 1) - 1;
        if (left > 0) return void counts.set(topic, left);
        counts.delete(topic);
        await sub.unsubscribe(topic);
      };
    }
  };
}

new LiveTSServer({ app, pubsub: redisPubSub(process.env.REDIS_URL!) });
```

Notes for several nodes:

- Payloads cross the network, so keep them JSON-serializable.
- Publishing goes through Redis and back, so the sender's own components get
  the message like everyone else's (the in-memory adapter behaves the same).
- Each component still lives on the node that rendered it, and its WebSocket
  must reach that node: use sticky sessions, and share `secret` between nodes
  if a join may land elsewhere. Pub/sub only connects components to each
  other, it doesn't move them.
- Timers are per component and per node; a job that should run once
  cluster-wide belongs outside LiveTS, publishing its result with
  `server.broadcast`.

`server.getStats()` reports `timers` and `subscriptions` held by live
components, which is handy for spotting leaks.

### Client hooks (JS interop)

Hooks attach small JS widgets (charts, date pickers, maps) to server-rendered elements without the differ wiping them. A full example is `examples/counter/src/fixtures/hooks-component.ts` (route `/fixtures/hooks`).

**1. Render a hooked element.** Give it `ts-hook="Name"` and a stable `id` or `ts-key`, so the differ keeps matching it to the same DOM node across renders instead of replacing it. If the widget builds its own DOM inside the element, also add `ts-update="ignore"`:

```ts
render() {
  return html`<div>
    <h2>Visitors: ${this.state.total}</h2>
    <div id="chart" ts-hook="Chart" ts-update="ignore" data-unit="${this.state.unit}"></div>
    <button ts-on:click="refresh">Refresh</button>
  </div>`;
}
```

**2. Register the hook in the browser.** Add it to `window.LiveTS.hooks`. Use this pattern, which works whether your script runs before or after the connector:

```js
// public/hooks.js
window.LiveTS = window.LiveTS || {};
window.LiveTS.hooks = window.LiveTS.hooks || {};
window.LiveTS.hooks.Chart = {
  mounted() {
    this.chart = drawChart(this.el); // `this` is per element; store state on it
    this.handleEvent('points', ({ values }) => this.chart.add(values));
    this.el.addEventListener('pick', e => this.pushEvent('picked', { id: e.detail }));
  },
  updated() { this.chart.setUnit(this.el.dataset.unit); },
  destroyed() { this.chart.dispose(); },
  disconnected() { this.chart.setStale(true); },
  reconnected() { this.chart.setStale(false); }
};
```

Load it with `RenderOptions.scripts`. Those scripts run after the connector:

```ts
server.registerComponent('/stats', StatsView, { scripts: ['/hooks.js'] });
```

You can also define hooks in an inline script before the connector, or register one later (for example from an `async` script). Hooks registered after page load mount immediately on matching elements. Don't replace `window.LiveTS` itself after the connector has loaded, because it also holds the connector's exports.

**Inside a callback, `this` has:**

| member                     |                                                                                                                                                                                                                                                                                            |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `el`                       | the element with `ts-hook`                                                                                                                                                                                                                                                                 |
| `componentId`              | id of the owning LiveView                                                                                                                                                                                                                                                                  |
| `pushEvent(name, payload)` | sends `["h", componentId, name, payload]` to the server; `payload` is any JSON value (default `{}`). Frames over 60 KiB are dropped with a console error, because the broker caps messages at 64 KiB. Frames sent while disconnected are queued (up to 100) and flushed after the re-join. |
| `handleEvent(name, cb)`    | calls `cb(payload)` for each server push `name`; returns an unsubscribe function                                                                                                                                                                                                           |

`this` also inherits from your hook object, so its helper methods are available as `this.helper()`.

**Lifecycle:**

| callback                       | called when                                                                                                                                                                                                             |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mounted`                      | on page load, when the hook is registered later, and when a patch inserts or replaces an element with `ts-hook`                                                                                                         |
| `updated`                      | after a batch of patches touched the element itself (for example an attribute) or anything in its subtree. It is not called for the ignored children of a `ts-update="ignore"` region, because those are never patched. |
| `destroyed`                    | the element was removed or replaced by a patch, or its `ts-hook` value changed                                                                                                                                          |
| `disconnected` / `reconnected` | the WebSocket dropped, or reconnected and re-joined                                                                                                                                                                     |

**Server → hook.** `this.pushEvent(name, payload)` in a LiveView sends `["h", componentId, name, payload]` to the connection that joined the component. Use it to feed data to a widget without re-rendering it. A push made inside an event handler is delivered after that event's patch frame, so hooks that the patch inserted already receive it. A push from a timer or pub/sub handler is delivered after any render that the same callback requested with `setState`. A push for a component that is not currently joined is **dropped**. This covers pushes during `mount()`, before the first join, and while the client is reconnecting. Render initial data into the HTML (for example as `data-*` attributes) instead.

```ts
@Event()
refresh() {
  this.setState({ total: this.state.total + 1 });
  this.pushEvent('points', { values: [1, 2, 3] });
}
```

**Hook → server.** `this.pushEvent(name, payload)` in a hook goes through the same checks as a `ts-on:` event:

- the connection must have joined the component;
- `name` must be an allowlisted handler (`@Event()`, `static events` or `this.on()`);
- it runs in the component's event queue, and is followed by a re-render and patch.

The handler receives the hook's payload as-is (a `null` payload arrives as `{}`). Validate it, because it is client input:

```ts
@Event()
picked(payload: unknown) {
  const id = typeof (payload as { id?: unknown })?.id === 'string' ? (payload as { id: string }).id : null;
  if (id) this.setState({ selected: id });
}
```

**Ignore regions.** With `ts-update="ignore"`, the server's differ never emits a patch for the element's children, and the client also skips any patch that would change them. The element's own attributes _are_ still patched, and they are a good channel for passing small values to `updated()`. Sibling paths are unaffected. In three cases the region is re-created from the new render:

- it gains or loses `ts-update="ignore"`;
- its tag changes;
- an ancestor is replaced whole. This happens with a tag change, with a text change in an ancestor that mixes text and elements, or when no children match. Keep the region inside a stable keyed parent.

Without the native Rust engine, the server falls back to replacing the whole component, which also re-creates hooks.

### Navigation

Mark a link with `ts-nav` to follow it without a full page reload:

```html
<a href="/items" ts-nav>All items</a>
```

On a plain left click the client fetches the page with the `X-LiveTS-Nav: 1` header. The route answers with a small JSON payload (`{ livets: 1, title, html, styles, scripts }`) instead of the full layout; the component is mounted and gets its join token exactly as for a normal GET. The client then:

1. sends `["l", id]` for each component on the old page, so the server unmounts it at once instead of waiting for the join timeout;
2. calls `destroyed` on client hooks in the old content, then replaces the content of the layout's `[data-livets-root]` element with the new markup;
3. sets `document.title` and calls `history.pushState`;
4. joins the new component(s) on the WebSocket that is already open, then calls `mounted` on hooks in the new content;
5. scrolls to the top, or to the element named by the URL's `#hash`.

Back and forward (`popstate`) work the same way without pushing history, and going back restores the scroll position. While the fetch runs, `<html>` has the class `ts-loading`.

Clicks with a modifier key or a button other than the left one, links with a `target` (other than `_self`) or `download`, links to another origin and same-page `#hash` links are left to the browser. If the response is not a LiveTS page (an error status, a non-LiveTS route, a redirect to another origin) or the target page needs stylesheets or scripts the current page has not loaded, the client falls back to a normal page load.

From an event handler, navigate with:

```typescript
@Event() async save() {
  await db.save(this.state.item);
  this.navigate('/items'); // live, like a ts-nav link
}
@Event() logout() {
  this.redirect('/login', { replace: true }); // full page load
}
```

Both also work from a timer or pub/sub handler; the navigation is sent after the component's next render. `navigate(to)` takes a same-origin path starting with `/`; `redirect(to)` also accepts an absolute `http(s)` URL. Both take `{ replace: true }` to replace the current history entry instead of adding one, and throw on any other target. The navigation is sent as `["n", { to, kind: 'live' | 'full', replace? }]` right after the patches for the event that requested it; a handler that throws does not navigate.

### Loading states

Every event the client sends carries an incrementing `ref`, and the server
acknowledges each ref once the handler has finished, whatever the outcome
(patched, nothing changed, handler threw, event rejected). While an event is
in flight:

- the element that triggered it **and** its component root get the
  `ts-loading` class and `aria-busy="true"` (always on, no opt-in needed);
- an element with `ts-disable-with` is disabled and its text is replaced until
  the ack arrives. On a form, put it on the submit button (it is read from the
  button that submitted, falling back to the form). An empty value disables
  without changing the text.

```html
<button ts-on:click="save" ts-disable-with="Saving…">Save</button>

<form ts-on:submit="create">
  <input name="title" />
  <button type="submit" ts-disable-with="Creating…">Create</button>
</form>

<style>
  .ts-loading { opacity: 0.6; cursor: progress; }
</style>
```

Disabling is opt-in on purpose: disabling every button while its event is in
flight would swallow intentional rapid clicks (a counter's `+`) and move
keyboard focus. Add `ts-disable-with` wherever a double click or double
submit must not run the handler twice; a disabled submit button also blocks
implicit submission with Enter.

The ack's patches are applied after the element is restored, so the server's
render always wins (an element the patch replaced has nothing to restore).
Everything in flight is cleared if the WebSocket drops.

For `ts-on:input`, `ts-debounce="300"` sends one event after the user stops
typing for 300 ms, and `ts-throttle="300"` sends at most one event per 300 ms
(first and last are always sent). The value is read when the event is sent.

```html
<input ts-on:input="search" ts-debounce="300" />
```

Wire format: `["e", id, name, value, checked, tag, ref]`; the server answers
`["p", id, patches, ref]` or, when nothing changed, `["a", id, ref]`. Frames
without a ref (older clients) still work and get no ack; patch frames pushed
by the server on its own carry no ref.

### File uploads

Uploads go over HTTP, not the WebSocket (which caps messages at 64 KiB).
Declare an upload in `mount` and handle it in `handleUpload`:

```ts
import { copyFile } from 'fs/promises';
import { LiveView, html, type UploadedFile } from '@magnusbag/livets-core';

class Profile extends LiveView {
  mount() {
    this.allowUpload('avatar', {
      accept: ['.png', '.jpg', 'image/webp'], // extensions, MIME types or image/*
      maxFileSize: 5_000_000, // bytes per file (default 8 MB)
      maxEntries: 1 // files per upload (default 1)
    });
  }

  async handleUpload(name: string, files: UploadedFile[]) {
    // file: { name, size, type, path }. `path` is a temp file that is deleted
    // when this method returns: move or copy it to keep it.
    const [file] = files;
    await copyFile(file.path, `/srv/avatars/${this.getComponentId()}.img`);
    this.setState({ avatar: file.name, size: file.size });
  }

  render() {
    return html`<div>
      <input type="file" accept=".png,.jpg,.webp" ts-upload="avatar" />
      <p>${this.state.avatar ?? 'No avatar yet'}</p>
    </div>`;
  }
}
```

How it works:

- The client uploads as soon as files are selected (`change`), with
  `XMLHttpRequest` so progress is visible: while uploading the input has the
  classes `ts-loading ts-uploading`, `data-progress="0…100"` and the CSS
  variable `--ts-progress: 42%`. On success it gets
  `data-upload-status="done"`; on failure the class `ts-upload-error`,
  `data-upload-status="error"` and the server's message in
  `data-upload-error`. A bubbling `livets:upload` event fires when it ends.
- The request is `POST /livets/upload/:componentId/:name` (multipart). The
  server streams each file to a new temp directory under a server-chosen name,
  then runs `handleUpload` on the component's event queue (so it never
  overlaps an event handler), re-renders and pushes the patch over the
  WebSocket. Temp files are removed after the handler, and when the component
  is destroyed.
- Responses: `200` with `{ ok, files }`, `403` bad token or component not
  joined, `400` unknown upload / too many files / malformed body, `413` file
  too large, `415` type not accepted, `429` more than 4 uploads in progress
  for the component, `500` handler threw.

Security notes:

- **Auth**: the component's join token, sent in the `X-LiveTS-Token` header,
  and the component must currently be joined by a live WebSocket. The token is
  never read from a cookie or the form body, so a cross-site form cannot forge
  an upload (CSRF), and the custom header forces a CORS preflight that the
  server does not grant (unless your app adds a permissive CORS policy for
  `/livets/upload`). (A separate short-lived per-upload token over the
  WebSocket would add a round trip without stronger guarantees: the join token
  is already per-component, unguessable and dies with the component.)
- **Limits** are enforced while streaming: a declared `Content-Length` above
  the limit is refused up front, the body is counted as it arrives, and a file
  is cut off as soon as it passes `maxFileSize`. Nothing is buffered whole in
  memory.
- **Filenames**: the client filename is only a display string (`file.name`,
  stripped of directories, control characters and leading dots). It is never
  used to build a path.
- **Types**: `accept` checks the filename extension and the client-declared
  MIME type, both of which the client controls. Check the content (e.g. image
  magic bytes) in `handleUpload` if it matters, and never serve uploads back
  with a type taken from the client.

## Performance

Rendering happens on the server. On each event LiveTS re-renders the
component, diffs the old and new HTML in Rust (html5ever tree diff), and sends
only the changed text, attributes and nodes over a persistent WebSocket.

Measured on a Ryzen 7 5800H laptop, loopback, release build (see
[`bench/RESULTS.md`](bench/RESULTS.md); reproduce with `npm run bench`):

|                                             |                                   |
| ------------------------------------------- | --------------------------------- |
| Event round trip, counter (p50 / p99)       | 0.15 / 0.24 ms                    |
| Throughput, one Node process                | ~13,800 events/s (10–100 clients) |
| Diff, counter / 1000-row list / ~50 KB page | 54 µs / 1.6 ms / 3.0 ms           |
| Patch frame for a counter increment         | 65 B                              |

Diff time grows roughly linearly with the component's HTML size, and diffs run
on the main JS thread, so keep frequently updated components small. Add
`ts-key` to list items that can be inserted or removed in the middle, so the
differ sends one insert or remove instead of shifting every row's text.

## Deploying / scaling

LiveTS keeps each live component in the memory of one server process. This
section covers what happens when that process restarts, and how to run several.

### Ports and proxying

The HTTP app (Hono) serves pages; the Rust WebSocket broker listens on its own
port, `wsPort` (default `port + 1`), at the path `/livets-ws`. The broker checks
the `Origin` header of every upgrade:

| Option           | Purpose                                                                                                     |
| ---------------- | ----------------------------------------------------------------------------------------------------------- |
| `wsPort`         | Port of the WebSocket broker. Default `port + 1`.                                                           |
| `wsPublicUrl`    | URL browsers connect to, including the path, e.g. `wss://app.example.com/livets-ws`. Use it behind a proxy. |
| `allowedOrigins` | Origins allowed to open a socket, e.g. `['https://app.example.com']`. By default only the app's own origin. |
| `healthPath`     | e.g. `'/healthz'`: answers 200 `{"status":"ok"}`, or 503 `{"status":"draining"}` once draining has started. |

To serve everything from one public host, proxy `/livets-ws` to the broker and
set `wsPublicUrl`:

```nginx
upstream livets_http { server 127.0.0.1:3000; }
upstream livets_ws   { server 127.0.0.1:3001; }

server {
  listen 443 ssl;
  server_name app.example.com;

  location /livets-ws {
    proxy_pass http://livets_ws;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;           # the broker's same-host Origin check uses it
    proxy_read_timeout 120s;               # longer than the broker's 25 s ping interval
  }

  location / {
    proxy_pass http://livets_http;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
}
```

```ts
new LiveTSServer({
  app,
  port: 3000,
  host: '127.0.0.1',
  wsPublicUrl: 'wss://app.example.com/livets-ws',
  allowedOrigins: ['https://app.example.com'],
  secret: process.env.LIVETS_SECRET,
  healthPath: '/healthz'
});
```

### The shared `secret`

Each rendered component carries a join token (`data-livets-token`): an
HMAC-SHA256-signed **mount descriptor** with the component id, its route and
its props. Every node and every restart must use the **same secret**, through
the `secret` option or the `LIVETS_SECRET` environment variable. Use a long
random value, e.g. `openssl rand -base64 48`.

Without a secret each process generates a random one. That is fine for
development, but after a restart, or on another node, no token verifies and
clients fall back to a full page reload. With `NODE_ENV=production` and no
secret, the server logs a warning at startup.

Rotating the secret invalidates the tokens of open pages: those clients reload
once.

### Restarts and crashes: stateless recovery

When a client reconnects and joins a component id the server does not know (a
restarted process, or another node), the server verifies the token in constant
time and re-mounts the component from the descriptor: same id, same props. It
runs `mount()`, renders, and sends the client a root replace, so the DOM matches
the new instance. The page is not reloaded, so scroll position, focus outside
the component, and client-side state all survive.

A forged, tampered, expired (`recoveryMaxAgeMs`, default 24 h) or unknown-route
token gets no re-mount. The client gets `["r"]` and reloads. Reloads are
capped at 3 in 30 s per tab; after that the page shows a small "Connection lost.
Click to reload." banner instead of looping.

The descriptor is signed, not encrypted. Its props come from the page's query
string, so the browser already has them. Descriptors over 2 KB are not embedded;
those components can only be reloaded.

### Persisting state (optional)

Recovery re-runs `mount()`, so state built up from events is lost unless the
component opts into persistence:

```ts
class Cart extends LiveView {
  static persist = true; // save state after every render, restore on recovery
  // Optional: persist only part of the state
  protected serializeState() { return { items: this.state.items }; }
}

new LiveTSServer({ app, secret, stateStore, stateTtlMs: 24 * 3600_000 });
```

`stateStore` is any object with async `get(key)`, `set(key, value, ttlMs)` and
`delete(key)`; values are JSON strings. `MemoryStateStore` is included, for
tests or several servers in one process. For several nodes use a shared store.
A Redis sketch (no Redis dependency ships with LiveTS):

```ts
import { createClient } from 'redis';
import type { StateStore } from '@magnusbag/livets-core';

const redis = createClient({ url: process.env.REDIS_URL });
await redis.connect();
const stateStore: StateStore = {
  get: async key => (await redis.get(key)) ?? undefined,
  set: async (key, value, ttlMs) => { await redis.set(key, value, ttlMs ? { PX: ttlMs } : undefined); },
  delete: async key => { await redis.del(key); }
};
```

State is restored after `mount()` and before the first render. Entries expire
by TTL; the server never deletes them on unmount, because another node may own
the component by then.

### Graceful shutdown (drain)

On `SIGTERM`, drain before exiting:

```ts
const httpServer = serve({ fetch: app.fetch, port: 3000 });

process.on('SIGTERM', async () => {
  await server.close({ drain: { reconnectWindowMs: 1000 } });
  httpServer.close();
  process.exit(0);
});
```

`server.drain()` (also run by `close({ drain })`):

1. Stops accepting joins: a joining client gets `["d", ms]` and goes elsewhere.
   The health check starts answering 503.
2. Waits, for at most `timeoutMs` (default 5 s), for queued events and state
   writes.
3. Sends `["d", reconnectWindowMs]` to connected clients and closes their
   sockets with code **1012** (service restart).

Clients treat a drain as routine, not as an error. Each one reconnects after a
random delay within the window, so they don't all arrive at once, and then
re-joins. The new process, or another node, recovers each component as
described above. See `examples/counter/src/index.ts`.

### Several nodes behind a load balancer

- **Sticky sessions are optional.** The page GET and the WebSocket may land on
  different nodes: the WebSocket node re-mounts the component from the token.
  This needs the shared `secret`, and a shared `stateStore` if state must
  survive the move.
- **Sticky sessions still help.** With affinity (by cookie or client IP, on
  both the HTTP and the WebSocket upstream) the WebSocket usually reaches the
  node that rendered the page. That avoids a re-mount, a second `mount()` and
  a root replace, and keeps state that isn't persisted.
- **Pub/sub.** Components on different nodes don't see each other's in-process
  broadcasts. For cross-node updates, use a pub/sub adapter backed by a shared
  broker (e.g. Redis) and give every node the same configuration.
- **Health checks.** Point the load balancer at `healthPath`. During a drain it
  returns 503, so the node stops getting new traffic while its clients move.

## Rate limiting

Limits are on by default. Frames over a limit are dropped. A dropped event is
still acknowledged, so its loading state clears, and the client gets a
`["t", info]` notice. A connection that keeps hitting limits is closed with
code 1008, and the client reconnects after a longer backoff (about 4–8 s).

| Limit          | Counted per                    | Default                           | Enforced                         |
| -------------- | ------------------------------ | --------------------------------- | -------------------------------- |
| `connection`   | WebSocket connection           | 100 frames/s, burst 200           | in the Rust broker, before JS    |
| `join`         | client IP                      | 30/s, burst 100                   | before the join token is checked |
| `upload`       | client IP                      | 30 per minute                     | before the upload is read (429)  |
| `@Event` rules | component (or connection, IP…) | none unless declared              | on the component's queue         |
| `closeAfter`   | WebSocket connection           | 100 refused joins/events per 10 s | closes the connection (1008)     |

The broker also closes a connection after 500 frames dropped within 10 s.
Pings (`["p"]`) are never limited.

### Per handler

```typescript
export class Checkout extends LiveView {
  // At most 5 calls a second per component, bursts of up to 10
  @Event({ rateLimit: { max: 5, per: '1s', burst: 10 } })
  applyCoupon(payload: any) { /* ... */ }

  // Name and options together
  @Event('pay', { rateLimit: { max: 3, per: '1m', key: 'ip' } })
  submitPayment() { /* ... */ }

  mount() {
    // this.on() takes the same options
    this.on('search', (_, payload) => this.search(payload), {
      rateLimit: { max: 10, per: '1s' }
    });
  }
}
```

A rule is a token bucket: `burst` calls (default `max`) at once, refilled at
`max` per `per`. `per` takes milliseconds or `'500ms'`, `'1s'`, `'5m'`,
`'1h'`. `key` sets what is counted: `component` (default, one bucket per
component instance), `connection`, `ip`, or `global` (every client of that
handler together). Rules are validated when the class is defined, so a typo
throws at startup. `rateLimit` sits next to any other `@Event` options.

`rateLimit.event` sets a default rule for every declared handler. A handler
opts out with `@Event({ rateLimit: false })`. Unknown event names are never
counted, so clients cannot grow the store with made-up names.

### Server options

```typescript
new LiveTSServer({
  app,
  rateLimit: {
    connection: { perSecond: 100, burst: 200, closeAfter: 500, floodWindowMs: 10_000 },
    join: { max: 30, per: '1s', burst: 100 },
    upload: { max: 30, per: '1m' },
    event: { max: 20, per: '1s' }, // default for every handler (off by default)
    closeAfter: { violations: 100, per: '10s' },
    trustProxy: true, // client IP from X-Forwarded-For (only behind your proxy)
    store: myRedisStore, // default: in memory
    notifyClient: true
  }
});
```

Set any limit to `false` to turn it off, or `rateLimit: false` for all of
them (limits declared with `@Event` still apply). Behind a proxy or a NAT,
many users share one IP: set `trustProxy` when your proxy sets
`X-Forwarded-For`, and raise `join` if many users connect from one address.
Without `trustProxy` the header is ignored, because clients could pick any
IP with it.

### On the client

- The dropped event's loading state clears (its ref is acked).
- A dropped join is retried after `retryAfterMs`.
- `document` gets a `livets:ratelimit` event with the notice as `detail`, for
  your own UI.
- The console shows `LiveTS: rate limited (event 'save'); dropped, retry in … ms`
  (at most once a second). Outside `NODE_ENV=production` the page also shows a
  small notice in the corner.

The notice is `["t", {scope, retryAfterMs, componentId?, event?, ref?, join?}]`
with `scope` one of `connection`, `event`, `join`, `upload`. Upload limits
answer HTTP 429 with `Retry-After` instead.

### Several nodes

The connection limit is per socket and lives in the broker. Join, upload and
handler limits go through a `RateLimitStore`, by default in memory, so each
node counts on its own. To share per-IP counts between nodes, pass a store
backed by Redis or similar. A store may answer synchronously or with a
promise. If it throws, the request is let through (fail open) and an error
metric (`store_error`) is emitted. A fixed-window sketch with `ioredis`:

```typescript
import Redis from 'ioredis';
import type { RateLimitStore } from '@magnusbag/livets-core';

const redis = new Redis(process.env.REDIS_URL!);
const store: RateLimitStore = {
  async consume(key, { burst, windowMs }) {
    const k = `livets:rl:${key}`;
    const [[, count], [, ttl]] = (await redis.multi().incr(k).pttl(k).exec()) as [
      [null, number],
      [null, number]
    ];
    if (ttl < 0) await redis.pexpire(k, windowMs);
    return count <= burst
      ? { allowed: true, retryAfterMs: 0 }
      : { allowed: false, retryAfterMs: ttl > 0 ? ttl : windowMs };
  }
};
```

## Metrics

Pass `metrics` to receive an event for everything the server does. Without it
the server does no timing or bookkeeping for metrics at all.

```typescript
import { LiveTSServer, prometheusMetrics, openTelemetryMetrics } from '@magnusbag/livets-core';

// Prometheus: a collector plus a scrape endpoint
const prom = prometheusMetrics();
const server = new LiveTSServer({ app, metrics: prom });
app.get('/metrics', prom.handler);

// OpenTelemetry: metrics and one span per client event
new LiveTSServer({ app, metrics: openTelemetryMetrics() });

// Your own hook (or several: metrics: [prom, myHook])
new LiveTSServer({
  app,
  metrics: e => {
    if (e.type === 'event' && e.durationMs > 100) log.warn('slow event', e);
  }
});
```

| `type`             | Fields                                                                                                                                                                                       |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `connection_open`  | `connectionId`, `ip`                                                                                                                                                                         |
| `connection_close` | `connectionId`, `durationMs`                                                                                                                                                                 |
| `join`             | `component`, `outcome` (`ok`, `reconnect`, `recovered`, `rejected`, `reload`, `draining`, `rate_limited`), `durationMs`                                                                      |
| `event`            | `component`, `event`, `source` (`dom`, `hook`), `outcome` (`ok`, `error`, `rejected`, `rate_limited`), `startTime`, `durationMs`, `queueMs`, `handlerMs`, `renderMs`, `diffMs`, `patchBytes` |
| `render`           | `component`, `trigger` (`event`, `server`, `join`, `reconnect`, `recover`, `upload`), `renderMs`, `diffMs`, `patchBytes`                                                                     |
| `error`            | `code`, `component?`, `event?`, `error?`                                                                                                                                                     |
| `rate_limit`       | `scope` (`connection`, `event`, `join`, `upload`), `action` (`dropped`, `closed`), `count`, `component?`, `event?`                                                                           |
| `queue`            | `component`, `depth` (tasks in the component's queue after one was added)                                                                                                                    |
| `upload`           | `component`, `status`, `durationMs`, `bytes`                                                                                                                                                 |

Labels stay bounded: `component` is the class name, `event` is a declared
handler name or `<unknown>`, never a string the client made up. Error codes
are `handler_error`, `render_error`, `mount_error`, `recovery_error`,
`upload_error`, `invalid_frame`, `invalid_token`, `not_joined`,
`unknown_handler`, `send_failed` and `store_error`. A hook that throws is
logged once and never breaks request handling.

`prometheusMetrics()` has no dependencies. It exposes `livets_events_total`,
`livets_event_duration_seconds`, `livets_event_queue_seconds`,
`livets_render_duration_seconds`, `livets_diff_duration_seconds`,
`livets_patch_bytes`, `livets_joins_total`, `livets_connections_active`,
`livets_errors_total`, `livets_rate_limit_total`, `livets_queue_depth` and
upload metrics, with options for the prefix and buckets. `prom.render()`
returns the text if you serve it yourself.

`openTelemetryMetrics()` needs `@opentelemetry/api` (an optional peer
dependency, loaded only when you call it), or pass `{ meter, tracer }`
yourself. Instruments are named `livets.events`, `livets.event.duration`
(ms), `livets.render.duration`, `livets.patch.size` (By) and so on, and every
client event becomes a span `livets.event <Component>.<event>` with its
timings as attributes and an error status when the handler threw.
`{ spans: false }` records metrics only.

Overhead on the bench (`node bench/overhead.mjs`): see
[bench/RESULTS.md](bench/RESULTS.md#overhead-of-rate-limits-and-metrics).

## Examples

Check out the `examples/` directory for complete working examples:

- **Counter** (`/`): basic state and events.
- **Fixtures** used by the e2e suite, each a small working example:
  - `/fixtures/clock`: a timer-driven clock; `/fixtures/chat?room=…&name=…`: pub/sub chat (open it in two browsers)
  - `/fixtures/hooks`: a client hook drawing a widget inside `ts-update="ignore"`
  - `/fixtures/nav-a` and `/fixtures/nav-b`: live navigation
  - `/fixtures/slow` and `/fixtures/upload`: loading states and file uploads
  - `/fixtures/restart`: recovery after a restart (see `e2e/restart.spec.ts`)
  - `/fixtures/ratelimit`: a rate-limited handler; `/metrics` serves Prometheus metrics

## Development

### Prerequisites

- Node.js 18+
- Rust 1.70+
- npm or yarn

### Building from source

```bash
git clone https://github.com/your-username/livets.git
cd livets
npm install
npm run build
```

### Running tests

```bash
npm test                          # Rust tests
cd packages/core && npm test      # TypeScript tests (node:test via tsx)
```

### Running examples

```bash
npm run dev
# Opens http://localhost:3000
```

## Contributing

We welcome contributions! Please see [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

## License

MIT License - see [LICENSE](LICENSE) for details.

## Inspiration

LiveTS is inspired by:

- [Phoenix LiveView](https://hexdocs.pm/phoenix_live_view/) - Elixir/Phoenix
- [Blazor Server](https://docs.microsoft.com/en-us/aspnet/core/blazor/) - .NET
- [Hotwire](https://hotwired.dev/) - Ruby on Rails
