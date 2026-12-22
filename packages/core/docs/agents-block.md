# LiveTS {{version}}: rules for coding agents

This is NOT Phoenix LiveView, htmx, Svelte, Vue, Alpine or React. LiveTS is new
and probably not in your training data: do not guess its API. Before writing
LiveTS code, read the topic file below that matches the task. The docs match
the installed version ({{version}}) and live in
`node_modules/@magnusbag/livets-core/docs/`.

## How it works

A component is a TypeScript class extending `LiveView`, rendered on the
server. The browser connector (`/livets/connector.js`, loaded by the page
layout) sends DOM events over a WebSocket; the server runs the handler,
re-renders, diffs in Rust and sends DOM patches. There is no client-side
component code, no JSX, no virtual DOM, no fetch calls for UI state.

## Component skeleton

```ts
import { LiveView, Event, html } from '@magnusbag/livets-core';

export class Counter extends LiveView {
  mount() {
    this.setState({ count: 0 });
  }
  render() {
    return html`<div>
      <p>${this.state.count}</p>
      <button ts-on:click="increment">+1</button>
    </div>`;
  }
  @Event() increment() {
    this.setState({ count: this.state.count + 1 });
  }
}
// server.ts: server.registerComponent('/', Counter);
```

## Core rules

1. `render()` returns exactly ONE root element built with the `html` tag.
   Two top-level elements break patching.
2. Change state only with `this.setState({...})`; never assign `this.state.x`.
3. Only allowlisted methods are callable from the browser. Use `@Event()` on
   the method (canonical; needs `"experimentalDecorators": true` or TC39
   decorators). Alternatives: `static events = ['name']`, `this.on(name, fn)`.
   An undeclared handler is rejected with a console warning, not an error.
4. Bind events with `ts-on:<event>="methodName"`. Only `click`, `input`,
   `change`, `submit` are delegated in {{version}}. Modifiers: `.prevent`,
   `.stop`, `.once` (`submit` always prevents default).
5. Handlers get `payload.target.value`, `.checked`, `.tagName`. A form
   `submit` sends NO field values: keep inputs in state with
   `ts-on:input` and read state in the submit handler.
6. `html` escapes interpolations. `raw()` inserts trusted HTML only.
   ``${cond && html`...`}`` renders nothing for false/null/undefined.
7. Use `this.setInterval` / `this.setTimeout` / `this.subscribe` (cleaned up
   on unmount), never the globals inside a component.
8. Props come from the URL query string only (`this.props`, all strings).
9. Server push needs nothing extra: `setState` from a timer or pub/sub
   handler re-renders and patches the open page.

## Wrong guesses to avoid

| Do not write                                   | Write instead                              |
| ---------------------------------------------- | ------------------------------------------ |
| `phx-click`, `@click`, `on:click`, `onClick`   | `ts-on:click="handler"`                    |
| `hx-post`, `hx-get`, `fetch()` for UI updates  | a `ts-on:` event + `@Event()` handler      |
| `phx-change` / `phx-submit`                    | `ts-on:change` / `ts-on:submit`            |
| `phx-hook`, `phx-update="ignore"`              | `ts-hook="Name"`, `ts-update="ignore"`     |
| `live_redirect`, `<Link>`, `push_navigate`     | `<a href="/x" ts-nav>`, `this.navigate()`  |
| `phx-debounce`, `phx-disable-with`             | `ts-debounce="300"`, `ts-disable-with="…"` |
| `this.state.count++`, `useState`, signals      | `this.setState({ count })`                 |
| `handle_event`, `assign(socket, ...)`          | `@Event()` method, `this.setState`         |
| `ts-on:keydown`, `ts-on:blur`, `.enter`        | not supported in {{version}}               |
| JSX / `.tsx` components                        | `html` tagged template strings             |

## Attribute vocabulary

`ts-on:<event>[.prevent][.stop][.once]`, `ts-key` (stable list identity),
`ts-nav` (live link), `ts-hook="Name"`, `ts-update="ignore"`,
`ts-debounce="ms"` / `ts-throttle="ms"` (on `ts-on:input`),
`ts-disable-with="text"`, `ts-upload="name"`. The class `ts-loading` and
`aria-busy` are set automatically while an event is in flight.

## Component API (inside a LiveView)

`mount()`, `render()`, optional `updated()`, `unmount()`;
`setState`, `getState`, `this.props`, `getComponentId()`;
`setInterval`, `setTimeout`, `clearTimer`; `subscribe(topic, fn)`,
`broadcast(topic, payload)`; `pushEvent(name, payload)` (to client hooks);
`navigate(path)`, `redirect(url)`; `allowUpload(name, cfg)` +
`handleUpload(name, files)`; `static persist = true` + `serializeState()`.

## Topic docs (read before coding that area)

Under `node_modules/@magnusbag/livets-core/docs/`:

- `components.md`: components, `html`, `raw`, `classNames`, lifecycle
- `events.md`: `ts-on:` events, payloads, modifiers, forms
- `state.md`: state, timers, server push
- `pubsub.md`: pub/sub between users, several nodes
- `hooks.md`: client JS hooks, `ts-update="ignore"`
- `navigation.md`: `ts-nav`, `navigate`, `redirect`, page layout
- `loading-states.md`: `ts-loading`, debounce, `ts-disable-with`
- `uploads.md`: file uploads
- `testing.md`: testing components
- `deploy.md`: server options, proxy, `secret`, drain, persistence
- `errors.md`: log messages and what they mean

## Commands

Check generated project scripts in `package.json`; scaffolds have
`npm run dev`, `npm run build`, `npm run typecheck`, `npm start`.
`npx livets dev src/server.ts` (Node 20+, tsx) applies edits to open pages with
component state kept. After an edit, wait for its next `[livets] reload ok …` or
`[livets] reload failed <file>:<line> …` line, or poll `/livets/dev/status`
until `seq` changes. After
upgrading LiveTS, run `npx livets agents-md` to refresh this block.
