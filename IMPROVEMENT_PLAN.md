# LiveTS Improvement Plan

What LiveTS can do today, what is left, and in which order. Keep this file in
step with the code: tick an item only when it is merged on `main`, and link the
PR.

_Last reviewed: December 2026 (after PR #5)_

---

## Where we are

### Shipped

| Area                     | What exists                                                                                                                                            | Where                                                    |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------- |
| Rendering and diffing    | html5ever tree diff in Rust; keyed children via `ts-key`, else `id`, else tag position                                                                 | `packages/rust-core/src/differ.rs`                       |
| Transport                | Rust WebSocket broker, frame parsing in Rust, v2 array protocol, HTML cache in Rust (TS `Map` fallback)                                                | `broker.rs`, `parser.rs`, `cache.rs`, `core/protocol.ts` |
| Events                   | `click`, `input`, `change`, `submit` delegated on `document`                                                                                           | `client/src/connector.ts`                                |
| Event modifiers          | `.prevent`, `.stop`, `.once`                                                                                                                           | `connector.ts`                                           |
| Rate control             | `ts-debounce="ms"`, `ts-throttle="ms"` (leading + trailing)                                                                                            | `connector.ts`                                           |
| Security                 | Signed join tokens, handler allowlist (`@Event`, static `events`, `this.on()`), one connection per component                                           | `join-token.ts`, `decorators.ts`, `server.ts`            |
| Server-initiated updates | `setState` pushes, managed timers, pub/sub (`InMemoryPubSub`, pluggable `PubSubAdapter`)                                                               | `live-view.ts`, `pubsub.ts`                              |
| JS interop               | Client hooks (mounted/updated/destroyed, `pushEvent`, server → hook pushes), `ts-update="ignore"` regions                                              | `connector.ts`                                           |
| Navigation               | `ts-nav` links swap views over the open socket; server-side `navigate`                                                                                 | `connector.ts`, `server.ts`                              |
| Loading states           | Event refs and acks, `ts-loading` class, `ts-disable-with`                                                                                             | `connector.ts`, `server.ts`                              |
| File uploads             | Streamed HTTP uploads tied to a component                                                                                                              | `core/src/uploads.ts`                                    |
| Deploys and scaling      | Stateless recovery after restart or on another node, optional `StateStore` persistence, graceful drain, multi-node via pub/sub                         | `server.ts`, `state-store.ts`                            |
| Type safety              | `strict` TypeScript in core                                                                                                                            | `packages/core/tsconfig.json`                            |
| Tests and CI             | Rust tests (`cargo test`, ava), core unit tests (`tsx --test`, ~10 files), Playwright e2e on the counter example, blocking lint/format in CI           | `.github/workflows/ci.yml`                               |
| Dev reload               | `livets dev`: CSS reload, in-place component swap, restart with state kept, `[livets] reload …` lines and `/livets/dev/status` (PR #26, pending merge) | `core/src/dev*.ts`, `docs/design/dev-reload.md`          |
| Benchmarks               | Reproducible suite: round trip, throughput, diff, render                                                                                               | `bench/`, `bench/RESULTS.md`                             |

Current numbers (Ryzen 7 5800H, loopback, see `bench/RESULTS.md`): event round
trip p50 0.15 ms, ~13,800 events/s per Node process, 1000-row list diff 1.6 ms,
counter patch frame 65 B.

### Known gaps in what is shipped

- **`.stop` is likely a no-op.** Every listener sits on `document`, and only the
  closest `ts-on:` binding fires, so stopping propagation at `document` changes
  nothing. Either define what it should mean (stop the search for outer
  bindings? stop the native event before page scripts see it?) or remove it.
- **No `.capture`.** It needs the listener registered in the capture phase.
- **The client has no unit tests.** It is covered only through e2e.
- **Error reporting is `console.error`.** Handler, render and recovery errors are
  logged on the server; the browser gets nothing it can show.

---

## Next up

Ordered by value for the effort. Each item should be one PR with tests.

### 1. More events

Today only four event types are delegated (`DELEGATED_EVENTS` in
`connector.ts`). Add, in this order:

1. **Keyboard:** `keydown`, `keyup`. These bubble, so add them to the
   delegated list. Send `key` (and modifier state) with the event.
2. **Focus:** `focus` and `blur` don't bubble. Listen for `focusin` / `focusout`
   (or `focus`/`blur` in the capture phase) and map them back to
   `ts-on:focus` / `ts-on:blur`.
3. **Pointer, as needed:** `mouseenter`/`mouseleave` don't bubble and fire
   often. Only add them with throttling by default, or leave them to client
   hooks.

Leave touch, drag-and-drop, clipboard, media and window events to client hooks
unless a real app needs them. Every delegated event costs a listener and,
if bound, a round trip.

**Done when:** e2e covers a keyboard and a focus binding; the README event table
lists every supported type.

### 2. Key and capture modifiers

```html
<input ts-on:keydown.enter="search" />
<input ts-on:keydown.escape="clear" />
<input ts-on:keydown.ctrl.enter="submit" />
<div ts-on:click.capture="track"></div>
```

- Key filters: `.enter`, `.escape`, `.space`, `.tab`, arrow keys; system
  modifiers `.ctrl`, `.shift`, `.alt`, `.meta`. Filter on the client so
  non-matching keys never reach the server.
- `.capture` (see gaps above), and settle what `.stop` means.

### 3. Errors you can see in development

- A `dev` option on `LiveTSServer` (default from `NODE_ENV`).
- In dev, send handler and render errors to the browser (component, event,
  message, server stack) and show them in an overlay. In production, send
  nothing beyond a generic failure.
- Clear errors for the common mistakes: a `ts-on:` handler that isn't
  allowlisted, an unknown component on join, a render that throws.

### 4. Client unit tests

Add a DOM test runner (e.g. `happy-dom` with `node --test`) for patch
application, binding lookup, modifiers, debounce/throttle and hooks. Run it in
CI next to the core tests.

### 5. Component testing helpers

A small `@magnusbag/livets-testing` package so apps can test components without
a browser:

```typescript
const view = await mount(Counter, { count: 0 });
await view.event('increment');
expect(view.html()).toContain('1');
```

It drives the real `LiveView` lifecycle and diff, so tests see the same output
the client would.

### 6. Project scaffolding

`npm create livets` with one or two templates (the counter, and a page with
navigation and pub/sub). Skip `generate component` until people ask for it.

---

## Later

Worth doing, but not before the items above. Start each with a short design
note in an issue.

**Developer experience**

- Dev reload follow-ups (see `docs/design/dev-reload.md`): a browser error
  overlay, re-swapping subclasses defined in other files.
- VS Code support for `ts-on:` and other `ts-*` attributes (completion,
  go to handler).
- DevTools panel: component list, state, WebSocket frames.

**Performance**

- Skip render when state is unchanged (shallow compare on `setState`).
- Batch several patches for one component in the same tick into one frame.
- Move diffing off the main JS thread for large components (worker or async
  napi task). The README already notes diffs block the event loop.

**Components and state**

- Child components / composition (slots).
- Shared stores across components on one connection.
- Presence on top of pub/sub.

**Production**

- Rate limiting per connection and per handler.
- Input validation helpers for event payloads (schema in, typed payload out).
- Metrics hooks: event latency, render time, diff size, connection count.

## Not planned

Dropped from the earlier plan because they don't fit a server-rendered
framework or are better left to the app:

- Binary wire protocol: frames are already small (65 B for a counter); revisit
  only if benchmarks show JSON parsing as a bottleneck.
- Client-side template caching, portals, refs (use client hooks), client-side
  `localStorage` state persistence.
- `@Memoized` / `@Cache` decorators on `render()`: plain memoization in user
  code does the same.
- Tailwind and auth wrappers: LiveTS works with any CSS and sits on Hono, whose
  middleware already covers auth.
