# LiveTS

> Real-time server-rendered web applications with TypeScript and Rust

LiveTS is a modern framework for building real-time, server-rendered web applications. Inspired by Phoenix LiveView and Blazor Server, it combines the productivity of TypeScript with the performance of Rust.

[![CI](https://github.com/magnusbag/livets/workflows/CI/badge.svg)](https://github.com/magnusbag/livets/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@magnusbag/livets-core)](https://img.shields.io/npm/v/@magnusbag/livets-core)

## Features

- 🚀 **Real-time updates** - Live DOM updates over WebSockets
- ⚡ **High performance** - Rust-powered HTML diffing and patching
- 🎯 **TypeScript-first** - Full type safety and excellent DX
- 🔄 **Intelligent diffing** - Minimal DOM updates with smart class change detection
- 🌐 **Server-rendered** - SEO-friendly with progressive enhancement
- 📦 **Lightweight client** - Minimal JavaScript footprint
- 🎨 **Framework agnostic** - Works with any CSS framework (Tailwind, Bootstrap, etc.)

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

LiveTS uses a hybrid architecture combining the best of both worlds:

- **TypeScript Layer** (`@magnusbag/livets-core`) - Component definitions, state management, routing
- **Rust Core** (`@magnusbag/livets-rust-core`) - High-performance HTML diffing, WebSocket handling, state storage
- **Client Connector** (`@magnusbag/livets-client`) - Lightweight browser client for DOM patching

```mermaid
graph TD
    A[Browser] <-->|WebSocket| B[LiveTS Server]
    B --> C[TypeScript Components]
    B --> D[Rust Core Engine]
    D --> E[HTML Diffing]
    D --> F[State Management]
    D --> G[Event Routing]
    A --> H[Client Connector]
    H --> I[DOM Patching]
```

## Event Flow Architecture

LiveTS features a highly optimized event processing pipeline that minimizes overhead while maintaining developer productivity. Here's how an event flows from user interaction to DOM update:

### High-Level Event Flow

```mermaid
sequenceDiagram
    participant User
    participant Browser
    participant Client as LiveTS Client
    participant WS as WebSocket Broker (Rust)
    participant Parser as Event Parser (Rust)
    participant Cache as HTML Cache (Rust)
    participant Server as TypeScript Server
    participant Component as User Component
    participant Differ as HTML Differ (Rust)

    User->>Browser: Click button
    Browser->>Client: DOM event captured
    Client->>WS: Compact event message
    Note over Client,WS: "e|abc123|increment||0|button"

    WS->>Parser: Raw message
    Parser->>Parser: Parse event format
    Parser->>Cache: Get cached HTML

    Note over Parser,Server: Only 1 FFI crossing!
    Parser->>Server: Structured event data + old HTML
    Server->>Component: component.handleEvent()
    Component->>Component: Update state
    Component->>Component: component._render()
    Component->>Server: New HTML
    Server->>Differ: Process response

    Differ->>Cache: Update HTML cache
    Differ->>Differ: Generate minimal diff
    Differ->>WS: Compact patch message
    WS->>Client: {"t":"p","c":"abc123","d":["t|sel1|newText"]}
    Client->>Browser: Apply DOM patches
    Browser->>User: Updated UI
```

### Detailed Event Processing Steps

#### 1. **Client-Side Event Capture**

```javascript
// Ultra-lightweight event delegation
document.addEventListener('click', e => {
  const element = e.target.closest('[ts-on\\:click]');
  if (element) {
    const componentId = element.closest('[data-livets-id]').dataset.livetsId;
    const eventName = element.getAttribute('ts-on:click');

    // Send compact event: ~30 bytes vs ~200 bytes (85% reduction)
    ws.send(`"e|${componentId.slice(0, 8)}|${eventName}|${value}|${checked}|${tagName}"`);
  }
});
```

#### 2. **Rust-Native Event Parsing** (Phase 1 Optimization)

```rust
// High-performance parsing entirely in Rust
pub fn parse_message(&self, raw_message: &str) -> Result<ParsedEvent> {
    if raw_message.starts_with("\"e|") {
        self.parse_compact_event(raw_message)  // Ultra-fast splitting
    } else {
        self.parse_json_event(raw_message)     // Regex + fallback
    }
}
```

#### 3. **Rust HTML Cache Lookup** (Phase 2 Optimization)

```rust
// Get cached HTML without FFI crossing
let old_html = self.component_cache
    .get_html(&parsed_event.component_id)
    .unwrap_or_else(|| String::new());
```

#### 4. **TypeScript Business Logic** (1 FFI Crossing - Essential)

```typescript
// The only data that crosses Rust ↔ Node.js boundary
const component = this.activeComponents.get(component_id);
await component.handleEvent(event_name, payload); // User business logic
const newHtml = component._render(); // Generate new HTML
```

#### 5. **Rust HTML Diffing & Response** (No FFI)

```rust
// Update cache and generate response entirely in Rust
self.component_cache.set_html(&component_id, new_html.clone());
let patches = self.html_differ.diff(&old_html, &new_html)?;
let message = self.build_compact_message(component_id, patches);
```

#### 6. **Client-Side DOM Patching**

```javascript
// Server sends ["p", componentId, [[op, target, ...args], ...]].
// target is an element-child index path from the component root ("" = root, "0.3.1").
applyPatches(componentId, patches);
//   ["t", target, text]          set textContent
//   ["a", target, attr, value]   set attribute (also syncs .value / .checked)
//   ["r", target, attr]          remove attribute
//   ["h", target, html]          set innerHTML
//   ["e", target, html]          replace element
//   ["i", parent, index, html]   insert child at index
//   ["x", target]                remove element
//   ["m", parent, from, to]      move child
```

### Performance Optimizations

#### **Before Optimization (4 FFI Crossings)**

```
Event → Rust Broker → Node.js Parse → Rust Diff → Node.js Response → Rust Send
```

#### **After Optimization (1 FFI Crossing)**

```
Event → Rust Parse → Rust Cache → [TypeScript Logic] → Rust Diff → Response
```

#### **Message Size Optimization**

- **Event Messages**: `"e|abc123|increment||0|button"` (~30 bytes vs ~200 bytes)
- **Patch Messages**: `{"t":"p","c":"abc123","d":["t|sel1|text"]}` (~40 bytes vs ~150 bytes)
- **Overall Reduction**: ~85% smaller messages

#### **Processing Speed Improvements**

- **Event Parsing**: ~50% faster (Rust vs Node.js JSON.parse)
- **HTML Caching**: ~90% faster (Rust DashMap vs Node.js Map + serialization)
- **DOM Diffing**: ~80% faster (Rust vs JavaScript)
- **Overall**: ~75% reduction in event processing latency

### Event Message Formats

#### **Compact Event Format**

```
"e|shortId|eventName|value|checked|tagName"
Examples:
  "e|abc12345|increment||0|button"           # Button click
  "e|xyz98765|input|hello world|1|input"     # Input change
  "e|def67890|submit||0|form"                # Form submission
```

#### **Compact Patch Format**

```json
{
  "t": "p", // type: patches
  "c": "abc123", // component short ID
  "d": [
    // data: array of patches
    "t|selector1|newText", // t=text, a=attribute, h=html, e=element
    "a|selector2|class|new-class"
  ]
}
```

This optimized architecture achieves **near-optimal performance** while maintaining the simplicity and developer experience that makes LiveTS powerful for building real-time web applications.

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

## Examples

Check out the `examples/` directory for complete working examples:

- **Counter** - Basic state management and events
- **Counter fixtures** - `/fixtures/clock` (a timer-driven clock) and `/fixtures/chat?room=…&name=…` (pub/sub chat; open it in two browsers)
- **Dashboard** (coming soon) - Complex UI with live data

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
