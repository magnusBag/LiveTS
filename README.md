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
- 🪆 **Composition**: stateful child components with keys, typed props and callbacks, named slots
- 👥 **Presence**: who is online in a room, per tab, across nodes and deploys
- 🛂 **Declared effects**: handlers say what they may touch (`net:api.stripe.com`, `db:todos.write`); undeclared I/O fails in development and is blocked in production ([Effects](#effects))
- 🧩 **JS interop**: client hooks and `ts-update="ignore"` for charts, maps and pickers
- 🧭 **Live navigation**: `ts-nav` links swap views over the open socket
- ⏳ **Loading states and uploads**: `ts-loading`, `ts-disable-with`, streamed file uploads
- 🛒 **Shared stores**: one value per browser session, user or app, shown by every component that uses it
- ⏪ **Session replay**: every session is a replayable trace; a bug report becomes a failing test
- ♻️ **Deploy-safe**: clients recover after restarts or on another node, with optional persisted state
- 🛡️ **Rate limits and metrics**: per-connection limits in the Rust broker, per-handler and per-IP limits, Prometheus and OpenTelemetry hooks
- 🔎 **Dev tools for agents and humans**: an MCP endpoint for coding agents and an in-page panel, both showing live component state, events, timings and patches
- 🎨 **Framework agnostic**: works with any CSS framework (Tailwind, Bootstrap, etc.)

## Quick Start

### Create an app

```bash
npm create livets my-app
cd my-app
npm install
npm run dev     # http://localhost:3000
```

It asks for a template, or pass one: `npm create livets my-app -- --template app`.

- `counter`: one live component, the smallest app.
- `app`: a few pages with `ts-nav` live navigation, a counter shared by every
  visitor and a chat, both over pub/sub.

Each comes with a `tsconfig.json`, `dev`, `build`, `start` and `check` scripts
and a short README.

### Check your app: `livets check`

`@magnusbag/livets-core` ships a `livets` command. `livets check` gives one
pass/fail answer for a project, which is what coding agents (and CI, and a
pre-commit hook) need:

```bash
npx livets check              # human-readable, exit code 0 or 1
npx livets check --json       # machine-readable
npx livets check --fail-fast  # stop at the first failing step
```

It runs, in order:

1. **typecheck**: the project's `tsconfig.json`, like `tsc --noEmit`
   (`-p <file>` picks another one);
2. **tests**: `npm test`, if `package.json` has a `test` script (`--no-tests`
   skips it);
3. **livets**: static checks that need no running server:

| Code        | Error or warning | What                                                                        |
| ----------- | ---------------- | --------------------------------------------------------------------------- |
| `LIVETS001` | error            | `ts-on:click="name"` names no handler on the component (suggests a fix)     |
| `LIVETS002` | error            | it names a method that is not allowlisted (`@Event()`), so it is refused    |
| `LIVETS004` | error            | empty handler name, or one starting with `_`                                |
| `LIVETS005` | error            | an event type the connector never sends (only click, input, change, submit) |
| `LIVETS010` | error            | the same route registered twice on one server                               |
| `LIVETS011` | error            | a route path without a leading `/`                                          |
| `LIVETS003` | warning          | the handler name is interpolated (`ts-on:click="${name}"`), not checked     |
| `LIVETS006` | warning          | `ts-on:` in an `html` template outside a `LiveView` class, not checked      |
| `LIVETS007` | warning          | unknown modifier (`.prevent`, `.stop` and `.once` exist)                    |
| `LIVETS012` | warning          | `registerComponent()` gets something not known to be a `LiveView` class     |

When a component inherits from a base class the check cannot see, or adds
handlers with a non-literal `this.on(name)`, handler problems are warnings
instead of errors. Warnings never fail the check.

`--json` prints:

```json
{
  "ok": false,
  "steps": [
    { "name": "typecheck", "ok": true, "durationMs": 610, "errors": [], "warnings": [] },
    { "name": "tests", "ok": true, "durationMs": 0, "errors": [], "warnings": [], "skipped": "no test script in package.json" },
    {
      "name": "livets",
      "ok": false,
      "durationMs": 2,
      "errors": [
        {
          "file": "src/counter.ts",
          "line": 27,
          "code": "LIVETS001",
          "message": "ts-on:click=\"incremnt\": Counter has no event handler named incremnt (handlers: decrement, increment, reset, setStep)",
          "fix": "Did you mean \"increment\"? Rename the attribute to ts-on:click=\"increment\""
        }
      ],
      "warnings": []
    }
  ]
}
```

Type errors have `code` `TS<number>`; a failing test script gives one
`TESTS_FAILED` error with the end of its output.

### One dev server per project: `.livets/dev.json`

In development, `LiveTSServer` writes `.livets/dev.json` in the project root
(the nearest `package.json` from the working directory) before it binds any
port:

```json
{
  "pid": 41235,
  "port": 3000,
  "wsPort": 3001,
  "url": "http://localhost:3000",
  "logPath": "/tmp/dev.log",
  "startedAt": "2026-12-21T14:03:11.000Z",
  "cwd": "/home/me/my-app",
  "token": "…"
}
```

A second start on the same port in the same project prints

```
LiveTS dev server already running at http://localhost:3000 (pid 41235). Stop it with: kill 41235
```

and exits with code 1, instead of failing with `EADDRINUSE`. So an agent that
runs `npm run dev` again learns where the app already is. Details:

- `logPath` is the file stdout is redirected to (`npm run dev > dev.log`), on
  Linux; otherwise `null`.
- Under `livets dev` the pid is the runner's: the lock stays put while the app
  restarts, and `kill <pid>` stops both.
- The lock is removed by `close()`, `drain()` and a normal process exit.
  A lock whose pid is no longer running (`kill -9`, a crash) is stale and
  replaced. A restart by `tsx watch` waits up to 2 s for the old process.
- A server on a different `PORT` is not refused; it runs, unrecorded.
- `.livets/` gets its own `.gitignore`, so it is never committed.
- It is off with `NODE_ENV=production` or `test`, under `node --test`, with
  `LIVETS_DEV_LOCK=0`, or with `new LiveTSServer({ devLock: false })`.
  `devLock: { root }` picks the directory.

### Building with an AI coding agent

`@magnusbag/livets-core` ships its docs for coding agents in
`node_modules/@magnusbag/livets-core/docs/`, matched to the installed
version. `npm create livets` writes an `AGENTS.md` (and a `CLAUDE.md` that
imports it) with a compact index of the rules, the wrong guesses to avoid
(`phx-click`, `@click`, `hx-post`, …) and links to those docs. In an existing
project, or after upgrading LiveTS, run:

```bash
npx livets agents-md          # create or refresh the block in AGENTS.md
npx livets agents-md --check  # exit 1 if it is out of date (CI)
```

Only the text between `<!-- BEGIN:livets-agent-rules -->` and
`<!-- END:livets-agent-rules -->` is rewritten; the rest of AGENTS.md is yours.
`--json` prints the result as JSON. [`llms.txt`](llms.txt) links the same docs.

### Add to an existing project

```bash
npm install @magnusbag/livets-core @magnusbag/livets-client @magnusbag/livets-rust-core
npm install --save-dev @magnusbag/livets-testing   # optional: component tests, see below
```

### Basic Counter Example

```typescript
// counter-component.ts
import { LiveView, Event, html, type LiveEvent } from '@magnusbag/livets-core';

interface CounterState {
  count: number;
  step: number;
}

export class CounterComponent extends LiveView<CounterState> {
  mount() {
    this.setState({ count: 0, step: 1 });
  }

  render() {
    const { count, step } = this.state;
    // this.handler('name') renders the name; a misspelled name fails to compile
    return html`
      <div class="counter">
        <h1>Count: ${count}</h1>
        <button ts-on:click=${this.handler('increment')}>+${step}</button>
        <button ts-on:click=${this.handler('decrement')}>-${step}</button>
        <input type="range" min="1" max="10" value="${step}" ts-on:input=${this.handler('setStep')} />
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

  @Event() setStep(event: LiveEvent) {
    const step = parseInt(event.target.value, 10);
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

| Direction       | Frame                                                | Meaning                                                                          |
| --------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------- |
| client → server | `["j", id, token]`                                   | join a rendered component (signed token)                                         |
| client → server | `["e", id, event, value, checked, tag, ref?, meta?]` | DOM event; `ref` drives loading states, `meta` (keyboard events) carries the key |
| client → server | `["h", id, event, payload]`                          | event from a client hook                                                         |
| client → server | `["l", id]`                                          | leave (navigated away or tab closed)                                             |
| client → server | `["p"]`                                              | ping                                                                             |
| server → client | `["p", id, patches, ref?]`                           | patches, with the ref of the event that caused them                              |
| server → client | `["a", id, ref]`                                     | event done, nothing to patch                                                     |
| server → client | `["h", id, event, payload]`                          | push to client hooks                                                             |
| server → client | `["n", {to, kind, replace?}]`                        | navigate (`live` or `full`)                                                      |
| server → client | `["d", reconnectWindowMs]`                           | server draining: reconnect, no reload                                            |
| server → client | `["r"]`                                              | reload (component unknown and not recoverable)                                   |
| server → client | `["x", {kind, componentId, component, ...}]`         | dev only: error for the browser overlay                                          |
| server → client | `["t", {scope, retryAfterMs, ...}]`                  | rate limited: a frame was dropped                                                |

`meta` is optional and only valid after a `ref`: an object
`{key, ctrlKey?, shiftKey?, altKey?, metaKey?}` (missing modifiers mean
`false`, unknown fields are ignored). The client sends it for `keydown` and
`keyup` only, so frames for other events keep the 7-element shape older
servers accept.

A patch is `[op, target, ...args]`, where `target` is the path of element-child
indices from the component root (`""` is the root; see [Templates](#one-root-element-or-a-wrapper)
for what the root is): `t` text, `a` set
attribute, `r` remove attribute, `h` innerHTML, `e` replace element,
`i` `[parent, index, html]` insert, `x` remove, `m` `[parent, from, to]` move.

## Key Concepts

### Components

LiveTS components are TypeScript classes that extend `LiveView<State, Props>`:

```typescript
interface State {
  text: string;
  clicks: number;
}

interface Props {
  room?: string; // props come from the query string: strings, possibly missing
}

export class MyComponent extends LiveView<State, Props> {
  mount() {
    this.setState({ text: '', clicks: 0 }); // setState takes a Partial<State>
  }
  render(): string {
    return html`<div>
      <button ts-on:click=${this.handler('handleClick')}>${this.state.clicks}</button>
      <input ts-on:input=${this.handler('handleInput')} />
    </div>`;
  }

  // Event handlers callable from the browser
  @Event() handleClick() {
    this.setState({ clicks: this.state.clicks + 1 });
  }
  @Event() handleInput(event: LiveEvent) {
    this.setState({ text: event.target.value }); // also .checked, .tagName
  }
}
```

Both type parameters are optional. Without them `state` and `props` are untyped (`any` values), as in earlier versions.

**One way to declare a handler:** mark a public method with `@Event()` (or `@Event('alias')` for a different client-facing name). Any other method, including everything on `LiveView` itself and names starting with `_`, is refused. The older `static events = ['handleClick']` array and `this.on(name, fn)` still work but are deprecated.

**Typed handler references.** `${this.handler('name')}` renders the handler's event name (its `@Event('alias')` if it has one) and makes a misspelled name a compile error. `ts-on:click=${this.handler('save')}` and `ts-on:click="${this.handler('save')}"` both render `ts-on:click="save"`, the same HTML as the plain string, so modifiers (`ts-on:click.prevent=...`) and the client are unchanged. If the method exists but has no `@Event()`, rendering throws an error that says so and lists the component's handlers. Plain string attributes (`ts-on:click="save"`) keep working; they are only checked when the event arrives.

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
      ${isAdmin && html`<button ts-on:click=${this.handler('clear')}>Clear</button>`}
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

#### One root element, or a wrapper

Patches address elements by path from the component root, so every component
has exactly one root element:

- When `render()` returns **one element** (whitespace and comments around it
  are fine), that element is the root: it gets `data-livets-id` and nothing
  is added to your markup.
- Otherwise (**several top-level elements**, text only, text next to an
  element, or nothing), LiveTS wraps the output in
  `<div data-livets-id="…" data-livets-root style="display:contents">`. The
  wrapper takes no box of its own, so `<nav>…</nav><main>…</main>` lays out
  as if both were direct children of the parent, and both update.

```typescript
render(): string {
  // Two roots: wrapped, both <nav> and <main> are patched.
  return html`<nav>${this.state.page}</nav><main>${this.state.count}</main>`;
}
```

A component can switch between one root and several from render to render;
the root is then replaced (`["e", "", html]`), so client state inside it
(focus, hook-created DOM) starts over. Things to know about the wrapper:

- CSS that relies on the exact parent, such as `body > nav` or `.grid > *`,
  sees the wrapper as the parent. Render one element when that matters.
- Use one root element where a `<div>` is not allowed, for example a
  component that renders table rows: put the `<tr>`s in a `<tbody>`.
- `ts-update="ignore"` and hooks go on your own elements, never the wrapper.

### State Management

- Components manage their own state with `setState()`
- After each client event the server re-renders the component, diffs it against the previous render in Rust and sends only the DOM patches
- `setState` outside a client event (a timer, a pub/sub message, an async callback) also re-renders and pushes patches; see [Server-initiated updates](#server-initiated-updates)
- If an event, timer or pub/sub message leaves the state unchanged, the render and diff are skipped (the event's ref is still acknowledged, so loading states clear). See [Skipped renders](#skipped-renders)

#### Skipped renders

Before rendering, the server checks whether anything changed since the last
render: every top-level state value is compared with `Object.is`. If nothing
changed, `render()` is not called, nothing is diffed or persisted, and a
client event is answered with an ack frame (`["a", id, ref]`) instead of a
patch. Props never change after mount, so they need no check.

- Objects, arrays and functions passed to `setState` always count as a
  change, even when it is the same reference, because they may have been
  mutated in place (`this.state.items.push(x); this.setState({ items: this.state.items })`
  still renders).
- A handler that mutates state **without** calling `setState`
  (`this.state.items.push(x)`) and a `render()` that reads anything other
  than `this.state` and `this.props` (a module variable, a cache, the clock)
  are not detected. Call `this.forceRender()` in that handler or callback to
  render anyway, or set `static alwaysRender = true` on the class to turn
  skipping off for that component:

```typescript
class Clock extends LiveView {
  static alwaysRender = true; // render() reads the clock, not state
  render() {
    return html`<time>${new Date().toISOString()}</time>`;
  }
}

// or, for one update:
this.settings.theme = 'dark'; // not state
this.forceRender();
```

### Event Handling

Use `ts-on:` attributes to bind events, with `this.handler(...)` for the handler name:

```ts
html`
  <button ts-on:click=${this.handler('handleClick')}>Click me</button>
  <input ts-on:input=${this.handler('handleInput')} />
  <form ts-on:submit=${this.handler('handleSubmit')}>...</form>
  <a href="/x" ts-on:click.prevent=${this.handler('open')}>Open</a>
`;
```

Supported events:

| Binding         | Fires on                                  | Extra payload fields                              |
| --------------- | ----------------------------------------- | ------------------------------------------------- |
| `ts-on:click`   | `click`                                   |                                                   |
| `ts-on:input`   | `input` (every change of a field's value) |                                                   |
| `ts-on:change`  | `change` (committed value)                |                                                   |
| `ts-on:submit`  | `submit` (always prevents the default)    |                                                   |
| `ts-on:keydown` | `keydown`                                 | `key`, `ctrlKey`, `shiftKey`, `altKey`, `metaKey` |
| `ts-on:keyup`   | `keyup`                                   | `key`, `ctrlKey`, `shiftKey`, `altKey`, `metaKey` |
| `ts-on:focus`   | the element itself gaining focus          |                                                   |
| `ts-on:blur`    | the element itself losing focus           |                                                   |

Handlers of `ts-on:` events receive a `LiveEvent`: `payload.type` (the
handler name) and `payload.target` (`tagName`, `value`, `checked`, `dataset`
of the bound element). Keyboard handlers also
get the pressed `key` (as in `KeyboardEvent.key`, e.g. `"a"`, `"Enter"`,
`"Escape"`) and the modifier state:

```typescript
// <input ts-on:keydown="keydown" />
@Event() keydown(payload: any) {
  if (payload.key === 'Enter' && !payload.shiftKey) this.search(payload.target.value);
}
```

`keydown` fires before the key changes the field, so `payload.target.value`
is the value before that key. Like the other events, keyboard bindings are
found from the event target upwards, so a binding on a container hears keys
typed in any field inside it. `focus` and `blur` don't bubble in the DOM, and
their bindings only match the element that gained or lost focus (the client
listens for `focusin`/`focusout` to delegate them).

#### Event modifiers

Modifiers follow the event name, dot-separated, in any order:

```html
<input ts-on:keydown.enter="search" ts-on:keydown.escape="clear" />
<textarea ts-on:keydown.ctrl.enter="submit"></textarea>
<input ts-on:keydown.shift.s.exact="saveAs" />
<div ts-on:click.capture="track">...</div>
<a href="/x" ts-on:click.prevent.once="open">Open</a>
```

| Modifier                             | Effect                                                                                       |
| ------------------------------------ | -------------------------------------------------------------------------------------------- |
| `.prevent`                           | `preventDefault()` (`submit` always prevents the default)                                    |
| `.once`                              | fire once, then the binding is removed until the server renders it again                     |
| `.ctrl`, `.shift`, `.alt`, `.meta`   | only while that key is held (keyboard and mouse events)                                      |
| `.exact`                             | no system modifier other than the listed ones may be held (`.enter.exact`: Enter on its own) |
| key filters (`keydown`/`keyup` only) | only for that key; see below                                                                 |
| `.capture`                           | fire in the capture phase: before any binding on elements inside, outermost first            |
| `.stop`                              | after this binding, no other LiveTS binding fires for the event; see below                   |

**Key filters** compare with `KeyboardEvent.key`, ignoring case: `.enter`,
`.escape`, `.tab`, `.backspace`, `.delete`, `.f1`, `.pageup`, a single letter
or digit (`.s`, `.k`, `.1`; `.s` also matches `S` with Shift held), plus the
aliases `.space`, `.up`, `.down`, `.left`, `.right`, `.esc`, `.del`. Several
key filters on one binding match any of them (`.enter.tab`). Filtering happens
in the browser: a key that matches no binding is never sent to the server.

System modifiers are a minimum, as in Vue: `ts-on:keydown.ctrl.enter` also
fires for Ctrl+Shift+Enter, and `ts-on:keydown.enter` also fires for
Ctrl+Enter. Add `.exact` to rule out other held modifiers.

**Which bindings fire.** An element may carry several bindings for the same
event (`ts-on:keydown.enter` and `ts-on:keydown.escape`); each one whose
filters match fires, in attribute order. For one DOM event, LiveTS fires:

1. `.capture` bindings on the target and its ancestors, outermost first;
2. then the bindings of the _closest_ element, from the target upwards, that
   has a matching (non-capture) binding. Outer elements' bindings don't fire
   too, so a button inside a clickable row only triggers the button. A
   filtered-out binding doesn't count: with `ts-on:keydown.enter` on a field
   and `ts-on:keydown` on its form, Enter goes to the field and other keys to
   the form.

`.stop` ends this list after its binding, and calls `stopPropagation()` on the
DOM event in the phase the binding fired in. On a `.capture` binding that
means the event never reaches the elements inside: no bubble binding fires and
the page's own listeners in there don't see it (nor do `ts-nav` links or
`ts-upload` inputs inside). On a normal binding, which is already the last to
fire, it only keeps the event from listeners on `window`.

Mouse movement, touch, drag, clipboard and media events are not delegated;
use a [client hook](#client-hooks-js-interop) for those.

### Composition: children and slots

Two kinds of component, one way to do each thing
([design note](docs/design/composition.md)):

- **Function components** for markup without state: a plain function that
  returns `html`. Use these by default.
- **`LiveComponent`** for a child that keeps its own state between renders
  (an "editing" flag, a draft, an open/closed toggle). The parent renders it
  with `this.child(Class, props, slots?)`.

```typescript
import { LiveView, LiveComponent, Event, html } from '@magnusbag/livets-core';

// Function component: no state, no events of its own
const Badge = (p: { count: number }) => html`<span class="badge">${p.count} open</span>`;

interface TodoItemProps {
  todo: Todo;
  onRemove: (id: string) => void; // events go up through typed callbacks
}

class TodoItem extends LiveComponent<TodoItemProps> {
  mount() {
    this.setState({ editing: false }); // synchronous; this.props is set
  }
  render() {
    return html`<li>
      <span ts-on:click="edit">${this.props.todo.text}</span>
      <button ts-on:click="remove">×</button>
    </li>`;
  }
  @Event() edit() {
    this.setState({ editing: true }); // the child's own state
  }
  @Event() remove() {
    this.props.onRemove(this.props.todo.id); // up to the parent
  }
}

// Slot names are typed: 'default' plus the ones you list
class Card extends LiveComponent<{ title: string }, 'default' | 'footer'> {
  render() {
    return html`<section>
      <h2>${this.props.title}</h2>
      ${this.slot()}
      ${this.hasSlot('footer') && html`<footer>${this.slot('footer')}</footer>`}
    </section>`;
  }
}

class TodoList extends LiveView {
  render() {
    return html`<div>
      ${this.child(
        Card,
        { id: 'list', title: 'Todos' },
        {
          default: html`<ul>
            ${this.state.todos.map((t: Todo) =>
              this.child(TodoItem, { id: t.id, todo: t, onRemove: id => this.remove(id) })
            )}
          </ul>`,
          footer: html`${Badge({ count: this.state.todos.length })}
            <button ts-on:click="clear">Clear</button>`
        }
      )}
    </div>`;
  }
  // ...
}
```

The rules:

- **`id` is required** and unique among one parent's children. The same `id`
  on the next render reuses the instance, so its state survives; `this.props`
  is replaced with the new props each time. A duplicate `id` throws.
- **Props down, callbacks up.** Read `this.props` in `render()`; call a
  callback prop to tell the parent something. Keep in a child's `state` only
  what the child owns.
- **`ts-on:` in a child's markup calls the child's handler.** The server
  renders it as `ts-on:click="@<child path>:remove"` and the root routes it,
  with the usual `@Event()` allowlist. **Slot content belongs to the
  component that wrote it**: the `Clear` button above calls `TodoList.clear`.
- **Unmount.** When the parent stops rendering an `id`, that child (and its
  children) is unmounted after the render: `unmount()` runs and its timers
  and subscriptions are cleared. Unmounting the root unmounts every child.
- **One diff root.** Children render into the parent's HTML: one join token,
  one event queue, one patch frame per update. A child's `setState` (also
  from a timer or pub/sub) re-renders the root. The child's root element gets
  `ts-key` (its path) so lists of children diff by key.
- **Recovery.** Children are re-created from the props when a root is
  recovered. With `static persist = true` on the root, children's state is
  saved and restored with it.
- **Limits.** A child's `mount()` must be synchronous (load data in the
  parent). `ts-hook` pushes and `allowUpload` belong to the root. A
  `LiveComponent` can't be registered as a route.

A full example is `examples/counter/src/todo-app.ts` (route `/todo-app`).

### Server-initiated updates

A component can change without any user input: from a timer, a message from
another user, or the result of an async call. Calling `setState` is enough.
The server re-renders the component and pushes the patches over the
component's WebSocket.

```typescript
import { LiveView, Event, html, type LiveEvent } from '@magnusbag/livets-core';

export class Clock extends LiveView<{ now: string }> {
  mount() {
    this.setState({ now: new Date().toISOString() });
    // Cleared automatically when the component goes away
    this.setInterval(() => this.setState({ now: new Date().toISOString() }), 1000);
  }
  render() {
    return html`<time>${this.state.now}</time>`;
  }
}

export class Chat extends LiveView<{ messages: string[]; draft: string }> {
  mount() {
    this.setState({ messages: [], draft: '' });
    // Unsubscribed automatically when the component goes away
    this.subscribe('chat:lobby', message => {
      this.setState({ messages: [...this.state.messages, String(message)] });
    });
  }
  render() {
    return html`<ul>
        ${this.state.messages.map(m => html`<li>${m}</li>`)}
      </ul>
      <input value="${this.state.draft}" ts-on:input=${this.handler('draft')} />
      <button ts-on:click=${this.handler('send')}>Send</button>`;
  }
  @Event() draft(e: LiveEvent) {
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

- **Batched.** All updates to a component until its render starts produce
  one render and one patch frame: by default every `setState` made in the
  same event-loop turn (also from separate callbacks, e.g. several pub/sub
  messages delivered at once), and with `renderBatchMs: n` every update
  within `n` ms of the first. A window caps how often a busy component (a
  chat, a ticker) re-renders, at the cost of up to `n` ms of latency; client
  events are never delayed. A render whose changes a client event already
  sent is skipped.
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

`server.getStats()` reports `timers`, `subscriptions` and `presences` held by
live components, which is handy for spotting leaks.

### Presence (who's online)

Presence tracks who is in a topic right now, with metadata per tab, on top of
pub/sub (so it works across nodes with the same adapter):

```typescript
import { LiveView, html, type PresenceDiff } from '@magnusbag/livets-core';

class Room extends LiveView {
  mount() {
    // Listed from the moment the browser connects until the tab closes
    this.track(`room:${this.props.room}`, this.props.userId, { name: this.props.name });
  }

  render() {
    const online = this.presence<{ name: string }>(`room:${this.props.room}`);
    return html`<ul>
      ${online.map(p => html`<li>${p.metas[0].name} (${p.metas.length} tabs)</li>`)}
    </ul>`;
  }

  // Optional, once per batch of changes: keys that came online / went offline
  onPresenceDiff(topic: string, diff: PresenceDiff) {
    this.setState({ notice: diff.joined.map(k => `${k} joined`).join(', ') });
  }
}
```

- `presence(topic)` returns one entry per key, oldest first; each tab of a user
  is one meta (with `presenceRef` and `onlineAt` added). A component that calls
  `track` or `presence` for a topic re-renders when it changes.
- Calling `track` again for a topic updates the meta; `untrack(topic)` stops.
- Tracking starts when a browser joins (not during the HTTP render) and ends
  when the component unmounts. A closed tab leaves at once (the client sends a
  leave on `pagehide`); a dropped connection keeps its presence through the
  reconnect grace, so blips don't flap.
- Changes are coalesced per topic (`batchMs`, 50 ms): a burst of 100 joins is
  one `onPresenceDiff` and one render per watcher.
- Across nodes, each node owns its entries and replicates them as ordered
  diffs over the pub/sub adapter, with heartbeats; a crashed node's entries
  expire after `ttlMs` (15 s). A draining node asks its peers to keep its
  entries until its clients have reconnected elsewhere, so deploys don't flap.
- Limits: meta ≤ 1 KB of JSON, ≤ 2000 entries per topic per node, keys and
  topics ≤ 256 characters. `track` throws on invalid input.
- Outside components, `server.getPresence()` has `list`, `watch`, `track` and
  `untrack`, e.g. for a JSON route.

Tune it with `new LiveTSServer({ presence: { heartbeatMs, ttlMs, batchMs,
maxMetaBytes, maxEntriesPerTopic, handoffMs } })`. The model, its trade-offs
and the message format are in [docs/design/presence.md](docs/design/presence.md).

### Shared stores

A store is state that several components show: a cart in the header and on
the cart page, a count everyone sees, feature flags. Define it once, `use` it
in `mount()`, change it through its actions; every component that uses it
re-renders, in every tab and on every node. Design notes:
[docs/design/stores.md](docs/design/stores.md).

```typescript
import { defineStore, LiveView, Event, html, type StoreHandle } from '@magnusbag/livets-core';

export const cart = defineStore('cart', {
  scope: 'session', // 'session' | 'user' | 'global'
  initial: { items: [] as string[] },
  actions: {
    // Pure and synchronous: return the new value, never mutate `state`
    add: (state, sku: string) => ({ items: [...state.items, sku] }),
    clear: () => ({ items: [] })
  }
});

export class CartBadge extends LiveView {
  private cart!: StoreHandle<typeof cart>;
  mount() {
    this.cart = this.use(cart); // the first render waits until it is loaded
  }
  render() {
    return html`<a href="/cart">Cart (${this.cart.state.items.length})</a>
      <button ts-on:click="add" value="apple">Add an apple</button>`;
  }
  @Event() add(e: any) {
    this.cart.actions.add(e.target.value); // re-renders every component using this cart
  }
}
```

| Scope     | One value per                  | Identity                                                     |
| --------- | ------------------------------ | ------------------------------------------------------------ |
| `session` | browser session (all its tabs) | `livets_sid` cookie (`HttpOnly`, `SameSite=Lax`), set on use |
| `user`    | user, across browsers          | your `resolveUser(c)` server option                          |
| `global`  | the whole app                  | none                                                         |

```typescript
const server = new LiveTSServer({
  app,
  resolveUser: c => c.get('userId'), // from your auth middleware; undefined = anonymous
  stateStore, // optional: store values survive restarts and are shared with new nodes
  storeIdleMs: 30 * 60_000 // drop unused session/user values from memory (default 30 min)
});

// Global stores outside components, e.g. an admin route
app.post('/admin/flags/beta', async c => {
  (await server.store(flags)).actions.enable('beta');
  return c.json({ ok: true });
});
```

Rules:

- **Actions are the only way to change a value.** `handle.actions.x(...)`
  runs the reducer synchronously and throws if it throws (the value is then
  unchanged). Do async work (database calls) in the event handler first.
- **Values are JSON**, deep-frozen. They are round-tripped through JSON when
  set, so every node holds the same thing.
- **`use()` in `mount()`.** `use` of a `user` store on a page rendered without
  a user throws.
- **Only keyed hashes of the session id and user id** reach the page (in the
  join token, so a recovered component finds its stores after a restart) or
  the StateStore.
- **Several nodes: last writer wins.** A change applies at once on its node,
  is written to the `stateStore` and published as the whole value with a
  version. Every node keeps the highest `(version, node)`, so all nodes
  converge. Two actions that run on *different* nodes at the same moment
  can lose one of them; actions on one node never do. Keep values that must
  not lose updates (money, stock) in a database.
- **Cleanup.** A component releases its stores on unmount. A session or user
  value nobody on the node uses is dropped after `storeIdleMs` (re-read from
  the `stateStore` on next use, or back to `initial` without one). Global
  values stay. `server.getStats().stores` counts values in memory.

### Client hooks (JS interop)

Hooks attach small JS widgets (charts, date pickers, maps) to server-rendered elements without the differ wiping them. A full example is `examples/counter/src/fixtures/hooks-component.ts` (route `/fixtures/hooks`).

**1. Render a hooked element.** Give it `ts-hook="Name"` and a stable `id` or `ts-key`, so the differ keeps matching it to the same DOM node across renders instead of replacing it. If the widget builds its own DOM inside the element, also add `ts-update="ignore"`:

```ts
render() {
  return html`<div>
    <h2>Visitors: ${this.state.total}</h2>
    <div id="chart" ts-hook="Chart" ts-update="ignore" data-unit="${this.state.unit}"></div>
    <button ts-on:click=${this.handler('refresh')}>Refresh</button>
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
- `name` must be an allowlisted handler (an `@Event()` method; deprecated: `static events` or `this.on()`);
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

### Errors in development

`LiveTSServer` takes a `dev` option. It defaults to
`process.env.NODE_ENV !== 'production'`, so set `NODE_ENV=production` (or pass
`dev: false`) when you deploy.

```ts
const server = new LiveTSServer({ app, port: 3000, dev: true });
```

With `dev` on, errors also reach the browser, not just the server log:

- **Handler and render errors** (in a `ts-on:` / hook handler, in
  `handleUpload`, or in `render()` after an event, a timer, a pub/sub message
  or a join) are sent as an `["x", {...}]` frame with the component id and
  class, the event name, the message and the server stack. The client shows
  them in a small dismissible overlay (newest first, up to five, close with
  ×) and logs them to the browser console.
- **An event with no handler** (a `ts-on:` name that is not an `@Event()`
  method, in `static events`, or registered with `this.on()`) shows the same
  overlay with the fix, instead of only a server warning.
- **A failed initial page render** answers with a 500 page showing the error
  and stack instead of a bare `Internal Server Error`.

The event's loading state still clears: the event's ref is acknowledged after
the error frame, as for any event.

In production (`dev: false`) the browser gets nothing beyond the ack: no
message, no stack, no overlay; the initial render error is a plain 500. The
server log is the same in both modes.

### Error codes

Every error and warning LiveTS reports has a code (`LTS0001` ...) and the
same shape in the server log, the overlay, the JSONL log and thrown
`LiveTSError`s: what happened (component class, event, attribute, route and
source file where known), the fix, the valid options where there is a finite
set, and a link to its section in
[`packages/core/docs/errors.md`](packages/core/docs/errors.md):

```text
[LTS0001] Counter has no event handler 'incremnet'; the event was ignored.
  Fix: Declare it on Counter: decorate the method with @Event(), add 'incremnet' to static events, ...
  Valid handlers on Counter: increment, decrement, setStep. Did you mean 'increment'?
  Docs: https://github.com/magnusbag/livets/blob/main/packages/core/docs/errors.md#lts0001
```

**JSON-lines log (dev only).** With `dev` on, every coded error is also
appended to `.livets/errors.jsonl` (relative to the working directory), one
JSON object per line with `code`, `level`, `title`, `message`, `fix`, `docs`
and, where known, `component`, `event`, `attribute`, `file`, `options`,
`didYouMean`, `stack`. Coding agents and scripts can read it without a
browser. Set `errorLog: 'path/to/file.jsonl'` to move it or `errorLog: false`
to turn it off; production servers never write it.

**Template checks (dev only).** After each render the server scans the HTML
for attributes LiveTS ignores and warns once per component class and
attribute: `phx-*`, `hx-*`, `@click`, `v-on:`, `x-on:`, `on:click`, `wire:`
(LTS0102, naming the LiveTS equivalent), `onclick="increment"` (LTS0106),
`ts-on:` with an unknown event type or modifier (LTS0103, LTS0104), and
`ts-on:click="name"` where `name` is not an allowlisted handler (LTS0105),
so a typo shows up when the page renders, not when someone clicks.

| Code | Level | Title |
| --- | --- | --- |
| [LTS0001](packages/core/docs/errors.md#lts0001) | warn | Event has no handler |
| [LTS0002](packages/core/docs/errors.md#lts0002) | error | Error in event handler |
| [LTS0003](packages/core/docs/errors.md#lts0003) | error | Error in render() |
| [LTS0004](packages/core/docs/errors.md#lts0004) | error | Page failed to render |
| [LTS0005](packages/core/docs/errors.md#lts0005) | error | Error in mount() |
| [LTS0006](packages/core/docs/errors.md#lts0006) | error | Error in upload handler |
| [LTS0007](packages/core/docs/errors.md#lts0007) | error | Error in unmount() |
| [LTS0008](packages/core/docs/errors.md#lts0008) | error | Error in updated() |
| [LTS0009](packages/core/docs/errors.md#lts0009) | error | Error in timer callback |
| [LTS0010](packages/core/docs/errors.md#lts0010) | error | Error in pub/sub handler |
| [LTS0011](packages/core/docs/errors.md#lts0011) | error | Subscribe failed |
| [LTS0012](packages/core/docs/errors.md#lts0012) | error | Broadcast failed |
| [LTS0013](packages/core/docs/errors.md#lts0013) | error | Unsubscribe failed |
| [LTS0014](packages/core/docs/errors.md#lts0014) | warn | Call on an unmounted component |
| [LTS0015](packages/core/docs/errors.md#lts0015) | error | Server feature used outside a LiveTSServer |
| [LTS0016](packages/core/docs/errors.md#lts0016) | error | Invalid navigation target |
| [LTS0017](packages/core/docs/errors.md#lts0017) | error | Invalid pushEvent name |
| [LTS0018](packages/core/docs/errors.md#lts0018) | error | Invalid @Event usage |
| [LTS0019](packages/core/docs/errors.md#lts0019) | error | Invalid upload config |
| [LTS0020](packages/core/docs/errors.md#lts0020) | error | Rendered an unmounted component |
| [LTS0021](packages/core/docs/errors.md#lts0021) | error | Error in component queue |
| [LTS0102](packages/core/docs/errors.md#lts0102) | warn | Attribute from another framework |
| [LTS0103](packages/core/docs/errors.md#lts0103) | warn | Unknown ts-on event type |
| [LTS0104](packages/core/docs/errors.md#lts0104) | warn | Unknown ts-on modifier |
| [LTS0105](packages/core/docs/errors.md#lts0105) | warn | ts-on names no handler |
| [LTS0106](packages/core/docs/errors.md#lts0106) | warn | Inline on* attribute is not a LiveTS binding |
| [LTS0201](packages/core/docs/errors.md#lts0201) | warn | Join rejected: invalid token |
| [LTS0202](packages/core/docs/errors.md#lts0202) | warn | Join rejected: already joined |
| [LTS0203](packages/core/docs/errors.md#lts0203) | warn | Unknown component: token not valid here |
| [LTS0204](packages/core/docs/errors.md#lts0204) | warn | Unknown component: route not registered |
| [LTS0205](packages/core/docs/errors.md#lts0205) | warn | Unknown component: token too old |
| [LTS0206](packages/core/docs/errors.md#lts0206) | error | Component recovery failed |
| [LTS0207](packages/core/docs/errors.md#lts0207) | warn | Event for a component not joined on this connection |
| [LTS0208](packages/core/docs/errors.md#lts0208) | warn | Malformed client frame |
| [LTS0209](packages/core/docs/errors.md#lts0209) | warn | Malformed broker event |
| [LTS0210](packages/core/docs/errors.md#lts0210) | error | Error in broker event handler |
| [LTS0211](packages/core/docs/errors.md#lts0211) | error | Send failed |
| [LTS0212](packages/core/docs/errors.md#lts0212) | warn | Component cannot be recovered |
| [LTS0301](packages/core/docs/errors.md#lts0301) | warn | Rust core not available |
| [LTS0302](packages/core/docs/errors.md#lts0302) | error | Rust broker failed to start |
| [LTS0303](packages/core/docs/errors.md#lts0303) | error | Rust broker failed to stop |
| [LTS0304](packages/core/docs/errors.md#lts0304) | warn | No secret in production |
| [LTS0305](packages/core/docs/errors.md#lts0305) | warn | Secret too short |
| [LTS0306](packages/core/docs/errors.md#lts0306) | error | Connector script missing |
| [LTS0307](packages/core/docs/errors.md#lts0307) | warn | Rust diff failed |
| [LTS0401](packages/core/docs/errors.md#lts0401) | error | StateStore.get failed |
| [LTS0402](packages/core/docs/errors.md#lts0402) | warn | Persisted state unreadable |
| [LTS0403](packages/core/docs/errors.md#lts0403) | error | State not serializable |
| [LTS0404](packages/core/docs/errors.md#lts0404) | error | StateStore.set failed |
| [LTS0405](packages/core/docs/errors.md#lts0405) | error | Upload failed |
| [LTS0406](packages/core/docs/errors.md#lts0406) | warn | Upload temp dir not removed |

## Effects

An `@Event()` handler can be called by the client; a declared effect says
what it may **do** once it runs. LiveTS checks every call against the
declaration, so a wrong line written by an agent (or a person) cannot quietly
reach a new host, write to another table or read a secret.

```typescript
import { LiveView, Event, Effects, html, type MemoryTable } from '@magnusbag/livets-core';

class Checkout extends LiveView<State> {
  static effects = ['db:orders.read']; // every handler, mount and timer of this class

  @Event({ effects: ['db:orders.write', 'net:api.stripe.com'] })
  async pay() {
    const res = await this.fx.fetch('https://api.stripe.com/v1/charges', { method: 'POST' });
    await this.fx.db<MemoryTable<Order>>('orders').update(this.state.id, { paid: res.ok });
  }

  @Effects(['timer']) // lifecycle methods use @Effects
  async mount() {
    this.setState({ orders: await this.fx.db<MemoryTable<Order>>('orders').list() });
    this.setInterval(() => this.refresh(), 5000, { effects: ['net:api.stripe.com'] });
  }
}

new LiveTSServer({ app, effects: { db: new MemoryDb() /* or your adapter */, strict: true } });
```

An undeclared effect throws `EffectViolationError` before any I/O happens. In
development the message says what to add:

```
LTS0601: Checkout.pay used net:evil.example (via this.fx.fetch) without declaring it.
Fix: declare it, e.g. @Event({ effects: ['net:evil.example'] }) on pay(), or add it to static effects. Declared for pay: db:orders.read, db:orders.write, net:api.stripe.com.
```

In production (`NODE_ENV=production`, or `effects: { production: true }`) the
call is blocked the same way, the error is short
(`LTS0601 effect blocked: net:evil.example in Checkout.pay`), and one
structured line per handler and effect is logged. `mode: 'report'` blocks
nothing and only logs, for rolling the feature out on an existing app.

### Vocabulary

| Effect                                  | Allows                                     | Checked at                                               |
| --------------------------------------- | ------------------------------------------ | -------------------------------------------------------- |
| `net:<host>`, `net:<host>:<port>`       | connecting to the host                     | `this.fx.fetch`; global `fetch`, `http(s)`, `net`, `tls` |
| `db:<table>.read` / `.write`            | the `db` adapter's read / write operations | `this.fx.db(name).<op>()`                                |
| `<kind>:<name>.<action>`                | any other adapter (`kv:sessions.read`)     | `this.fx.resource(kind, name).<op>()`                    |
| `fs:<path>.read` / `.write`             | files under the path                       | `this.fx.fs.*`; `fs`, `fs/promises`                      |
| `env:<NAME>`                            | one environment variable                   | `this.fx.env(name)`; `process.env`                       |
| `pubsub:<topic>.publish` / `.subscribe` | `this.broadcast` / `this.subscribe`        | LiveView                                                 |
| `timer`                                 | `this.setTimeout` / `this.setInterval`     | LiveView                                                 |
| `proc:<command>`, `proc:worker`         | starting a child process / worker          | `child_process`, `new Worker`                            |
| anything else (`mail:send`)             | what your app says it means                | `this.fx.run('mail:send', fn)`                           |

`*` matches within a segment (`net:*.stripe.com`, `db:todos.*`), `**` across
`/` (`fs:./uploads/**.write`). A bare `*` is rejected, and so is a typo like
`db:todos.writ`, when the class is defined (`LTS0603`). A handler may use
`static effects` plus its own declaration. Timer and subscription callbacks
get `static effects` plus their own `{ effects }` option, not the effects of
the handler that created them. `render()` may use nothing (`LTS0602`).

Only components that declare something are checked. Set `strict: true` in
production so that a component declaring nothing may also do nothing;
otherwise deleting a declaration also deletes the check.

### Resources

`this.fx.db(name)` and `this.fx.resource(kind, name)` hand out the adapters
you pass to the server. An adapter says which effect each operation needs, and
only those operations are reachable:

```typescript
interface ResourceAdapter<Client> {
  operations: Record<string, string>; // e.g. { list: 'read', get: 'read', insert: 'write' }
  open(name: string): Client;         // the client for one table / bucket
}
```

`MemoryDb` (in core) is an in-memory example. Adapters are trusted: the I/O
they do inside a call (their own database socket) is not checked, but
callbacks you pass into them run in your handler's scope and are.

### What is guaranteed, and what is not

**Guaranteed:** every call through `this.fx`, `this.setTimeout`/`setInterval`,
`this.subscribe` and `this.broadcast` is checked against the running
handler's declaration before it does anything. Code that only ever receives
`this.fx` cannot reach a database, host or file it did not declare.

**Best effort (defense in depth, not a sandbox):** once a checked component
runs, LiveTS also patches global `fetch`, `http(s).request/get`, `net`/`tls`
sockets, common `fs` functions, `process.env`, `child_process` and
`worker_threads.Worker`, and checks them while a handler, `mount()`, timer
or subscription callback runs (tracked with `AsyncLocalStorage`, so promise
continuations and timers started by a handler stay checked). This catches the
likely mistake of calling `fetch` or `fs` directly. It does **not** catch:

- references captured before the patch (`const { readFileSync } = require('fs')`
  at import time; call `installAmbientInterception()` first thing at start-up
  to narrow this);
- work handed to code running outside the handler's async context (a queue or
  pool created at import time, an `AsyncResource` created outside);
- what a child process or worker does once started, native addons, and APIs
  not on the list (`dns`, `dgram`, `http2`, `fs.lstat`, `fs.realpath`, ...);
- a component that overrides `handleEvent`.

These are tested as bypasses in `packages/core/src/__tests__/effects-ambient.test.ts`.
For a hard boundary, run Node with its permission model as well
(`node --permission --allow-net=... --allow-fs-read=...`). It is enforced
below JavaScript but process-wide; declared effects narrow it per handler.

Not checked at all: code outside components (HTTP routes, `server.broadcast`,
start-up code), and unchecked components.

### Testing

```typescript
const view = await mount(Checkout, {}, {
  effects: { db: new MemoryDb(), fetch: async () => Response.json({ ok: true }) }
});
await view.event('pay');
assert.deepEqual(view.effects(), ['net:api.stripe.com', 'db:orders.write']);
```

`view.effects()` lists what the last event used, `view.violations()` every
undeclared effect. A blocked effect fails `view.event()` even when the handler
catches the error. `EffectsOptions.around(call, proceed)` wraps every
`this.fx` call, for recording and replaying sessions.

Cost: one `AsyncLocalStorage` scope per event of a checked component, about
0.6 µs per event on the benchmark machine (~0.4% of an event round trip) (`node bench/effects.mjs`,
[results](bench/RESULTS.md#6-declared-effects-scope-cost-per-event)); unchecked components pay
nothing. Design and rationale: [docs/design/effects.md](docs/design/effects.md).
Example: `examples/counter/src/todo-component.ts`.

## Testing components

`@magnusbag/livets-testing` runs a component without a browser or a server.
It drives the real `LiveView` lifecycle the way `LiveTSServer` does: `mount()`
and the first render, client events through the same allowlist and the same
per-component queue (handler, then render, then diff), renders triggered by
`setState` outside an event (timers, pub/sub), hook pushes, navigation and
`unmount()`. Patches come from the same Rust differ the server uses. It works
with any test runner (`node:test`, Vitest, Jest...); failures are plain
thrown errors.

```bash
npm install --save-dev @magnusbag/livets-testing
```

```typescript
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mount } from '@magnusbag/livets-testing';
import { CounterComponent } from '../counter-component';

test('increments', async () => {
  const view = await mount(CounterComponent, { start: 0 }); // props
  await view.event('increment'); // optional payload: view.event('setStep', { target: { value: '5' } })
  assert.match(view.html(), /Count is positive/);
  assert.equal(view.state.count, 1);
});
```

What a `TestView` gives you:

| | |
|---|---|
| `view.event(name, payload?)` | Sends a client event and waits for its render. Throws if `name` is not a declared handler (the server would log and ignore it) and rethrows handler errors. |
| `view.html()` | The component HTML the client has now (root element with `data-livets-id`). |
| `view.state` | Read-only snapshot of the component state. |
| `view.patches()` | The patch list of the last render, as `[op, target, ...args]` (wire protocol v2). Empty if nothing changed. |
| `view.pushed()` | Every `this.pushEvent(name, payload)` the client received, JSON round-tripped. Pushes made during `mount()` are dropped, as on the server. |
| `view.navigatedTo()` / `view.navigation()` | Target (or full frame) of the last `navigate()`/`redirect()`. |
| `view.advanceTime(ms)` | Managed timers (`this.setTimeout`/`this.setInterval`) use a fake clock by default: this runs every timer due within `ms`, in order, and waits for the renders they cause. `view.clock.pending()` counts live timers. |
| `view.broadcast(topic, payload)` / `view.settle()` | Publish on the view's pub/sub, or wait for pending renders after async work. |
| `view.unmount()` | Unmounts like the server does when the client leaves (runs `unmount()`, clears timers and subscriptions). |
| `view.component` | The component instance. |

Options (third argument of `mount`): `pubsub` to share one adapter between
views (two chat windows talking to each other), `timers: 'real'` to use the
global timers, and `effects` to stub `this.fx` (`{ db, fetch, resources }`)
and pick the mode. `view.effects()` lists the effects the last event used, and
`view.violations()` every undeclared one (see [Effects](#effects)). See `examples/counter/src/__tests__/components.test.ts` for
tests of every example component.

### Components as state machines: schemas, invariants, explore()

A component can declare the shape of its state, the shape of each event's
payload and the rules that must always hold. LiveTS then checks them on every
event, and `explore()` sends random event sequences at the component to find
a sequence that breaks one of them. A failure comes back shrunk to the
shortest sequence. Schemas are any [Standard Schema](https://standardschema.dev)
(zod, valibot, arktype), and LiveTS core depends on none of them.

```typescript
import { LiveView, Event, html, type InferOutput, type Invariants } from '@magnusbag/livets-core';
import { z } from 'zod';

const State = z.object({ todos: z.array(z.object({ id: z.number(), text: z.string() })), draft: z.string() });
type State = InferOutput<typeof State>;

const DraftInput = z.object({ target: z.object({ value: z.string().max(120) }) });

export class Todos extends LiveView<State> {
  static stateSchema = State;                       // checked after every handler (dev, tests)
  static invariants: Invariants<State> = {          // ditto; names appear in errors
    noBlankTodos: s => s.todos.every(t => t.text.trim() !== '')
  };

  // Validated before the handler runs, in every environment; the parameter type
  // must accept the schema's output, or the decorator fails to compile.
  @Event({ payload: DraftInput }) updateDraft(e: InferOutput<typeof DraftInput>) { ... }
  @Event() add() { ... }
}
```

| Check | When | On failure |
| --- | --- | --- |
| Payload against `@Event({ payload })` (or `@Event('alias', { payload })`) | Every event, also in production. The handler gets the schema's output (coerced, transformed). | The handler does not run. The server logs the error; tests throw. |
| State against `static stateSchema` | After `mount()` and every handler or server-initiated update, in dev and tests | `LiveTSCheckError` |
| `static invariants` | Same as the state schema | `LiveTSCheckError` |
| Pure `render()` | Every render in dev and tests: renders twice and compares, and checks that render neither changes the state nor calls `setState` | `LiveTSCheckError` |

"Dev" means `NODE_ENV !== 'production'`; `LIVETS_CHECKS=1` or `0` overrides it.
`@magnusbag/livets-testing` always turns the checks on. A `LiveTSCheckError`
has `kind` (`payload`, `state`, `invariant` or `impure-render`),
`component`, `event`, `invariant` and `issues` (`{ path, message }`). Its
message names all of them plus a one-line fix:

```
Todos: invariant 'noBlankTodos' failed after event 'add' (state: {"todos":[{"id":1,"text":" "}],"draft":""})
  - (root): invariant 'noBlankTodos' is false
  Fix: change event 'add' so 'noBlankTodos' holds, or fix the invariant if the rule changed
```

**Exploring.** `explore()` mounts the component through the same path as
`mount()`, with a fake clock and the real differ. It then sends random
sequences of its `@Event()` handlers. Payloads are generated from the
payload schemas, using the JSON Schema the library exposes through Standard
JSON Schema (zod ≥ 4.2 and arktype do), and strings include blank, padded and
numeric edge cases. Any check failure, or any error a handler throws, counts
as a failure.

```typescript
import { explore, assertExplore } from '@magnusbag/livets-testing';

test('Todos keeps its invariants', async () => {
  await assertExplore(Todos, { runs: 200, maxSteps: 20, seed: 1 }); // throws the report on failure
});

const result = await explore(Todos, { seed: 1 });
result.ok;          // false
result.failure;     // { kind, invariant, steps: [{ event, payload }], stateBefore, stateAfter, seed, message }
result.report();    // readable report, below
JSON.stringify(result); // the same as JSON
```

```
explore(Todos): invariant 'noBlankTodos' broken after 2 steps (seed 1, 179 sequences tried, shrunk)

Steps:
  1. updateDraft {"target":{"value":" "}}
  2. add {"type":"add","target":{"tagName":"button","value":"","checked":false,"dataset":{}}}

State before step 2: {"todos":[],"draft":" "}
State after step 2:  {"todos":[{"id":1,"text":" "}],"draft":""}

Error: ...

Replay as a test:
  const view = await mount(Todos);
  await view.event("updateDraft", {"target":{"value":" "}});
  await view.event("add", {"type":"add", ...});
```

Options: `runs` (default 100), `maxSteps` (20), `seed` (random; the
report always prints the one it used), `props`, `events` (send only these),
`payloads` (fast-check arbitraries by event name; these override the schema,
for example to aim ids at existing items or for a schema without JSON Schema
support), `time: { maxMs }` (also mix in `@time` steps that fire timers), and
`quiet` (default `true`, silences the component's console while exploring).
Handlers without a payload schema get a `ts-on:click` payload with an empty
value. Limits: one component at a time, no pub/sub messages or uploads,
async handlers run one after another, and `Math.random()` in handlers makes
results hard to reproduce. `examples/counter/src/todo-machine-component.ts` and
`src/__tests__/explore.test.ts` show a full example, and
[docs/design/state-machines.md](docs/design/state-machines.md) explains the
design.

## Session replay

Component state lives on the server and every change to it goes through a
handler, so LiveTS can record a session and run it again. Outside production,
`LiveTSServer` writes one JSONL trace per component to `.livets/traces/`: mount
props, every event with its payload, managed-timer fires, pub/sub messages,
upload completions, and the values of `this.ctx.now()`, `this.ctx.random()` and
`this.ctx.id()`. After each step it records a checksum of the state and the
HTML (plus the state itself, to show a diff). Format, privacy and limits:
[docs/design/session-replay.md](docs/design/session-replay.md).

Take time, randomness and ids from `this.ctx` so replays are exact. In
development LiveTS warns once per component when component code calls
`Date.now()`, `new Date()` or `Math.random()` directly:

```typescript
@Event() roll() {
  this.setState({ value: this.ctx.randomInt(1, 6), at: this.ctx.now(), id: this.ctx.id() });
}
```

Get a trace with `server.exportTrace(componentId)`, `server.getTracePath(id)`,
or (in development) `GET /livets/trace/<componentId>` with the component's join
token in the `X-LiveTS-Token` header. When a handler throws, the server logs the
path of the trace. Then replay it in Node:

```typescript
import { replay, toRegressionTest } from '@magnusbag/livets-testing';

const result = await replay('.livets/traces/<id>.jsonl', { components: [CounterComponent] });
if (!result.ok) console.log(result.divergence!.message);
// Step 5 (event 'decrement'): state differs from the recording
//   count: recorded -3, replay 1
```

`replay()` mounts the component through the same path as `mount()`, adopts the
recorded component id, fires timers in the recorded order, delivers the
recorded pub/sub messages and feeds `this.ctx` the recorded values. It stops at
the first step whose state or HTML differs from the recording, or that throws
when the recording did not (or the reverse), and reports the step and a diff.

Once the bug is fixed, turn the trace into a test that pins the fixed behaviour:

```bash
npx tsx node_modules/.bin/livets trace to-test bug.jsonl \
  --import src/counter-component.ts#CounterComponent --out src/__tests__/bug.test.ts
npx tsx node_modules/.bin/livets trace replay bug.jsonl --import src/counter-component.ts
npx livets trace show bug.jsonl   # list the steps
```

`toRegressionTest(trace, { importFrom, components })` does the same from code.

Options (`new LiveTSServer({ record: { ... } })`): `dir`, `sample` (0..1 of
components), `redact` (key names, default `password`, `token`, `secret`,
`cookie`, `cvv` and similar, or a function), `snapshots` (`'hash'`, `'state'`
default, `'full'` adds the HTML), `maxBytes` per trace (5 MB) and `maxFiles`
(500). `record: false` or `LIVETS_RECORD=0` turns recording off; in production
it is off unless you set `record` or `LIVETS_RECORD=1`. Recording costs about
10 µs of server CPU per event (see the pull request's bench numbers).

## Dev tools: introspection for agents and humans

In development a LiveTS server records what each live component does and
exposes it twice: as an **MCP server** that coding agents (Claude Code, Codex)
call, and as an **in-page DevTools panel** for people. Both read the same
in-memory record, so an agent and a human looking at the same page see the same
thing.

What is recorded, per component, in a bounded ring buffer (100 entries per
component, 200 components, 200 errors server-wide; payloads and patch lists
over 2 KB are kept as a truncated preview):

- mounts (route, props, first render time) and joins/leaves/disconnects
- every event: name, payload, source (`client`, `hook`, `devtools`), handler,
  render and diff time in ms, patch count, patch frame bytes and the patch ops
- server-initiated renders (timers, pub/sub, `setState` outside events),
  hook pushes, navigation, uploads, unmounts
- errors: thrown handlers, `render()`, `mount()`, timers, pub/sub handlers,
  uploads, state-store failures, and **rejected events** (an event name the
  component does not declare), with the list of valid handlers

Live queries read the server's own maps: connections, mounted components,
current state, last rendered HTML.

### On in dev, off in production

Dev tools are on by default unless `NODE_ENV=production`. In production they are
always off: the introspector is never constructed, no route is registered, no
script is added to pages, and the hot path only checks one `undefined` field.

```ts
new LiveTSServer({ app, devtools: false });                    // off in dev too
new LiveTSServer({ app, devtools: { panel: false } });         // MCP only, no badge
new LiveTSServer({ app, devtools: { activityLimit: 500 } });   // bigger buffers
// LIVETS_DEVTOOLS=0 turns the default off without code changes
```

All dev routes answer **local requests only**: the peer address must be
loopback, the `Host` header must be `localhost`, `127.0.0.1` or `[::1]`
(blocks DNS rebinding), an `Origin` header must be a loopback origin (blocks
other sites open in your browser), and POSTs must be `application/json`.

### MCP endpoint for agents: `/_livets/mcp`

A Streamable HTTP MCP server on the app's own port (stateless JSON-RPC: every
POST gets one JSON response; it is a small dependency-free implementation of
the tools subset of MCP, checked against the official TypeScript SDK client).

| Tool                  | What it returns                                                                                               |
| --------------------- | ------------------------------------------------------------------------------------------------------------- |
| `list_components`     | Mounted components (id, class, route, props, joined or not, event/error counts) and the WebSocket connections |
| `get_component_state` | Current `this.state`, props, and `eventHandlers`: the exact event names the component accepts                 |
| `get_component_html`  | The last rendered HTML, i.e. what the browser's DOM was patched to                                            |
| `get_recent_activity` | The activity log (filter by component, `kinds`, `sinceSeq` cursor, `limit`)                                   |
| `get_errors`          | Recent errors with the failing step, message and a short stack                                                |
| `list_routes`         | Registered routes and their component classes                                                                 |
| `dispatch_event`      | Runs an event on a live component as if the browser sent it, then returns its activity, new state and HTML    |

`dispatch_event` goes through the same queue, handler, render and diff as a
browser event, and a joined browser gets the patches, so you can watch an agent
reproduce a bug. Component ids accept a unique prefix of 4+ characters. Bad
input (unknown id, misspelled handler) comes back as a tool error that lists
the valid choices.

Add it to **Claude Code** (with the dev server running; replace 3000 with your port):

```bash
claude mcp add --transport http livets http://localhost:3000/_livets/mcp
```

Add it to **Codex** (`codex mcp add livets --url http://localhost:3000/_livets/mcp`,
or in `~/.codex/config.toml`):

```toml
[mcp_servers.livets]
url = "http://localhost:3000/_livets/mcp"
```

A typical agent loop: `list_routes` → open the route (or ask the user to) →
`list_components` → `get_component_state` → `dispatch_event` → `get_errors` /
`get_recent_activity` to see what the handler, render and diff did.

### DevTools panel for humans

Dev pages get a small **LiveTS** badge in the bottom-right corner. Click it or
press **Alt+Shift+L** to open the panel; the panel script
(`/_livets/devtools.js`) is only fetched then. It shows:

- the component tree: this page's components first, then other connections
  (hover one to outline it in the page)
- the selected component's state (JSON) and valid event handlers
- recent activity with handler, render and diff time, patch count and bytes
- the payload and patch ops of the selected activity row

It is plain DOM in a shadow root (page CSS does not affect it), polls the dev
endpoints twice a second while open, and stays open across reloads in the same
tab. A browser extension (a DevTools tab instead of an in-page panel) is a
possible follow-up.

### Overhead

`node bench/devtools.mjs` runs the round-trip and throughput benchmarks
against three server modes, interleaved: `production` (`NODE_ENV=production`),
`off` (`devtools: false`) and `on`. Results on a
shared, busy 16-core laptop (load average 6–16 from other jobs), raw JSON in
[`bench/results/devtools-026445f/`](bench/results/devtools-026445f/):

| Mode                      | Introspector constructed | In-process event (handler + render + Rust diff) | WS round trip p50 / p99 | Throughput, 10 clients |
| ------------------------- | ------------------------ | ----------------------------------------------- | ----------------------- | ---------------------- |
| `production`              | no                       | 70.8 µs                                         | 0.191 / 0.327 ms        | 11,560 events/s        |
| `off` (`devtools: false`) | no                       | 70.2 µs                                         | 0.169 / 0.270 ms        | 12,408 events/s        |
| `on`                      | yes                      | 79.6 µs (+9.4 µs, +13%)                         | 0.176 / 0.314 ms        | 11,195 events/s        |

Recording costs about 9 µs per event (timestamps plus one ring-buffer write;
payloads and patch frames are converted only when someone reads them). Over the
wire that is within noise: `production` and `off` run identical code, and they
differ by up to 13% between runs here. In production the introspector is never
constructed, so the cost there is zero by construction (a unit test checks
that nothing is constructed, routed or injected).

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
| No-op event (state unchanged), p50 / p99    | 0.084 / 0.151 ms, no render/diff  |
| Chat burst: 100 pub/sub messages at once    | 1 render + 1 patch per component  |

Unchanged state skips the render, and server-initiated updates in the same
event-loop turn share one render ([Skipped renders](#skipped-renders)). In the
chat burst benchmark (20 clients, 100 messages a second arriving at once)
coalescing cut the frames from 10,000 to 100 and server CPU from 43% to 1%;
see `bench/RESULTS.md` for the steady-rate and `renderBatchMs` numbers. Those
two rows were measured on 2026-12-21 on a busier machine than the rows above.

Diff time grows roughly linearly with the component's HTML size (about 65 µs
per 1,000 characters). Components of 4,096 characters or more
(`asyncDiffThreshold`) are diffed on a libuv worker thread, so they no longer
block the event loop. Smaller ones stay on the main thread, where a diff takes
under ~0.3 ms and avoids the thread hop. With four clients updating 1000-row
lists, this took the server's event-loop delay p99 from 1.66 s to 1.6 ms and
raised throughput from 489 to 1,401 updates/s. GET `/` p99 went from 1.66 s to
0.9 ms ([section 6 of the results](bench/RESULTS.md#6-sync-vs-async-diffs-benchasync-diffmjs-v2--8403f9b)).

```ts
new LiveTSServer({
  app,
  asyncDiffThreshold: 4096 // default; 0 = every diff async, Infinity = never
});
```

Async diffs use libuv's thread pool (`UV_THREADPOOL_SIZE`, default 4), shared
with `fs` and `dns.lookup`. A component's diffs still apply in order: each
render waits for its diff before the component's next event runs.
Rendering (`render()`, your code) stays on the main thread. For the benchmark
components it costs 2–6% of the diff, so it is not the bottleneck. If it
becomes one, run more processes (see below). Add `ts-key` to list items that
can be inserted or removed in the middle, so the differ sends one insert or
remove instead of shifting every row's text.

## Dev reload (`livets dev`)

`livets dev` runs your app, watches the project and applies each edit without
reloading the browser. Component state survives:

```bash
npx livets dev src/index.ts      # the counter example: npm run dev
```

| You change                                     | What happens                                                                                     |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| a `.css` file                                  | browsers re-fetch same-origin stylesheets; nothing re-renders                                    |
| a module that only exports `LiveView` classes  | the classes are swapped in the running process; live components re-render with their state kept |
| anything else (routes, helpers, config)        | the app drains and restarts; browsers reconnect and components are restored with their state    |

The page is never reloaded, so scroll position, focus and client-side state
stay too. Each reload prints one line that tools and agents can wait for:

```
[livets] start ok 840ms
[livets] reload ok 18ms hot src/counter-component.ts
[livets] reload ok 12ms css src/style.css
[livets] reload ok 912ms restart src/index.ts
[livets] reload failed src/counter-component.ts:14 Expected ";" but found "count"
```

The format is `[livets] reload ok <ms>ms <hot|css|restart> <files>` or
`[livets] reload failed <file>[:<line>] <message>`, one line, paths relative
to the working directory. `GET /livets/dev/status` returns the same as JSON
(`seq`, `status`, `mode`, `files`, `file`, `line`, `message`, `ms`); `seq`
goes up by one per reload, so you can note it before an edit and poll until it
changes. If the app fails to start, the runner answers that endpoint itself
(and 503 for every other path) until the next change.

How it works:

- The runner turns on the server's `devReload` option in the process it starts
  and passes one `LIVETS_SECRET` to every restart, so join tokens stay valid.
  `devReload` is **off everywhere else**: a server started any other way writes
  no state to disk and swaps nothing. It is separate from `dev` (the error
  overlay), and with `NODE_ENV=production` it cannot be turned on: the option
  is ignored and `livets dev` refuses to run.
- With `devReload` on, every component's state is saved (children included),
  not just that of `static persist = true` classes, to a file-backed store in
  the OS temp dir (or your `stateStore`), and written out when the app drains.
  After a restart each component is re-mounted from its token and its state
  restored. Shared stores keep their values the same way.
- A hot swap builds a new instance of the new class with the same id and
  props, runs `mount()`, copies the old state in, renders, unmounts the old
  instance and sends the client an ordinary diff. Timers and subscriptions are
  re-created by the new code.
- **When the state no longer fits**, the component is mounted fresh instead,
  and both the server log and the browser console say why, for example
  `[livets] dev: Counter state no longer fits (added: label), mounted fresh`.
  Saved state fits when it has the same keys as the fresh state, with the
  same kind of value for each (string, number, boolean, array, object; `null`
  matches anything), and renders without throwing.
- A syntax or load error in a swapped module leaves the old code running and
  prints `reload failed`.

Limits: hot swap needs a module whose runtime exports are all `LiveView`
classes; a module that also exports a constant, a `Map` or a helper restarts
instead, because other modules hold the old values. So does one that exports a
`LiveComponent` (its parents import it) or defines a store. A subclass in another file
keeps the old base class until that file changes. `livets dev` needs Node 20+
and `tsx` installed in the project. Design notes:
[`docs/design/dev-reload.md`](docs/design/dev-reload.md).

Without the runner, any watcher (`node --watch`, `tsx watch`) still gets
restarts with state kept, if the app passes `devReload: true`, sets a fixed
`secret` and calls `server.close({ drain: true })` on `SIGTERM` (see
[Graceful shutdown](#graceful-shutdown-drain)).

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
  broker (e.g. Redis) and give every node the same configuration. Presence
  uses the same adapter, so "who's online" spans all nodes.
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
- **Todos (state machine)** (`/todo-machine`): a component with state and payload schemas and invariants, explored by `src/__tests__/explore.test.ts`.
- **Fixtures** used by the e2e suite, each a small working example:
  - `/fixtures/clock`: a timer-driven clock; `/fixtures/chat?room=…&name=…`: pub/sub chat with a "who's online" list (open it in two browsers)
  - `/fixtures/hooks`: a client hook drawing a widget inside `ts-update="ignore"`
  - `/fixtures/nav-a` and `/fixtures/nav-b`: live navigation
  - `/fixtures/slow` and `/fixtures/upload`: loading states and file uploads
  - `/fixtures/restart`: recovery after a restart (see `e2e/restart.spec.ts`)
  - `src/fixtures/dev-app`: a tiny app the dev reload suite runs with `livets dev` (see `e2e/dev-reload.spec.ts`)
  - `/fixtures/ratelimit`: a rate-limited handler; `/metrics` serves Prometheus metrics

## Editor support

`packages/vscode` is a VS Code extension (not published; build the `.vsix`
with `npm run package -w packages/vscode`). It highlights HTML inside
`` html`...` `` templates and the `ts-*` attributes in them, and adds
snippets for a component, an event handler and a client hook.

Its checks live in a TypeScript language service plugin, `livets-ts-plugin`,
so any editor or agent LSP integration that uses tsserver gets them. Inside a
LiveView class's templates it completes `ts-*` attributes, `ts-on:` events,
modifiers and handler names (from `@Event()` methods, in both
`ts-on:click="name"` and `ts-on:click=${this.handler('name')}`), reports
unknown handlers (with a "did you mean"), attributes and modifiers, and jumps
from a handler name to its method. See
[packages/vscode/README.md](packages/vscode/README.md) for the diagnostics
and for setting it up in other editors.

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
npm test                          # Rust tests, then the TypeScript unit tests below
cd packages/core && npm test      # core tests (node:test via tsx)
cd packages/testing && npm test   # @magnusbag/livets-testing
cd examples/counter && npm run test:unit  # example component tests (no browser)
npm run test:e2e                  # Playwright suite (examples/counter/e2e)
npm run test:create               # npm create livets end to end (after npm run build)
```

`test:create` packs the workspace packages, scaffolds both templates with the
packed CLI, installs them from the tarballs, then type-checks, builds and
starts each app. It needs network access for the templates' other
dependencies (hono, tsx, typescript).

### Agent evals

`evals/` holds tasks that measure how well AI coding agents build with LiveTS
(for example with and without an `AGENTS.md`). `npm run eval:reference` checks
the graders against reference solutions and runs in CI; agent runs are manual
and cost money. See [`evals/README.md`](evals/README.md).

### Running examples

```bash
npm run dev        # builds, then runs the counter example with livets dev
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
