# Components as checkable state machines

Status: implemented in `feat/state-machines` (base: `integration/verifiable-core`).

## Why

An agent that changes a component today learns that it broke something
from an e2e failure, or not at all. A LiveTS component is already a state
machine: `state` plus `@Event()` handlers that move it, with `render()` as one
view of it. If the component also states the shape of its state, the shape of
each event's payload and the rules that must always hold, the framework can
check them on every event and search for event sequences that break them.
The search can then report "these 3 events, in this order, break
`nonNegative`", reduced to the shortest such sequence. Nobody writes those
tests by hand, but a machine can generate them for every component.

## API

```ts
import { LiveView, Event, html, type Invariants, type InferOutput } from '@magnusbag/livets-core';
import { z } from 'zod'; // or valibot, arktype: any Standard Schema

const State = z.object({ count: z.number().int(), step: z.number().int().min(1).max(10) });
type State = InferOutput<typeof State>;

const SetStep = z.object({ target: z.object({ value: z.string().regex(/^([1-9]|10)$/) }) });

export class Counter extends LiveView<State> {
  static stateSchema = State;
  static invariants: Invariants<State> = {
    nonNegative: s => s.count >= 0,
    stepInRange: s => s.step >= 1 && s.step <= 10
  };

  @Event() decrement() { ... }
  @Event({ payload: SetStep }) setStep(e: InferOutput<typeof SetStep>) { ... }
}
```

- **Payload schemas sit on the handler:** `@Event({ payload })` or
  `@Event('alias', { payload })`. They sit next to the code that uses them,
  and the `@Event()` allowlist from #14 stays the only way to declare a
  handler. The decorator is typed. With `experimentalDecorators`, a handler
  whose parameter type does not accept the schema's output fails to compile.
  So the payload type comes from the schema, with no second interface.
- **The state schema** is `static stateSchema`, and the state type comes from
  it with `InferOutput<typeof State>` and is passed to `LiveView<State>`. A
  static property cannot set a class's type parameter, so this is the one
  line the user writes.
- **Invariants** go in `static invariants`, a record from name to
  `(state) => boolean`. The names show up in errors and explorer reports, so
  they should read as rules (`nonNegative`, `submittedIsLocked`).
  `Invariants<State>` types the state argument.

## Schema library: Standard Schema, no dependency

Core depends on no schema library. It inlines the ~40-line
[Standard Schema v1](https://standardschema.dev) interface
(`schema['~standard'].validate`) that zod 4, valibot 1 and arktype 2
implement, so users bring their own library. `InferInput`/`InferOutput`
come from the same interface.

To generate payloads, the explorer needs more than `validate`: it needs to
know the payload's shape. It reads it from the companion
[Standard JSON Schema](https://standardschema.dev/json-schema) hook,
`schema['~standard'].jsonSchema.input()`, which zod ≥ 4.2 and arktype provide
(valibot through `@valibot/to-json-schema`). It turns that JSON Schema into
a fast-check arbitrary. The subset covers `type`, `enum`, `const`, `anyOf`,
`oneOf`, local `$ref`, number bounds and `multipleOf`, string length,
`pattern` and common formats, arrays and tuples, objects with `required` and
nullable. Plain strings also draw from a list of edge cases (blank, padded,
markup, non-ASCII, numeric such as `"11"`), because uniformly random strings
rarely hit the bugs that matter. A schema without the hook, or one outside the
subset, gets a clear error that suggests the fix: pass
`payloads: { setStep: fc.record(...) }` to `explore()`. That override is
always available.

## When checks run

| Check | When | On failure |
| --- | --- | --- |
| Payload against `@Event({ payload })` | Every event, always (production too) | The handler does not run. Server: logged, event dropped. Tests: throws |
| State against `stateSchema` | After `mount()` and after every handler, timer or pub/sub update that renders | `LiveTSCheckError` |
| Invariants | Same as the state schema | `LiveTSCheckError` |
| Pure render | Every render | `LiveTSCheckError` |

Payload validation runs in production too. It is the trust boundary, and
the handler receives the schema's *output* (coerced and defaulted values).
Skipping it in production would make the same handler behave differently in
dev and prod. The other three checks run only in dev and tests: when
`NODE_ENV !== 'production'`, or when forced with `LIVETS_CHECKS=1|0`. The
testing package always turns them on.

"After every handler" means that state is checked when a render takes it,
and also directly after each handler, so the report names the event that
caused the problem. Renders whose state object is unchanged are not
checked again, because `setState` always makes a new object.

Errors are `LiveTSCheckError`s with `kind` set to `payload`, `state`,
`invariant` or `impure-render`, and with `component`, `event`, `invariant`
and `issues` (`{ path, message }[]`) fields. Each message names the component, the event, the failing
path and a one-line fix. The error-codes PR can map each `kind` to an
`LTS` code without changing call sites.

## What "pure render" means and how it is checked

`render()` must be a function of `this.state` and `this.props` only. In dev,
each render:

1. snapshots the state (JSON),
2. renders twice and compares the HTML, which catches `Math.random()`,
   `Date.now()` at ms resolution, counters and iteration over unordered
   external data,
3. compares the state with the snapshot, which catches mutation such as
   `this.state.items.sort()`,
4. throws if `setState` is called while rendering.

This doubles render cost in dev only. State that cannot be serialised to
JSON skips step 3. The check is a tripwire, not a proof. A render that reads
a module-level variable which changes between events still passes it.

## Explorer

```ts
const result = await explore(Counter, { runs: 200, maxSteps: 20, seed: 42 });
if (!result.ok) console.log(result.report());   // or: await assertExplore(Counter)
```

Each run mounts the component through the real `mount()` path of
`@magnusbag/livets-testing`, with a fake clock and the real differ. It then
sends 1..`maxSteps` events, picking among the declared `@Event()` handlers.
Payloads are drawn from each handler's payload schema. A handler without a
schema gets a `LiveEvent` with an empty value. With `time: { maxMs }`, the
explorer also mixes in `advanceTime` steps. Any `LiveTSCheckError`, or any
error a handler throws, counts as a failure. A payload the schema rejects is
skipped and does not count, because generated payloads can miss
refinements that JSON Schema cannot express. fast-check then shrinks the
sequence and its payloads. Shrinking can stop at a local minimum: `deposit 19,
withdraw 4, withdraw 16` is stuck, because no single removal or smaller value
keeps it failing, even though `withdraw 1` alone fails too. So the explorer
then searches for sequences shorter than the best one that break the same
rule (same check kind and invariant), up to 10 rounds, until it finds none.
Last, it replays the result once more to record:

```json
{
  "kind": "invariant", "invariant": "nonNegative", "component": "Counter",
  "message": "...", "seed": 42,
  "steps": [{ "event": "decrement", "payload": {} }],
  "stateBefore": { "count": 0, "step": 1 }, "stateAfter": { "count": -1, "step": 1 }
}
```

`stateBefore` and `stateAfter` are the states around the failing (last) step.
`report()` prints the same information as a numbered list.

**Trace format.** `steps` is deliberately a plain `{ event, payload }[]`.
The replayable session event log being built in parallel owns the trace
format, and a converter can map each step onto one of its client-event
entries. Time steps use the reserved name `@time` with payload `{ ms }`.
`@Event` rejects event names that start with `@`, so this name never
collides with a real handler.

## Limits

- **Async handlers** are awaited one at a time, as the server's queue runs
  them. Interleavings of concurrent async work are not explored.
- **Timers** run only in explicit `@time` steps on the fake clock. Code that
  uses the global `setTimeout` instead of `this.setTimeout` is invisible to
  the explorer.
- **Pub/sub** messages from other components and **uploads** are not
  generated. Each run is one component, alone. Multi-component exploration
  is future work.
- **Props** are fixed per call (`props` option). They are not generated.
- `Math.random()` inside handlers makes runs nondeterministic, and the
  explorer cannot shrink reliably then. Seeding randomness through state is
  the fix.
- The explorer finds violations of the invariants you wrote. It cannot know
  intent you did not write down.
