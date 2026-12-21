#!/usr/bin/env node
// 6. Declared effects: cost of the AsyncLocalStorage scope per event.
//
// In-process, no network: each iteration is what LiveTS does per client event
// inside LiveView, `component.handleEvent(name, payload)` followed by
// `component._render()`. A checked component runs both in an effect scope
// (one AsyncLocalStorage.run each); an unchecked one runs them bare. Cases:
//
//   unchecked                 no declarations: no scope (the baseline)
//   checked                   static effects = [...]: handler + render scopes
//   *-fx                      the handler also makes one this.fx resource call
//                             (sync adapter), checked against its declaration
//   *-async                   async handler with one await (awaited per event)
//   ambient-env               checked, ambient interception installed, the
//                             handler reads one declared process.env variable
//   mode-off                  checked class, effects mode 'off'
//
// Many short rounds alternate between cases. Reported per case: the fastest
// round's mean (`nsPerEvent`, robust when other processes compete for the
// CPU) and the median round's mean (`medianNsPerEvent`), in ns per event.
//
//   node bench/effects.mjs [--root <checkout>] [--budget-ms 50] [--rounds 30] [--out f.json]

import { loadLiveTS, resolveRoot, gitRev, round, emit, argValue } from './lib/common.mjs';

const root = resolveRoot();
const L = loadLiveTS(root);
const { LiveView, Event, EffectRuntime, InMemoryPubSub } = L.core;
if (!EffectRuntime) {
  console.error('This checkout has no declared effects (EffectRuntime); nothing to measure.');
  process.exit(1);
}
const BUDGET_MS = Number(argValue('budget-ms', 50));
const ROUNDS = Number(argValue('rounds', 30));

const counter = {
  operations: { incr: 'write' },
  open: () => {
    let n = 0;
    return { incr: () => ++n };
  }
};
process.env.LIVETS_BENCH_VAR = '1';

function define(name, { checked, fx, async: isAsync, env }) {
  const C = class extends LiveView {
    mount() {
      this.setState({ n: 0 });
    }
    render() {
      return `<div><span>${this.state.n}</span></div>`;
    }
  };
  Object.defineProperty(C, 'name', { value: name });
  const body = function () {
    if (fx) this.fx.resource('counter', 'c').incr();
    if (env) void process.env.LIVETS_BENCH_VAR;
    this.state = { n: this.state.n + 1 };
  };
  C.prototype.inc = isAsync
    ? async function () {
        await null;
        body.call(this);
      }
    : body;
  if (checked) {
    C.effects = [];
    Event({ effects: ['counter:c.write', 'env:LIVETS_BENCH_VAR'] })(C.prototype, 'inc');
  } else {
    Event()(C.prototype, 'inc');
  }
  return C;
}

async function make(C, options = {}) {
  const c = new C();
  c._attachHost({
    requestRender() {},
    pubsub: new InMemoryPubSub(),
    effects: new EffectRuntime({ resources: { counter }, ambient: false, log: false, ...options })
  });
  await c._mount();
  return c;
}

const cases = [
  ['unchecked', define('Unchecked', {}), {}],
  ['checked', define('Checked', { checked: true }), {}],
  ['unchecked-fx', define('UncheckedFx', { fx: true }), {}],
  ['checked-fx', define('CheckedFx', { checked: true, fx: true }), {}],
  ['unchecked-async', define('UncheckedAsync', { async: true }), {}],
  ['checked-async', define('CheckedAsync', { checked: true, async: true }), {}],
  ['mode-off', define('ModeOff', { checked: true }), { mode: 'off' }]
];
// Last: installs process-wide patches, which must not affect the other cases
cases.push(['ambient-env', define('AmbientEnv', { checked: true, env: true }), { ambient: true }]);

const results = {};
for (const [name, C, options] of cases) {
  const component = await make(C, options);
  const isAsync = name.endsWith('async');
  const step = isAsync
    ? async () => {
        await component.handleEvent('inc', {});
        component._render();
      }
    : () => {
        component.handleEvent('inc', {});
        component._render();
      };
  // warm-up
  for (let i = 0; i < 20000; i++) isAsync ? await step() : step();
  results[name] = { component, step, isAsync, rounds: [] };
}

for (let r = 0; r < ROUNDS; r++) {
  for (const [name] of cases) {
    const { step, isAsync, rounds } = results[name];
    let n = 0;
    const t0 = process.hrtime.bigint();
    const deadline = t0 + BigInt(BUDGET_MS) * 1_000_000n;
    let now = t0;
    while (now < deadline) {
      for (let i = 0; i < 1000; i++) isAsync ? await step() : step();
      n += 1000;
      now = process.hrtime.bigint();
    }
    rounds.push(Number(now - t0) / n);
  }
}

const median = xs => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const per = f =>
  Object.fromEntries(cases.map(([name]) => [name, round(f(results[name].rounds), 1)]));
const ns = per(xs => Math.min(...xs));
const medianNs = per(median);
const overhead = {
  scope: round(ns.checked - ns.unchecked, 1),
  scopeWithFx: round(ns['checked-fx'] - ns['unchecked-fx'], 1),
  scopeAsync: round(ns['checked-async'] - ns['unchecked-async'], 1),
  modeOff: round(ns['mode-off'] - ns.unchecked, 1),
  ambientEnvRead: round(ns['ambient-env'] - ns.checked, 1)
};

emit({
  bench: 'effects',
  version: L.version,
  rev: gitRev(root),
  node: process.version,
  budgetMs: BUDGET_MS,
  rounds: ROUNDS,
  nsPerEvent: ns,
  medianNsPerEvent: medianNs,
  overheadNsPerEvent: overhead
});
