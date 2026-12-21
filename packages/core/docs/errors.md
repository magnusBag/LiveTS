# Errors and what they mean

In this version most mistakes do not throw in the browser: the server logs a
warning or error and the page simply does not update. When "nothing
happens", read the **server** console first, then the browser console.

## Symptom → cause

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

## Errors thrown at you

| Message                                                    | Meaning                                                    |
| ---------------------------------------------------------- | ---------------------------------------------------------- |
| `@Event: invalid method name '_x' …`                       | handler names must not start with `_`                      |
| `@Event can only decorate public instance methods`         | not on static, private or non-method members               |
| `Invalid navigate target "…"` / `Invalid redirect target`  | `navigate` needs a same-origin path starting with `/`; `redirect` also takes `http(s)` URLs |
| `subscribe() needs a component rendered by a LiveTSServer` | the component was constructed by hand (e.g. in a test)    |
| `allowUpload('x'): …`                                      | invalid upload name or config (`accept`, `maxFileSize`, `maxEntries`) |
| `Cannot render unmounted component …`                      | rendering before `mount()` finished                       |

## Logged, not thrown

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

## Common wrong guesses

| Wrong                                        | Right                                          |
| -------------------------------------------- | ---------------------------------------------- |
| looking only at the browser console          | the server console has the rejection messages |
| wrapping every handler in try/catch to keep the server alive | not needed; errors are caught and logged |
| `throw` to show a validation error           | keep an `error` field in state and render it   |
