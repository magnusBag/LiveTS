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
- Server-initiated updates (timers, pub/sub between components) are not implemented yet

### Event Handling

Use `ts-on:` attributes to bind events:

```html
<button ts-on:click="handleClick">Click me</button>
<input ts-on:input="handleInput" />
<form ts-on:submit="handleSubmit">...</form>
<a href="/x" ts-on:click.prevent="open">Open</a>
```

Supported events: `click`, `input`, `change`, `submit`. `submit` always prevents the default; other events only with `.prevent`. `.stop` stops propagation and `.once` fires once.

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

## Examples

Check out the `examples/` directory for complete working examples:

- **Counter** - Basic state management and events
- **Chat** (coming soon) - Real-time messaging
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
