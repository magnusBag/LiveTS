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
