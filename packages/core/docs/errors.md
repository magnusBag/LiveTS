# LiveTS error codes

Every error and warning LiveTS logs has a code. Each log line has this shape:

```text
[LTS0001] Counter has no event handler 'incremnet'; the event was ignored.
  Fix: Declare it on Counter: decorate the method with @Event(), ...
  Valid handlers on Counter: increment, decrement. Did you mean 'increment'?
  Docs: https://github.com/magnusbag/livets/blob/main/packages/core/docs/errors.md#lts0001
```

Where an error shows up:

- **log**: the server's console (`console.error` for errors, `console.warn` for warnings), in every mode.
- **overlay**: the browser's error overlay, only with `dev: true` (the default unless `NODE_ENV=production`).
- **JSONL**: one JSON object per line in `.livets/errors.jsonl` (option `errorLog`), only in dev. Fields: `time`, `level`, `code`, `title`, `message`, `fix`, `docs`, and where known `component`, `componentId`, `event`, `attribute`, `route`, `file`, `options`, `optionsLabel`, `didYouMean`, `cause`, `stack`.
- **thrown**: a `LiveTSError` with `code` and `record`; its message has the same lines as the log.

Read the log without a browser:

```bash
tail -n 20 .livets/errors.jsonl | jq -r '"\(.code) \(.message)\n  fix: \(.fix)"'
```

Ranges: LTS00xx components and events, LTS01xx templates (dev-only checks; LTS0101 is reserved), LTS02xx connections and joins, LTS03xx server setup, LTS04xx state and uploads.

| Code | Level | Title |
| --- | --- | --- |
| [LTS0001](#lts0001) | warn | Event has no handler |
| [LTS0002](#lts0002) | error | Error in event handler |
| [LTS0003](#lts0003) | error | Error in render() |
| [LTS0004](#lts0004) | error | Page failed to render |
| [LTS0005](#lts0005) | error | Error in mount() |
| [LTS0006](#lts0006) | error | Error in upload handler |
| [LTS0007](#lts0007) | error | Error in unmount() |
| [LTS0008](#lts0008) | error | Error in updated() |
| [LTS0009](#lts0009) | error | Error in timer callback |
| [LTS0010](#lts0010) | error | Error in pub/sub handler |
| [LTS0011](#lts0011) | error | Subscribe failed |
| [LTS0012](#lts0012) | error | Broadcast failed |
| [LTS0013](#lts0013) | error | Unsubscribe failed |
| [LTS0014](#lts0014) | warn | Call on an unmounted component |
| [LTS0015](#lts0015) | error | Server feature used outside a LiveTSServer |
| [LTS0016](#lts0016) | error | Invalid navigation target |
| [LTS0017](#lts0017) | error | Invalid pushEvent name |
| [LTS0018](#lts0018) | error | Invalid @Event usage |
| [LTS0019](#lts0019) | error | Invalid upload config |
| [LTS0020](#lts0020) | error | Rendered an unmounted component |
| [LTS0021](#lts0021) | error | Error in component queue |
| [LTS0102](#lts0102) | warn | Attribute from another framework |
| [LTS0103](#lts0103) | warn | Unknown ts-on event type |
| [LTS0104](#lts0104) | warn | Unknown ts-on modifier |
| [LTS0105](#lts0105) | warn | ts-on names no handler |
| [LTS0106](#lts0106) | warn | Inline on* attribute is not a LiveTS binding |
| [LTS0201](#lts0201) | warn | Join rejected: invalid token |
| [LTS0202](#lts0202) | warn | Join rejected: already joined |
| [LTS0203](#lts0203) | warn | Unknown component: token not valid here |
| [LTS0204](#lts0204) | warn | Unknown component: route not registered |
| [LTS0205](#lts0205) | warn | Unknown component: token too old |
| [LTS0206](#lts0206) | error | Component recovery failed |
| [LTS0207](#lts0207) | warn | Event for a component not joined on this connection |
| [LTS0208](#lts0208) | warn | Malformed client frame |
| [LTS0209](#lts0209) | warn | Malformed broker event |
| [LTS0210](#lts0210) | error | Error in broker event handler |
| [LTS0211](#lts0211) | error | Send failed |
| [LTS0212](#lts0212) | warn | Component cannot be recovered |
| [LTS0301](#lts0301) | warn | Rust core not available |
| [LTS0302](#lts0302) | error | Rust broker failed to start |
| [LTS0303](#lts0303) | error | Rust broker failed to stop |
| [LTS0304](#lts0304) | warn | No secret in production |
| [LTS0305](#lts0305) | warn | Secret too short |
| [LTS0306](#lts0306) | error | Connector script missing |
| [LTS0307](#lts0307) | warn | Rust diff failed |
| [LTS0401](#lts0401) | error | StateStore.get failed |
| [LTS0402](#lts0402) | warn | Persisted state unreadable |
| [LTS0403](#lts0403) | error | State not serializable |
| [LTS0404](#lts0404) | error | StateStore.set failed |
| [LTS0405](#lts0405) | error | Upload failed |
| [LTS0406](#lts0406) | warn | Upload temp dir not removed |

# Components and events

## LTS0001

**Event has no handler** (warn; log, overlay, JSONL)

The browser sent an event (from `ts-on:` or a client hook's `pushEvent`) whose name is not an allowlisted handler on the component. Usually a typo in the template, or a method without `@Event()`. The message lists the valid handlers and the closest match.

**Fix:** Decorate the method with @Event(), add its name to static events, or register it with this.on(name, handler) in mount().

```ts
// ts-on:click="increment" needs one of:
@Event() increment() { ... }
static events = ['increment'];
this.on('increment', () => { ... }); // in mount()
```

## LTS0002

**Error in event handler** (error; log, overlay, JSONL)

An `@Event()` handler (or `this.on()` handler) threw or rejected.

**Fix:** Fix the exception in the handler (see the stack). The event was acknowledged and the component keeps its previous HTML.

## LTS0003

**Error in render()** (error; log, overlay, JSONL)

`render()` threw: after an event, in a server-initiated render (timer, pub/sub) or when a client joined.

**Fix:** Fix the exception in render() (see the stack). Check for state that is undefined before mount() or after the last setState().

## LTS0004

**Page failed to render** (error; log, error page (dev), JSONL)

The HTTP request for a registered route failed before the page was sent: the constructor or the first `render()` threw. In dev the response is an error page; in production a bare 500.

**Fix:** Fix the exception in the constructor, mount() or the first render() of the component (see the stack).

## LTS0005

**Error in mount()** (error; log, JSONL)

`mount()` threw or rejected. The page request (LTS0004 is not repeated) or the recovery fails.

**Fix:** Fix the exception in mount() (see the stack). Timers and subscriptions started before it were cleared.

## LTS0006

**Error in upload handler** (error; log, overlay, JSONL)

`handleUpload(name, files)` threw after the files were received.

**Fix:** Fix the exception in handleUpload(name, files) (see the stack). The client got HTTP 500.

## LTS0007

**Error in unmount()** (error; log, JSONL)

`unmount()` threw while the component was destroyed (navigation, reaping, `server.close()`).

**Fix:** Fix the exception in unmount(). Managed timers and subscriptions were cleared anyway.

## LTS0008

**Error in updated()** (error; log, JSONL)

The optional `updated()` hook threw or rejected after a `setState()`.

**Fix:** Fix the exception in updated() (see the stack). It runs after every setState() once mounted.

## LTS0009

**Error in timer callback** (error; log, JSONL)

A callback passed to `this.setTimeout` or `this.setInterval` threw or rejected.

**Fix:** Fix the exception in the this.setTimeout/this.setInterval callback. An interval keeps running.

## LTS0010

**Error in pub/sub handler** (error; log, JSONL)

A handler passed to `this.subscribe()` or `server.subscribe()` threw or rejected.

**Fix:** Fix the exception in the subscribe() handler (see the stack). Other subscribers still got the message.

## LTS0011

**Subscribe failed** (error; log, JSONL)

`this.subscribe(topic, handler)` failed because the PubSubAdapter's `subscribe` threw or rejected.

**Fix:** The PubSubAdapter's subscribe() threw or rejected. Check the adapter's connection (e.g. Redis) and the topic name.

## LTS0012

**Broadcast failed** (error; log, JSONL)

`this.broadcast(topic, payload)` failed because the adapter's `publish` threw or rejected. The returned promise still resolves.

**Fix:** The PubSubAdapter's publish() threw or rejected. Check the adapter's connection and that the payload is JSON-serializable.

## LTS0013

**Unsubscribe failed** (error; log, JSONL)

Unsubscribing (on unmount, or via the function `subscribe` returned) failed.

**Fix:** The unsubscribe function returned by the PubSubAdapter threw or rejected. Check the adapter.

## LTS0014

**Call on an unmounted component** (warn; log, JSONL)

`this.setTimeout`, `this.setInterval` or `this.subscribe` was called on a component that is already unmounted, typically from a promise that resolved after the user left.

**Fix:** Do not start timers or subscriptions after unmount, e.g. from a promise that resolves late. Check this.isMounted() first, or cancel the work in unmount().

## LTS0015

**Server feature used outside a LiveTSServer** (error; thrown)

`this.subscribe()` or `this.broadcast()` was called on a component no server has attached, e.g. in the constructor or on an instance made with `new` in a test.

**Fix:** Call subscribe()/broadcast() from mount() or later, on a component rendered by a LiveTSServer (not from the constructor or a component created with new).

## LTS0016

**Invalid navigation target** (error; thrown (inside the handler, so also LTS0002))

`this.navigate(to)` or `this.redirect(to)` got a target that is not allowed: not a same-origin path (`/x`), a protocol-relative `//host`, control characters, or too long.

**Fix:** navigate() takes a same-origin path starting with '/'; redirect() also takes an absolute http(s) URL. No control characters, at most 2048 characters.

## LTS0017

**Invalid pushEvent name** (error; thrown)

`this.pushEvent(name, payload)` was called with an empty or non-string name.

**Fix:** Pass a non-empty string as the first argument of this.pushEvent(name, payload).

## LTS0018

**Invalid @Event usage** (error; thrown)

`@Event()` was applied to a static, private or non-method member, or the method/event name is empty or starts with `_`. Raised when the class is defined.

**Fix:** Use @Event() on public instance methods only. Event and method names must be non-empty and must not start with '_'.

## LTS0019

**Invalid upload config** (error; thrown (usually inside `mount()`, so also LTS0005))

`this.allowUpload(name, config)` got an invalid name or config.

**Fix:** Call this.allowUpload(name, { accept: ['.png', 'image/*'], maxFileSize, maxEntries }) with a name of [A-Za-z0-9_-], a non-empty accept list, a positive integer maxFileSize and maxEntries in 1..100.

## LTS0020

**Rendered an unmounted component** (error; thrown)

A component was rendered after it was unmounted (or before mount finished).

**Fix:** Render only components that are mounted. This usually means a timer or callback outlived its component; use this.setTimeout/this.setInterval so they are cleared on unmount.

## LTS0021

**Error in component queue** (error; log, JSONL)

An unexpected error escaped a task on the component's queue. LiveTS catches handler and render errors itself, so this points at a LiveTS bug.

**Fix:** An unexpected error escaped a queued task. Please report it with the stack; the queue keeps running.

# Templates (dev only)

## LTS0102

**Attribute from another framework** (warn; log, JSONL)

Dev only. The rendered HTML contains an attribute from another framework that LiveTS ignores, so nothing happens on click. Checked: `phx-*` (Phoenix LiveView), `hx-*` (htmx), `@event` and `v-on:` (Vue), `x-on:` (Alpine.js), `on:event` (Svelte), `wire:` (Livewire). Reported once per component class and attribute.

**Fix:** LiveTS ignores this attribute. Use the LiveTS equivalent named in the message.

| Attribute | LiveTS |
| --- | --- |
| `phx-click`, `@click`, `on:click`, `v-on:click`, `x-on:click`, `wire:click` | `ts-on:click="handler"` |
| `phx-change` | `ts-on:change` (or `ts-on:input`) |
| `phx-submit` | `ts-on:submit` |
| `wire:model` | `value="${...}"` with `ts-on:input` |
| `phx-hook` | `ts-hook` |
| `phx-update="ignore"` | `ts-update="ignore"` |
| `phx-disable-with` | `ts-disable-with` |
| `phx-debounce`, `phx-throttle` | `ts-debounce`, `ts-throttle` |
| `phx-link` | `ts-nav` |
| `hx-get`, `hx-post`, ... | `ts-on:click` / `ts-on:submit` with a handler that changes state |

## LTS0103

**Unknown ts-on event type** (warn; log, JSONL)

Dev only. A `ts-on:<type>` attribute names an event type the client does not delegate (anything but click, input, change, submit), so it never fires.

**Fix:** ts-on: supports click, input, change and submit. Use one of those, or a client hook (ts-hook) for other DOM events.

## LTS0104

**Unknown ts-on modifier** (warn; log, JSONL)

Dev only. A `ts-on:` attribute has a modifier other than `.prevent`, `.stop` or `.once`. The modifier is ignored; the binding still fires.

**Fix:** ts-on: supports the modifiers .prevent, .stop and .once. Remove or fix the unknown modifier.

## LTS0105

**ts-on names no handler** (warn; log, JSONL)

Dev only. A rendered `ts-on:` attribute names a handler that is not allowlisted on the component, so clicking it would only produce LTS0001. Found at render time, before anyone clicks. Skipped when the component overrides `handleEvent`.

**Fix:** Clicking this element will be ignored. Fix the name in the template, or declare the handler with @Event(), static events or this.on().

## LTS0106

**Inline on* attribute is not a LiveTS binding** (warn; log, JSONL)

Dev only. An inline `on*` attribute (`onclick`, `onClick`, ...) holds a bare name such as `increment`, an arrow function or a stringified object. The browser runs it as JavaScript, so it does nothing; it never reaches the server.

**Fix:** Attributes like onclick are plain browser JavaScript, not server handlers. Use ts-on:click="handlerName" to call a handler on the server.

# Connections and joins

## LTS0201

**Join rejected: invalid token** (warn; log, JSONL)

A join frame carried a token that does not verify for the component id (tampered, or signed with another secret).

**Fix:** The join token does not match the component id. Serve the page and the WebSocket from servers that share the same `secret`, and do not edit data-livets-token.

## LTS0202

**Join rejected: already joined** (warn; log, JSONL)

A second WebSocket tried to join a component another live connection already drives, e.g. a duplicated tab or a cached page.

**Fix:** Each component is driven by one WebSocket. This usually means the page was duplicated or cached; render a fresh page per tab (no shared HTTP cache for LiveTS pages).

## LTS0203

**Unknown component: token not valid here** (warn; log, JSONL)

A client joined a component this server does not know, and its token could not be verified here. The client reloads.

**Fix:** Give every node (and every restart) the same `secret` option or LIVETS_SECRET, so components can be recovered instead of reloaded.

## LTS0204

**Unknown component: route not registered** (warn; log, JSONL)

A client joined an unknown component whose token names a route that is not registered on this server. The client reloads. The message lists the registered routes.

**Fix:** Call server.registerComponent(route, ComponentClass) for the route on every node.

## LTS0205

**Unknown component: token too old** (warn; log, JSONL)

A client joined an unknown component whose token is older than `recoveryMaxAgeMs`. The client reloads.

**Fix:** Raise recoveryMaxAgeMs (0 disables the limit) if tabs stay open longer than it.

## LTS0206

**Component recovery failed** (error; log, JSONL)

Re-mounting a component from its join token (after a restart or on another node) threw in `restoreState()` or `render()`. The client reloads.

**Fix:** Re-mounting the component from its token threw (see the stack); the client was told to reload. Check mount(), restoreState() and render() with the props from the URL.

## LTS0207

**Event for a component not joined on this connection** (warn; log, JSONL)

An event arrived from a connection that has not joined the component (or after it left). The event is acknowledged and dropped.

**Fix:** The client sent an event before joining or after leaving. Usually harmless (a race during reconnect); if it repeats, check that the page loads the LiveTS connector once.

## LTS0208

**Malformed client frame** (warn; log, JSONL)

A WebSocket message was not a valid protocol frame. It is dropped.

**Fix:** A WebSocket message did not match the wire protocol (see packages/core/src/protocol.ts). Use the matching @magnusbag/livets-client version.

## LTS0209

**Malformed broker event** (warn; log, JSONL)

The Rust broker delivered an event without a type (version mismatch between the packages).

**Fix:** The Rust broker sent an event without a type. Rebuild @magnusbag/livets-rust-core so it matches @magnusbag/livets-core.

## LTS0210

**Error in broker event handler** (error; log, JSONL)

An unexpected error escaped the WebSocket event handler.

**Fix:** An unexpected error escaped the WebSocket event handler. Please report it with the stack.

## LTS0211

**Send failed** (error; log, JSONL)

Sending a frame through the broker threw.

**Fix:** The broker could not send a frame (usually the connection just closed). If it repeats for open connections, check the broker logs.

## LTS0212

**Component cannot be recovered** (warn; log, JSONL)

The route props of a component do not fit in its join token (not JSON-serializable or over the size limit), so the component cannot be re-mounted after a restart; the client reloads instead.

**Fix:** Keep the route props JSON-serializable and small (they come from the query string), so the join token can carry them.

# Server setup

## LTS0301

**Rust core not available** (warn; log)

`@magnusbag/livets-rust-core` failed to load when `@magnusbag/livets-core` was imported.

**Fix:** Install and build @magnusbag/livets-rust-core (npm run build:rust). Without it there is no WebSocket broker and diffs are full replaces.

## LTS0302

**Rust broker failed to start** (error; log, JSONL)

Creating or starting the Rust WebSocket broker threw, usually because the port is taken.

**Fix:** Usually the WebSocket port (wsPort, default port + 1) is in use. Stop the other process or set wsPort.

## LTS0303

**Rust broker failed to stop** (error; log, JSONL)

Stopping the broker in `close()` or `drain()` threw.

**Fix:** Stopping the WebSocket broker threw. Usually harmless during shutdown; if the port stays busy, restart the process.

## LTS0304

**No secret in production** (warn; log, JSONL)

`NODE_ENV=production` and no `secret` option or `LIVETS_SECRET` is set.

**Fix:** Set the `secret` option or LIVETS_SECRET to the same long random value on every node.

## LTS0305

**Secret too short** (warn; log, JSONL)

The configured secret is shorter than 32 bytes.

**Fix:** Use a random secret of at least 32 bytes, e.g. `openssl rand -base64 48`.

## LTS0306

**Connector script missing** (error; log, JSONL, browser console)

`GET /livets/connector.js` could not find the built client. The script answers with HTTP 500 and the coded message in the browser console.

**Fix:** Install @magnusbag/livets-client and build it (npm run build:client).

## LTS0307

**Rust diff failed** (warn; log, JSONL)

The Rust differ threw on two renders; the client gets a full replace of the component instead of a patch.

**Fix:** The differ could not diff the two renders and replaced the whole component instead. Check render() for malformed HTML (unclosed tags, stray <, nested forms).

# State and uploads

## LTS0401

**StateStore.get failed** (error; log, JSONL)

Reading persisted state (`static persist = true`) from the StateStore threw.

**Fix:** The state store threw on read; the component starts from mount(). Check the store connection.

## LTS0402

**Persisted state unreadable** (warn; log, JSONL)

Persisted state could not be parsed or restored; it was deleted.

**Fix:** The saved state could not be restored and was discarded. Check that restoreState() accepts what serializeState() returns, also from older deploys.

## LTS0403

**State not serializable** (error; log, JSONL)

`serializeState()` returned something `JSON.stringify` cannot handle.

**Fix:** serializeState() must return JSON-serializable data (no cycles, no BigInt). Override it to persist only plain fields.

## LTS0404

**StateStore.set failed** (error; log, JSONL)

Writing persisted state to the StateStore threw.

**Fix:** The state store threw on write; this render was not persisted. Check the store connection.

## LTS0405

**Upload failed** (error; log, JSONL)

Receiving an upload failed for a reason other than a limit (limits answer 4xx without a log line).

**Fix:** Receiving the upload failed unexpectedly (not a size or type limit). Check free space in the temp directory and the stack.

## LTS0406

**Upload temp dir not removed** (warn; log, JSONL)

Deleting an upload's temp directory failed.

**Fix:** Removing an upload temp directory failed. Check permissions on the OS temp directory.

# Troubleshooting by symptom

In this version most mistakes do not throw in the browser: the server logs a
warning or error and the page simply does not update. When "nothing
happens", read the **server** console first, then the browser console.

### Symptom → cause

| Symptom                                                    | Likely cause and fix                                                                 |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Click does nothing, server logs `Rejected event 'x' … not a declared event handler` | method lacks `@Event()` (or `static events` / `this.on`), the name is misspelt, starts with `_`, or is a lifecycle name |
| Click does nothing, no server log                          | attribute is not `ts-on:<event>` (`phx-click`, `@click`, `ts-click`), or the event is not one of `click`, `input`, `change`, `submit` |
| Page renders but never updates                             | the WebSocket broker did not start (`Failed to initialize Rust broker`, often the port `port + 1` is in use), `@magnusbag/livets-rust-core` is missing, or a proxy does not forward `/livets-ws` |
| Part of the page updates, a sibling never does             | `render()` returns more than one root element; wrap in one element                   |
| `Internal Server Error` on page load, `Error rendering component for /path` | `mount()` or `render()` threw; see the logged error                  |
| Form submit handler sees empty values                      | submit sends no fields; mirror inputs into state with `ts-on:input`                  |
| Page reloads after a server restart                        | no shared `secret` / `LIVETS_SECRET`; see `deploy.md`                                |
| `Rejected join … invalid token`                            | the token was signed with another secret (restart without a shared secret)          |
| `Rejected join … already joined by another connection`     | the same page HTML was opened twice (copied DOM); each page load gets its own component |
| Hook never receives a server `pushEvent`                   | pushed during `mount()` or before the join; render it as `data-*` instead          |
| Widget inside a hook is wiped on every update              | add `ts-update="ignore"` and a stable `id`/`ts-key`                                 |
| `connector.js` 500 / `could not load @magnusbag/livets-client/dist/connector.js` | install `@magnusbag/livets-client` |

### Errors thrown at you

| Message                                                    | Meaning                                                    |
| ---------------------------------------------------------- | ---------------------------------------------------------- |
| `@Event: invalid method name '_x' …`                       | handler names must not start with `_`                      |
| `@Event can only decorate public instance methods`         | not on static, private or non-method members               |
| `Invalid navigate target "…"` / `Invalid redirect target`  | `navigate` needs a same-origin path starting with `/`; `redirect` also takes `http(s)` URLs |
| `subscribe() needs a component rendered by a LiveTSServer` | the component was constructed by hand (e.g. in a test)    |
| `allowUpload('x'): …`                                      | invalid upload name or config (`accept`, `maxFileSize`, `maxEntries`) |
| `Cannot render unmounted component …`                      | rendering before `mount()` finished                       |

### Logged, not thrown

Errors in event handlers, timers, pub/sub handlers, `updated()` and upload
handlers are caught and logged with the component id; the server keeps
running. A failed event still clears the browser's loading state.

`Ignoring setInterval on unmounted component …` (or `setTimeout`, `subscribe`)
means a callback ran after the component went away; it is harmless, but
usually means work was started outside the managed helpers.

Startup warnings worth fixing:

- `no \`secret\` (or LIVETS_SECRET) set in production`
- `\`secret\` is shorter than 32 bytes`
- `Rust core not available, using fallback JavaScript implementation`: no
  live updates; install `@magnusbag/livets-rust-core` for your platform.

### Common wrong guesses

| Wrong                                        | Right                                          |
| -------------------------------------------- | ---------------------------------------------- |
| looking only at the browser console          | the server console has the rejection messages |
| wrapping every handler in try/catch to keep the server alive | not needed; errors are caught and logged |
| `throw` to show a validation error           | keep an `error` field in state and render it   |
