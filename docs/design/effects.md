# Declared effects

Status: design, implemented in `packages/core/src/effects.ts` (PR "declared effects").

## Why

In a codebase that agents write and nobody reads line by line, the costly
mistakes are not wrong render output: they are a handler that posts customer
data to the wrong host, deletes rows from a table it should only read, or
leaks a secret from `process.env` into a log. LiveTS already makes one thing
explicit: `@Event()` is the only way a client can reach a method. Declared
effects add the second half: **what that method is allowed to do once it
runs**.

```ts
class Checkout extends LiveView<State> {
  static effects = ['db:orders.read'];                    // every handler of this class

  @Event({ effects: ['db:orders.write', 'net:api.stripe.com'] })
  async pay() {
    const res = await this.fx.fetch('https://api.stripe.com/v1/charges', { method: 'POST' });
    await this.fx.db('orders').update(this.state.id, { paid: res.ok });
  }
}
```

The declaration is short, sits next to the code, is reviewable in a diff
("this PR adds `net:api.stripe.com` to `pay`") and is checked at run time. A
reviewer, or a policy file, can read every declaration without reading any
handler body.

## Vocabulary

An effect is a string `<kind>:<target>`, plus the bare word `timer`.

| Effect                                         | Means                                                                             | Checked at                                                                    |
| ---------------------------------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `net:<host>` / `net:<host>:<port>`             | Open a connection to `host` (any port, or only `port`).                           | `this.fx.fetch`; ambient `fetch`, `http(s).request/get`, `net`/`tls` sockets. |
| `db:<resource>.<read\|write>`                  | Use a database resource (table, collection) through the registered `db` adapter.  | `this.fx.db(name).<op>()`                                                     |
| `<kind>:<resource>.<action>`                   | Same for any other registered resource adapter (`kv:sessions.read`, `queue:...`). | `this.fx.resource(kind, name).<op>()`                                         |
| `fs:<path>.<read\|write>`                      | Read or write files under `path` (absolute, or relative to `process.cwd()`).      | `this.fx.fs.*`; ambient `fs` / `fs.promises`.                                 |
| `env:<NAME>`                                   | Read (or set) one environment variable.                                           | `this.fx.env(name)`; ambient `process.env`.                                   |
| `pubsub:<topic>.<publish\|subscribe>`          | `this.broadcast(topic)` / `this.subscribe(topic)`.                                | LiveView's own pub/sub methods.                                               |
| `timer`                                        | `this.setTimeout` / `this.setInterval`.                                           | LiveView's own timers.                                                        |
| `proc:<command>`, `proc:worker`                | Start a child process (`child_process.*`) or a worker thread.                     | Ambient `child_process`, `new Worker`.                                        |
| `<kind>:<anything>` (custom, e.g. `mail:send`) | Whatever the app says it means.                                                   | `this.fx.run('mail:send', fn)`, `this.fx.has(...)`.                           |

Wildcards: `*` matches any run of characters except `/`; `**` matches
anything, including `/`. Examples: `net:*.stripe.com`, `db:todos.*` (read and
write), `fs:/var/app/uploads/**.write`, `env:STRIPE_*`, `pubsub:chat:*.publish`.
A bare `*` or `**` (no kind) is rejected: "may do anything" has to be spelled
per kind (`net:*`), so it shows up in review.

Declarations are validated when the class is defined (`@Event`, `@Effects`)
or first used (`static effects`). A typo such as `db:todos.writ` or
`pubsub:chat` (no action) is an `LTS0603` error at import time, not a silent
"never matches".

### Where declarations go

- `@Event({ effects: [...] })` on a client event handler (also
  `@Event('alias', { effects })` and `@Event({ name: 'alias', effects })`).
- `@Effects([...])` on lifecycle methods: `mount`, `unmount`, `handleUpload`.
- `static effects = [...]`: component-level defaults, added to every scope of
  that class (handlers, mount, timers, pub/sub callbacks). Inherited from
  superclasses, like `@Event`.
- `this.setTimeout(fn, ms, { effects })`, `this.setInterval(fn, ms, { effects })`
  and `this.subscribe(topic, fn, { effects })` for the callbacks themselves.

A handler's allowed set is `static effects ∪ its own declaration`. A timer
or pub/sub callback gets `static effects ∪ its options.effects`; it does
**not** inherit the declarations of the handler that created it, because it
runs later and possibly many times.

### Which components are checked

A component is _checked_ when its class (or a superclass) has a
`static effects` array (even `[]`) or any method declares effects, or when
the server runs with `effects: { strict: true }`. Unchecked components run
exactly as before, with no scope and no overhead. This keeps the feature
opt-in for existing apps. Production deployments should turn on `strict`,
because otherwise "remove the declaration" is a way to remove the check; the
README says so, and a future major version can make `strict` the default.

## Two enforcement layers

### (a) Capability injection: the reliable layer

`this.fx` is the component's effect-scoped client set:

```ts
this.fx.fetch(url, init)          // needs net:<host of url>
this.fx.db('todos').insert(row)   // needs db:todos.write (the adapter says insert = write)
this.fx.resource('kv', 's').get() // needs kv:s.read
this.fx.fs.readFile(path)         // needs fs:<path>.read
this.fx.env('STRIPE_KEY')         // needs env:STRIPE_KEY
this.fx.run('mail:send', fn)      // needs mail:send, then calls fn
this.fx.has('net:api.x.com')      // boolean, no side effect
```

Every call checks the effect against the running scope's declarations
**before** doing anything. This is reliable because it does not depend on
patching anything: the only way to the database is the adapter object the
server was given, and `this.fx.db()` only hands out a wrapper whose methods
are the adapter's declared operations, each gated. Code that never received a
raw client cannot use one.

It is also the layer that makes effects testable and replayable: a test
passes `{ fetch: fakeFetch, db: memoryDb }` and the handler code does not
change (see [Testing](#testing)).

Trust model: adapters (`db`, other resources, a custom `fetch`) are
configured once at server start-up and are trusted; the I/O they do inside a
gated call runs in a _trusted_ sub-scope, so a Postgres adapter's own socket
does not need `net:db.internal` on every handler. Handler code is the
untrusted part.

### (b) Ambient interception: defense in depth, not a sandbox

Handlers can still `import fs from 'node:fs'` or call the global `fetch`.
Once any checked component runs (and `effects.ambient` is not `false`), LiveTS
patches, once per process:

- `globalThis.fetch`
- `http.request`, `http.get`, `https.request`, `https.get`
- `net.Socket.prototype.connect` (covers `net.connect`, `tls.connect` and
  every HTTP agent's socket), plus `net.connect`/`net.createConnection`/
  `tls.connect` for a clearer error
- the common `fs` and `fs.promises` functions (`readFile*`, `writeFile*`,
  `appendFile*`, `readdir*`, `stat*`, `existsSync`, `access`, `open*`,
  `mkdir*`, `rm*`, `unlink*`, `rename*`, `copyFile*`, `createReadStream`,
  `createWriteStream`), followed by `module.syncBuiltinESMExports()` so ESM
  named imports (`import { readFile } from 'node:fs'`) see the patched
  functions
- `process.env` (replaced by a Proxy over the original object)
- `child_process.spawn/exec/execFile/fork` and their `*Sync` versions
- `worker_threads.Worker` (creating one needs `proc:worker`)

An allowed ambient call runs its original synchronously with checks off, so
Node's own work inside it (`spawn` copying `process.env`, an HTTP agent
opening its socket) is not reported as the handler's. A handful of variables
that Node reads for itself, also asynchronously on a handler's behalf
(`NODE_DEBUG`, `WATCH_REPORT_DEPENDENCIES`, ...), are not checked; they
configure Node and hold no secrets.

Every handler, mount, render, timer and pub/sub callback of a checked
component runs inside an `AsyncLocalStorage` scope that carries its allowed
set. The patched functions look up the current scope: outside any scope (app
start-up, HTTP routes, unchecked components) they are pass-through; inside a
scope they check the effect exactly like layer (a). Because the scope rides on
async context, a global `setTimeout`, `setImmediate`, `process.nextTick` or
promise continuation started by a handler is still checked against that
handler's declarations, also after the handler has returned.

What layer (b) does **not** catch (each of these, except native addons, has a
test in `packages/core/src/__tests__/effects-ambient.test.ts` that shows the
bypass working):

1. **References captured before the patch.** `const { readFileSync } = require('fs')`
   or `const f = globalThis.fetch` evaluated at import time, before the first
   checked component ran, keeps the original function. (ESM named imports are
   re-synced; local variables are not.) Calling `installAmbientInterception()`
   first thing at start-up narrows this window but cannot close it for
   modules loaded earlier.
2. **Work handed to code that runs outside the scope.** A queue or pool
   created at module load and drained by its own timer, an `AsyncResource`
   or `AsyncLocalStorage.snapshot()` captured outside, or an event emitter
   whose listener was registered outside the scope and is emitted from a
   socket callback, runs with no scope and is not checked.
3. **Child processes and worker threads, once started.** `proc:<command>`
   and `proc:worker` gate starting one, but whatever the child or worker
   does afterwards is not seen: it has its own globals and no scope.
4. **Native addons and internal bindings** (`process.binding('fs')`,
   any `.node` module) call the OS directly.
5. **Async work started by `render()`.** `render()` is synchronous, so its
   scope is a plain variable (one `AsyncLocalStorage.run` less per event):
   calls render makes are checked, but a promise continuation it schedules
   runs in the enclosing scope. Render should not start async work anyway.
6. **Functions not on the list** (`fs.realpath`, `fs.lstat`, `dgram`,
   `dns`, `http2`, `fs.watch`, ...). `dgram`/`dns`/`http2` are candidates for
   later; `realpath`/`lstat` are left out on purpose because Node's module
   loader calls them.
7. **An adapter's own code** inside a capability call is not checked; that
   is the trust model above. Function arguments passed to an adapter
   operation (a transaction body) are bound to the caller's scope and are
   checked.
8. **A component that overrides `handleEvent`** bypasses the scoped dispatch
   (the same caveat the allowlist already has).

So layer (b) turns the likeliest agent mistake (calling `fetch` or `fs`
directly from a handler) into a loud failure, and it records what a handler
actually touched. It is not a sandbox against hostile code: code that wants
to escape can (1)–(4). The guarantee LiveTS makes is that layer (a) is
complete for everything that goes through `this.fx`, and that layer (b)
catches direct use of the listed APIs from code running in a scope.

A side effect worth knowing: a lazy `require()` inside a handler reads the
module's file through `fs.readFileSync` and is flagged as `fs:<file>.read`.
Load modules at start-up.

### Node's permission model

`node --permission --allow-fs-read=... --allow-net=...` (`--allow-net`
landed in Node 25) is enforced by Node itself, below JavaScript, so it also
stops native addons, child processes (unless `--allow-child-process`) and
workers (unless `--allow-worker`). It is the only real sandbox available, but
it is **process-wide and fixed at start-up**: it cannot say "`pay` may reach
Stripe and `search` may not". It complements declared effects rather than
replacing them: run production with `--permission` and an allowlist equal to
the union of every declaration (plus what start-up needs), and let declared
effects narrow it per handler. A `livets effects --node-flags` command that
prints that union is a natural follow-up (see static checking).

## Scopes per phase

| Phase                         | Allowed set                                     | Notes                                                                    |
| ----------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------ |
| `event` (an `@Event` handler) | `static effects ∪ @Event({ effects })`          | Also deprecated `this.on()` handlers and `static events` (static only).  |
| `mount`                       | `static effects ∪ @Effects` on `mount`          | `mount()` usually reads (`db:x.read`) and starts timers (`timer`).       |
| `unmount`, `upload`           | `static effects ∪ @Effects` on the method       |                                                                          |
| `timer`                       | `static effects ∪ setTimeout(..., { effects })` | Re-arming a timer from its own callback needs `timer` there.             |
| `pubsub`                      | `static effects ∪ subscribe(..., { effects })`  |                                                                          |
| `render`                      | nothing                                         | `render()` must be pure. Any effect is `LTS0602`, also `static effects`. |

Calls made on a checked component outside any scope (from its constructor, or
from code that lost the async context) are checked against `static effects`.

`render()` purity is enforced in development and production alike: a render
that fetches would fetch on every keystroke of every client, so there is no
mode in which allowing it is right.

## Modes and errors

`new LiveTSServer({ effects: { mode, production, strict, ... } })`:

- `mode: 'enforce'` (default): an undeclared effect is refused. In development
  it throws `EffectViolationError` with a message written for whoever has to
  fix it:

  ```
  LTS0601: TodoComponent.addTodo used net:evil.example (via fetch) without declaring it.
  Fix: declare it, e.g. @Event({ effects: ['net:evil.example'] }), or add it to
  static effects. Declared for addTodo: db:todos.read, db:todos.write.
  ```

  In production (`production: true`, default `NODE_ENV === 'production'`) the
  call is blocked the same way (the error is thrown or the promise rejects),
  and one structured line is logged per distinct (component, handler,
  effect): `[livets] LTS0601 effect blocked {"component":...,"handler":...,"effect":...}`.
  The one difference: a blocked `process.env.NAME` read in production returns
  `undefined` instead of throwing, as if the variable were unset.

- `mode: 'report'`: nothing is blocked; every undeclared effect is logged once
  (`LTS0601 effect not declared (report-only)`) and passed to `onViolation`.
  For rolling the feature out on an existing app: deploy in report mode, read
  the log, add declarations, switch to enforce.
- `mode: 'off'`: no scopes, no checks; `this.fx` still works (and still uses
  the configured adapters).

A handler can `catch` an `EffectViolationError`, but that does not give it the
effect, the violation is still logged and passed to `onViolation`, and the
testing package fails the event anyway.

Error codes: `LTS0601` undeclared effect, `LTS0602` effect during `render()`,
`LTS0603` invalid declaration, `LTS0604` capability not configured (for
example `this.fx.db()` with no `db` adapter).

## Pluggable resources

```ts
interface ResourceAdapter<Client> {
  /** Operation name → effect action. Only these methods are exposed. */
  readonly operations: Readonly<Record<string, string>>;
  /** The client for one resource (a table, a bucket). */
  open(name: string): Client;
}
```

The adapter declares which effect each of its methods needs:
`MemoryDb` (shipped in core as the example and for tests) has
`{ get: 'read', list: 'read', insert: 'write', update: 'write', delete: 'write' }`,
so `this.fx.db('todos').list()` needs `db:todos.read`. A Postgres adapter
would map `select` to `read` and `insert/update/delete` to `write`; a queue
adapter might use `enqueue: 'publish'`, giving effects like
`queue:emails.publish`. Methods not in `operations` are not reachable through
`this.fx` at all.

Register adapters on the server: `effects: { db: new MemoryDb(), resources: { kv: redisKv } }`.
`db` is shorthand for `resources: { db }`.

LiveTS's own pub/sub and timers are checked the same way (`pubsub:...`,
`timer`), so a component cannot widen its reach through framework APIs.
`server.broadcast()` from an HTTP route runs outside any component scope and
is not checked.

## Testing

```ts
const view = await mount(TodoComponent, {}, {
  effects: { db: new MemoryDb(), fetch: fakeFetch }
});
await view.event('addTodo', { title: 'x' });
assert.deepEqual(view.effects(), ['db:todos.write']); // what the last event used
```

- `effects` mount option: the same `EffectsOptions` as the server (adapters,
  `fetch`, `mode`, `production`, `strict`).
- `view.effects()`: the distinct effects the last `view.event()` used
  (capabilities and ambient), in order of first use. `view.effectLog()`: every
  recorded use since mount, with phase, handler, how it was reached and
  whether it was allowed. `view.violations()`: every violation.
- `view.event()` rethrows a violation even if the handler swallowed it, in
  enforce mode. That is how "fails in dev" survives a `try/catch`.

## Interplay with the replayable session log

A parallel change adds `packages/core/src/event-context.ts` with
`ctx.now()`/`ctx.random()` so a recorded session can be replayed
deterministically. Effects that go through capabilities are the other source
of non-determinism, and they already pass through one function. The hook point
is `EffectsOptions.around`:

```ts
around?: (call: EffectCall, proceed: () => unknown) => unknown;
// EffectCall: { effect, via: 'fetch' | 'resource' | 'fs' | 'env' | 'run', component, handler, phase, args }
```

`around` runs after the declaration check and wraps the actual I/O. A session
recorder calls `proceed()` and stores the result next to the event; a replayer
returns the stored result without calling `proceed()`. `onEffect(use)` is the
plain observer for logs and audit. Ambient (layer b) uses are observed (they
appear in `onEffect`) but cannot be replayed, because LiveTS does not own the
call; this is one more reason to prefer `this.fx`. `effects.ts` does not
import `event-context.ts`; when both land, the event context can install its
recorder through `around` without changes to either file's public API.

## Static checking (later, `livets check`)

Most violations can be found without running anything. A `livets check` rule
using the TypeScript compiler API could, for each class with declarations:

- list `@Event` / lifecycle methods whose bodies reference `fetch`,
  `process.env`, or identifiers imported from `node:fs`, `node:http(s)`,
  `node:net`, `node:child_process` ("use `this.fx`" plus the effect to
  declare);
- check literal arguments: `this.fx.fetch('https://api.x.com/...')` against
  `net:` declarations, `this.fx.db('orders').insert(...)` against `db:`
  declarations (the operation table comes from the adapter's `operations`);
- print the union of all declarations, for `--permission` flags and for
  review ("this PR adds `net:*`").

It cannot see through helper functions in other modules or computed URLs,
which is why the runtime check stays the source of truth. Not implemented in
this change: doing it properly needs the type checker, not a regex, and it
belongs with the rest of `livets check`.

## Cost

One `AsyncLocalStorage.run` per handler, `mount()`, timer and pub/sub callback
of a checked component, a plain variable swap for `render()`, plus a
`getStore()` per patched call. Scopes are immutable and cached per component
instance, so an event allocates nothing for them. The measured
overhead per event is in `bench/RESULTS.md` ("Declared effects"). Unchecked
components pay nothing.
