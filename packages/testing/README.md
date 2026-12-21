# @magnusbag/livets-testing

Test [LiveTS](https://github.com/magnusbag/livets) components without a
browser. `mount()` drives the real `LiveView` lifecycle and the real differ,
so tests see what the client would. Works with any test runner.

```typescript
import { mount } from '@magnusbag/livets-testing';

const view = await mount(Counter, { count: 0 });
await view.event('increment'); // optional payload argument
assert.match(view.html(), />1</);

view.state;          // state snapshot
view.patches();      // patches of the last render
view.pushed();       // this.pushEvent() calls the client received
view.navigatedTo();  // target of the last navigate()/redirect()
await view.advanceTime(1000); // fake clock for this.setTimeout/setInterval
await view.unmount();
```

Explore random event sequences against a component's schemas and invariants
(fast-check; failures shrink to the shortest sequence):

```typescript
import { explore, assertExplore } from '@magnusbag/livets-testing';

await assertExplore(Todos, { runs: 200, seed: 1 }); // throws a readable report
const result = await explore(Todos, { seed: 1 });   // { ok, failure: { invariant, steps, stateBefore, stateAfter, seed } }
```

See "Testing components" and "Components as state machines" in the main
README for the full API.

## Session replay

Replay a session trace recorded by `LiveTSServer` (dev default, see
"Session replay" in the main README) and get the first step where the
component behaves differently:

```typescript
import { replay, assertReplays, toRegressionTest } from '@magnusbag/livets-testing';

const result = await replay('.livets/traces/<id>.jsonl', { components: [Counter] });
result.divergence?.message; // "Step 5 (event 'decrement'): state differs ..."
await assertReplays(trace, { components: [Counter] }); // throws on divergence
const testSource = await toRegressionTest(trace, { importFrom: './counter', components: [Counter] });
```

CLI: `livets trace show|replay|to-test <trace.jsonl> [--import <module>#<Export>] [--out <file>]`.
