# Session replay

Status: implemented on `feat/session-replay` (base `integration/verifiable-core`).

## Why

In LiveTS all component state lives on the server, and every change to it goes
through one of a few entry points: `mount()`, an event handler, a managed timer,
a pub/sub handler or an upload handler. If we record what went _into_ those entry
points, plus the values of the few calls whose result is not decided by those
inputs (clock, random numbers, ids), we can run a component again in Node and
get the same states and the same HTML, step by step.

This changes what a bug report is. Instead of "the counter showed the wrong
number after I clicked around", the report is a trace file. An agent replays it
locally with `replay()`, which says at which step the replay first stops
matching the recording. The agent changes the code until the replay passes, and
`toRegressionTest()` turns the trace into a test so the bug stays fixed. This
is the "fast, deterministic way to find out whether the code is wrong" from the
research report, applied to bugs that came from real use.

## What a trace is

One trace per component instance (one page load of one route). A browser
session that navigates through three LiveTS pages leaves three traces. A
trace's id is the component id (`data-livets-id` in the page). The file is
`<dir>/<componentId>.jsonl`.

The format is JSON Lines: one JSON object per line, appended in the order the
server applied the inputs. Every record has `t` (type). Input records also
have `seq` (1, 2, 3, … per trace) and `ts` (ms since the trace started, from
the real clock).

```jsonl
{"t":"header","v":1,"livets":"0.1.4","component":"CounterComponent","route":"/","componentId":"6f3…","startedAt":"2026-12-21T10:00:00.000Z","snapshots":"state"}
{"t":"mount","seq":1,"ts":0,"props":{}}
{"t":"check","seq":1,"state":{"count":0,"step":1,"isPositive":true},"sh":"9a1c…","hh":"41d2…"}
{"t":"event","seq":2,"ts":812,"name":"increment","payload":{"type":"increment","target":{"tagName":"button","value":"","dataset":{}}}}
{"t":"check","seq":2,"state":{"count":1,"step":1,"isPositive":true},"sh":"…","hh":"…"}
{"t":"event","seq":3,"ts":1500,"name":"random","payload":{…}}
{"t":"nd","seq":3,"k":"random","v":0.7312}
{"t":"check","seq":3,"state":{"count":46,…},"sh":"…","hh":"…"}
{"t":"timer","seq":4,"ts":2000,"timer":1}
{"t":"check","seq":4,"state":{…},"sh":"…"}
```

Record types:

| `t`         | Meaning                                                                                                                                                                                                                                                                                  |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `header`    | First line. `v` is the trace format version (this note describes 1). `livets` is the core package version, `component` the class name, `route` the registered path, `componentId` the id the replay adopts so HTML that contains it matches. `snapshots` says what `check` records hold. |
| `mount`     | Construct with `props`, run `mount()`, render.                                                                                                                                                                                                                                           |
| `restore`   | Persisted state applied after `mount()` when the component was recovered after a restart (`state` is the JSON the StateStore returned).                                                                                                                                                  |
| `event`     | A client event or hook event: `name` and `payload` as the handler received them.                                                                                                                                                                                                         |
| `timer`     | A managed timer fired. `timer` is its creation index on this component: the first `this.setTimeout`/`this.setInterval` call is 1. An interval fires many times under the same index.                                                                                                     |
| `message`   | A pub/sub message delivered to a `this.subscribe` handler: `topic` and `payload`.                                                                                                                                                                                                        |
| `upload`    | `handleUpload(name, files)` ran. `files` holds `{ name, size, type }` only; file contents are not recorded (see Limits).                                                                                                                                                                 |
| `unmount`   | The component was unmounted (client left, reaped, server closed).                                                                                                                                                                                                                        |
| `nd`        | A nondeterministic value a step consumed through `this.ctx`: `k` is the kind (`now`, `random`, `id`), `v` the value. Belongs to step `seq`.                                                                                                                                              |
| `check`     | Written when step `seq` has finished: `sh` is the state checksum, `hh` the HTML checksum (only for steps that rendered: mount, event, upload). With `snapshots: 'state'` (the dev default) it also holds the state itself, with `'full'` the HTML too.                                   |
| `error`     | Step `seq` threw: `message` and `stack`. Replay expects the same step to throw.                                                                                                                                                                                                          |
| `mark`      | A note added with `server.markTrace(id, note)`, e.g. "user reported the bug here". Replay ignores it.                                                                                                                                                                                    |
| `truncated` | The trace reached `maxBytes` and recording stopped. Replay runs the steps before it.                                                                                                                                                                                                     |

Checksums are the first 16 hex chars of SHA-256. The state checksum hashes a
JSON encoding of `this.state` with sorted object keys, so key order does not
matter (values JSON cannot represent, like a `Map`, hash as JSON encodes them).
The HTML checksum hashes `_render()` output with the `data-livets-token`
attribute removed; the token is signed with a per-server secret and a time, so
it never matches between runs. The replayed component adopts the recorded
component id, so `data-livets-id` and any id the component derived from it
match.

A newer LiveTS reads older trace versions or says plainly that it cannot. The
`livets` field lets a replay warn when the trace came from another version.

## Ordering

Records appear in the order the inputs were applied. JavaScript runs one piece
of code at a time, so for handlers that finish synchronously (most of them)
that order is exact. Client events, uploads and server renders of one component
already run one after another on its queue; timers and pub/sub handlers run as
soon as they fire, and their state change is rendered on the queue afterwards.
Replay does the same thing in the same order: it applies one input, waits
until the component is idle (`view.settle()`), and then compares.

The nondeterministic values a step consumes are written as `nd` records right
after the input that caused them, including values consumed by the render that
follows a timer or message. Replay hands each step the values recorded for it,
in order, matched by kind.

## Nondeterminism: `this.ctx`

Handlers and `render()` get time, randomness and ids from `this.ctx`:

```ts
@Event() roll() {
  this.setState({ value: Math.floor(this.ctx.random() * 6) + 1, at: this.ctx.now() });
}
```

| Call                | Returns                             | Recorded as |
| ------------------- | ----------------------------------- | ----------- |
| `this.ctx.now()`    | ms since the epoch, like Date.now() | `now`       |
| `this.ctx.date()`   | `new Date(this.ctx.now())`          | `now`       |
| `this.ctx.random()` | a float in [0, 1), like Math.random | `random`    |
| `this.ctx.id()`     | a random UUID                       | `id`        |

All of them go through one internal method, `value(kind, produce)`. Without
recording it returns `produce()`. When recording it returns `produce()` and
writes an `nd` record. In a replay it returns the next recorded value of that
kind for the current step; if the step has none left (the code under test now
asks for more values than the recording did), it falls back to a deterministic
value (the fake clock's time, a seeded generator, a counter-based id) and the
replay notes it.

### Catching direct `Date.now()`, `new Date()` and `Math.random()`

Outside production (`NODE_ENV !== 'production'`), LiveTSServer and `replay()`
install a guard once per process: `Date` is wrapped in a Proxy whose
`construct` trap notices `new Date()` with no arguments, and `Date.now` and
`Math.random` are wrapped. They warn only while a component's code is running,
which is tracked with an AsyncLocalStorage scope opened around `mount()`,
handlers, timer and pub/sub callbacks, uploads and `render()`. The scope is
only entered when the guard is installed, so production pays nothing. The
warning is printed once per component class and call:

```
LiveTS: CounterComponent called Math.random() in event 'random'. Session replay cannot reproduce it; use this.ctx.random() instead.
```

Framework code inside the scope uses saved references to the original
functions, so it never triggers the warning. `new Date(x)` with an argument is
deterministic and is not reported. The guard does not change any return value.

## What is recorded, and when

`LiveTSServer` option:

```ts
record?: false | {
  dir?: string;          // default '.livets/traces' (relative to process.cwd())
  sample?: number;       // 0..1, share of components recorded (default 1)
  redact?: string[] | ((record: TraceRecord) => TraceRecord | null);
  snapshots?: 'hash' | 'state' | 'full'; // default 'state'
  maxBytes?: number;     // per trace, default 5 MB, then a `truncated` record
  maxFiles?: number;     // trace files kept in dir by this process, default 500
  http?: boolean;        // serve GET /livets/trace/:id (default: outside production)
}
```

- Development (`NODE_ENV` is not `production`): on by default with the values
  above. `record: false` or `LIVETS_RECORD=0` turns it off.
- Production: off unless `record` is set or `LIVETS_RECORD=1`.
- Sampling is decided once per component at mount, so a trace is always whole.
- Writing never blocks a handler: lines are buffered per trace and appended
  with `fs.promises.appendFile` after the current turn of the event loop. A
  write error disables that trace and is logged once.
- `maxFiles`: when this process has created more trace files than this, it
  deletes its oldest ones. `maxBytes` stops a runaway interval from filling
  the disk.

## Getting a trace out

- `server.getTracePath(componentId)` returns the file path (or undefined).
- `await server.exportTrace(componentId)` flushes and returns the JSONL text.
- `server.markTrace(componentId, note)` adds a `mark` record.
- `GET /livets/trace/:componentId` returns the JSONL, outside production only
  (or with `record.http: true`). It requires the component's join token in the
  `X-LiveTS-Token` header or `?token=` query parameter, so in a shared dev
  environment one person cannot read another's trace.
- When a handler throws, the server logs the trace path next to the error, so
  the agent reading the log has the reproduction at hand.

The base branch has no dev error overlay yet. When it lands, its "export
trace" button needs only `GET /livets/trace/:id` with the token it already
has.

## Replay (`@magnusbag/livets-testing`)

```ts
import { replay, assertReplays, toRegressionTest } from '@magnusbag/livets-testing';

const result = await replay('bug.jsonl', { components: [CounterComponent] });
if (!result.ok) console.log(result.divergence!.message);
```

`replay()` builds the component the way `mount()` does, adopts the recorded id,
and gives the view a replay clock and a replay pub/sub. Then for each input:

- `mount`: `mount()` and the first render (the real `mount()` path of the
  testing package).
- `restore`: `_restoreState(state)` before the first render.
- `event`: `view.event(name, payload)`.
- `timer`: fires timer number `timer` on the replay clock. The replay clock
  numbers timers by creation order like the recorder does, and only moves when
  told to, so the interleaving of timers and events is exactly the recorded one
  (time-based fake clocks cannot guarantee this when real timers drifted).
- `message`: delivers `payload` to this component's handlers for `topic`.
  Messages the component itself broadcasts during the replay are not
  delivered: the ones that came back to it were recorded as `message` inputs.
- `upload`: `handleUpload(name, files)` with the recorded metadata and an
  empty `path` (see Limits).
- `unmount`: `view.unmount()`.

After each step it compares against the `check` record: state checksum, then
HTML checksum. The first mismatch, or an error the recording did not have (or
the reverse), ends the replay with a `Divergence`:

```ts
{ seq: 3, input: { t: 'event', name: 'random', … }, kind: 'state',
  message: "Step 3 (event 'random'): state differs from the recording\n  count: recorded 46, replay 47",
  diff: "  count: recorded 46, replay 47" }
```

With `snapshots: 'state'` the diff lists changed state fields. With `'hash'`
it can only say which checksum differs. With `'full'` the HTML diff shows the
first differing line.

`assertReplays(trace, options)` throws the divergence message, for tests.
`toRegressionTest(trace, { import: './counter-component', export: 'CounterComponent' })`
returns the source of a `node:test` file that embeds the trace and calls
`assertReplays`. The CLI does the same: `livets trace to-test bug.jsonl
--import ./src/counter-component.ts#CounterComponent --out src/__tests__/bug.test.ts`,
and `livets trace replay bug.jsonl --import …` prints the result (run it under
`tsx` when the component is TypeScript).

## Privacy

A trace can hold whatever users typed. The rules:

1. Production records nothing unless someone opts in.
2. Redaction runs before a record is written. `redact` as a list of key names
   (default `password`, `passwd`, `secret`, `token`, `authorization`, `cookie`,
   `apikey`, `api_key`, `creditcard`, `cardnumber`, `cvv`, `ssn`; matched
   case-insensitively, at any depth) replaces those values with
   `"[REDACTED]"` in event payloads, props, messages and state snapshots. An
   event whose _name_ matches a key (e.g. `setPassword`) has its whole payload
   redacted, because DOM input values arrive as `target.value`, not under a
   telling key. A function gets each record and returns it changed, or `null`
   to drop it. A record that was changed carries `"redacted": true`.
3. Checksums are computed from the real values before redaction, so a replay
   still detects a divergence in redacted state. It cannot reproduce a
   redacted input, though: replay stops at the first redacted input with kind
   `redacted`, unless `fillRedacted(record)` supplies a payload.
4. Size caps and rotation (above) bound how much is ever on disk.

## Limits

- **Async handlers that await external I/O** (a database, `fetch`). The
  awaited value is not recorded, so replay calls the real dependency again and
  may get a different answer. Two inputs whose handlers overlap in time (an
  async handler still running when a timer fires) are marked `"overlap": true`;
  replay runs them one after another and says so. Until declared effects
  exist, the advice is: read external data through something the test can
  stub, or pass it through `this.ctx`.
- **Declared effects (hook point).** Another branch is adding declared handler
  effects. They plug into the same place as `this.ctx`: `EventContext` gets a
  method like `ctx.effect(name, args, run)`, which calls `value('effect:' + name,
…)` with an async producer. Recording awaits `run()` and writes an `nd`
  record with the resolved value (or the error); replay returns the recorded
  value without running the effect. The record format needs no change: `nd`
  already has a free-form `k` and a JSON `v`. Effects whose result is not JSON
  need a serializer on the effect declaration.
- **Uploads**: file contents are not stored (they can be large and private).
  A handler that reads `file.path` gets an empty path in replay; the replay
  reports the step as not reproducible if the handler throws because of it.
- **Global state outside the component** (module-level maps, a shared cache)
  is not recorded. Replay of a component that reads it is only as good as the
  test's setup of that state.
- **`Date.now()`/`Math.random()` in dependencies** called from a handler are
  reported by the dev guard but not made deterministic.
- **Values JSON cannot represent** in payloads (none from the wire; possible in
  pub/sub messages from server code) are recorded as JSON encodes them.

## Cost

Recording adds, per input: one `JSON.stringify` of the payload, one of the
state (sorted keys) and a SHA-256 over state and HTML, plus a buffered
asynchronous file append. The bench suite runs with `BENCH_RECORD=1` to measure
it; the numbers are in the pull request and `bench/RESULTS.md`.
