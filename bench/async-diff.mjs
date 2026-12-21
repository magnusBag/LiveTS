#!/usr/bin/env node
// 5. Sync vs async (worker-thread) diffs: what they cost on the JS thread, and
// what that does to the event loop of a busy server.
//
// Part "cost" (in-process, engine only): for components of growing size,
//   - renderUs:      LiveView._render() of the new state (the user's TS code)
//   - syncUs:        engine.renderComponentMessage(), i.e. main-thread time of a sync diff
//   - asyncMainUs:   main-thread time per renderComponentMessageAsync() call
//                    (event-loop active time over a batch of concurrent calls / calls)
//   - asyncLatencyUs: time from call to resolved Promise, one call at a time
//
// Part "crossover" (network): C clients all on components of one size, closed
// loop, every diff sync (threshold Infinity) vs every diff async (threshold 0).
// Shows from which component size the worker-thread hop pays off.
//
// Part "load" (network, server in its own process): H clients each hammer
// their own large component (closed loop, `touch` events) while one probe
// client sends counter `increment`s and another GETs `/` (a full server-side
// render over HTTP), each one request at a time. Run once with every diff
// synchronous (asyncDiffThreshold = Infinity) and once with the given
// threshold. Reports heavy updates/s, probe latencies, and the server's
// event-loop delay (perf_hooks.monitorEventLoopDelay, 1 ms resolution) and
// utilization.
//
//   node bench/async-diff.mjs [--part cost,crossover,load] [--budget-ms 1000]
//        [--sizes counter,list30,list100,list300,list1000] [--crossover-clients 1,16]
//        [--heavy list1000,list5000,page] [--clients 4,16] [--duration 5]
//        [--threshold <chars>] [--out f.json]

import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  loadLiveTS,
  resolveRoot,
  gitRev,
  summarize,
  round,
  emit,
  argValue
} from './lib/common.mjs';
import { makeComponents } from './lib/components.mjs';
import { startServer, openClient, httpGet } from './lib/client.mjs';

const root = resolveRoot();
const L = loadLiveTS(root);
if (
  L.version !== 'v2' ||
  typeof L.rust.LiveTsEngine.prototype.renderComponentMessageAsync !== 'function'
) {
  console.error('async-diff.mjs needs a checkout with renderComponentMessageAsync');
  process.exit(1);
}
const PARTS = new Set(String(argValue('part', 'cost,crossover,load')).split(','));
const SIZES = String(argValue('sizes', 'counter,list30,list100,list300,list1000')).split(',');
const CROSS_CLIENTS = String(argValue('crossover-clients', '1,16')).split(',').map(Number);
const BUDGET_MS = Number(argValue('budget-ms', 1000));
const HEAVY = String(argValue('heavy', 'list1000,list5000,page')).split(',');
const CLIENTS = String(argValue('clients', '4,16')).split(',').map(Number);
const DURATION_S = Number(argValue('duration', 5));
const WARMUP_S = Number(argValue('warmup', 1));
const THRESHOLD = Number(argValue('threshold', L.core.DEFAULT_ASYNC_DIFF_THRESHOLD ?? 16384));

const { BenchCounter, BenchList, BenchPage } = makeComponents(L.core);
const engine = new L.rust.LiveTsEngine();
const ID = '0123abcd-4567-89ef-0123-456789abcdef';

// ---------------------------------------------------------------- cost

async function makeCase(Cls, init, mutate) {
  const c = new Cls({ id: ID });
  await c._mount();
  Object.assign(c.state, init);
  const oldHtml = c._render();
  c.state = { ...c.state, ...mutate(c.state) };
  const newHtml = c._render();
  return { c, oldHtml, newHtml, id: c.getComponentId() };
}

const rows = n => Array.from({ length: n }, (_, i) => `Row ${i}`);
const costCases = [['counter', BenchCounter, { count: 0 }, s => ({ count: s.count + 1 })]];
for (const n of [10, 30, 100, 300, 1000, 3000, 10000]) {
  costCases.push([
    `list ${n}`,
    BenchList,
    { rows: rows(n) },
    s => ({ rows: s.rows.map((r, i) => (i === s.rows.length >> 1 ? 'Row CHANGED' : r)) })
  ]);
}
costCases.push(['page ~50KB', BenchPage, {}, () => ({ marker: 'CHANGED' })]);

/** Mean µs of fn() over the time budget, after a warm-up. */
function timeSync(fn, budget) {
  const warm = performance.now() + Math.min(200, budget / 4);
  while (performance.now() < warm) fn();
  const samples = [];
  const end = performance.now() + budget;
  while ((performance.now() < end || samples.length < 30) && samples.length < 100000) {
    const t0 = performance.now();
    fn();
    samples.push((performance.now() - t0) * 1000);
  }
  return summarize(samples);
}

async function runCost() {
  const out = [];
  for (const [name, Cls, init, mutate] of costCases) {
    const { c, oldHtml, newHtml, id } = await makeCase(Cls, init, mutate);
    const sync = timeSync(() => engine.renderComponentMessage(id, oldHtml, newHtml), BUDGET_MS);
    const render = timeSync(() => c._render(), BUDGET_MS / 2);

    // Latency: one call at a time.
    const call = () => engine.renderComponentMessageAsync(id, oldHtml, newHtml);
    for (let i = 0; i < 20; i++) await call();
    const lat = [];
    let end = performance.now() + BUDGET_MS;
    while ((performance.now() < end || lat.length < 30) && lat.length < 50000) {
      const t0 = performance.now();
      await call();
      lat.push((performance.now() - t0) * 1000);
    }

    // Main-thread cost: batches of concurrent calls; event-loop active time / calls.
    const BATCH = 64;
    let calls = 0;
    const elu0 = performance.eventLoopUtilization();
    const t0 = performance.now();
    end = t0 + BUDGET_MS;
    while (performance.now() < end || calls < 256) {
      const ps = [];
      for (let i = 0; i < BATCH; i++) ps.push(call());
      await Promise.all(ps);
      calls += BATCH;
    }
    const wallMs = performance.now() - t0;
    const elu = performance.eventLoopUtilization(elu0);
    const l = summarize(lat);
    out.push({
      case: name,
      htmlChars: Math.max(oldHtml.length, newHtml.length),
      renderUs: round(render.mean, 1),
      syncUs: round(sync.mean, 1),
      syncP99Us: round(sync.p99, 1),
      asyncMainUs: round((elu.active * 1000) / calls, 1),
      asyncLatencyUs: round(l.mean, 1),
      asyncLatencyP99Us: round(l.p99, 1),
      asyncDiffsPerSec: round((calls / wallMs) * 1000, 0)
    });
    console.error(`[async-diff cost] ${name}: ${JSON.stringify(out.at(-1))}`);
  }
  return out;
}

// ---------------------------------------------------------------- load

// page path and the event that changes it
const PAGES = {
  counter: ['/', 'increment'],
  page: ['/page', 'touch']
};
const pageFor = name => PAGES[name] ?? [`/list?rows=${Number(name.replace('list', ''))}`, 'touch'];

async function openMany(server, name, n) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(await openClient(L, server, pageFor(name)[0]));
  return out;
}

/** Closed loop: next event as soon as the previous patch arrived. */
function makeLoop(state) {
  return async (c, event, lat) => {
    while (!state.stop) {
      try {
        const r = await c.send(event);
        if (state.recording) lat.push(r.ms);
      } catch {
        if (!state.stop) state.errors++;
      }
    }
  };
}

async function measureWindow(server, state) {
  await new Promise(r => setTimeout(r, WARMUP_S * 1000));
  await server.request('lagReset');
  await server.request('resetCpu');
  state.recording = true;
  const t0 = performance.now();
  await new Promise(r => setTimeout(r, DURATION_S * 1000));
  state.recording = false;
  const elapsed = (performance.now() - t0) / 1000;
  const lag = await server.request('lag');
  const stats = await server.request('stats');
  return {
    elapsed,
    eventLoopDelayMs: {
      mean: round(lag.meanMs, 2),
      p50: round(lag.p50Ms, 2),
      p99: round(lag.p99Ms, 2),
      max: round(lag.maxMs, 2)
    },
    eventLoopUtilization: round(lag.elu, 2),
    serverCpuPct: round(((stats.cpuUserMs + stats.cpuSystemMs) / (elapsed * 1000)) * 100, 0)
  };
}

const latency = lat => {
  const s = summarize(lat);
  return { p50: round(s.p50, 2), p99: round(s.p99, 2), max: round(s.max, 2) };
};
const label = t => (Number.isFinite(t) ? t : 'Infinity');

async function runCrossover(size, C, threshold) {
  const server = await startServer(root, { asyncDiffThreshold: String(threshold) });
  try {
    const clients = await openMany(server, size, C);
    await new Promise(r => setTimeout(r, 200));
    const state = { stop: false, recording: false, errors: 0 };
    const lat = [];
    const loop = makeLoop(state);
    const loops = clients.map(c => loop(c, pageFor(size)[1], lat));
    const w = await measureWindow(server, state);
    state.stop = true;
    await Promise.all(loops);
    for (const c of clients) c.close();
    return {
      size,
      clients: C,
      threshold: label(threshold),
      updatesPerSec: round(lat.length / w.elapsed, 0),
      latencyMs: latency(lat),
      eventLoopDelayMs: w.eventLoopDelayMs,
      eventLoopUtilization: w.eventLoopUtilization,
      serverCpuPct: w.serverCpuPct,
      errors: state.errors
    };
  } finally {
    await server.stop();
  }
}

async function runLoad(heavy, H, threshold) {
  const server = await startServer(root, { asyncDiffThreshold: String(threshold) });
  try {
    const heavyClients = await openMany(server, heavy, H);
    const probe = await openClient(L, server, '/');
    await new Promise(r => setTimeout(r, 200));

    const state = { stop: false, recording: false, errors: 0 };
    const heavyLat = [];
    const probeLat = [];
    const httpLat = [];
    const loop = makeLoop(state);
    const httpLoop = async () => {
      while (!state.stop) {
        try {
          const r = await httpGet(server.port, '/');
          if (state.recording) httpLat.push(r.ms);
        } catch {
          if (!state.stop) state.errors++;
        }
      }
    };
    const loops = [
      ...heavyClients.map(c => loop(c, 'touch', heavyLat)),
      loop(probe, 'increment', probeLat),
      httpLoop()
    ];
    const w = await measureWindow(server, state);
    state.stop = true;
    await Promise.all(loops);
    for (const c of [...heavyClients, probe]) c.close();

    return {
      heavy,
      heavyClients: H,
      threshold: label(threshold),
      mode: !Number.isFinite(threshold) ? 'sync' : threshold === 0 ? 'all async' : 'threshold',
      heavyUpdatesPerSec: round(heavyLat.length / w.elapsed, 0),
      heavyLatencyMs: latency(heavyLat),
      probeEventsPerSec: round(probeLat.length / w.elapsed, 0),
      probeLatencyMs: latency(probeLat),
      httpGetsPerSec: round(httpLat.length / w.elapsed, 0),
      httpLatencyMs: latency(httpLat),
      eventLoopDelayMs: w.eventLoopDelayMs,
      eventLoopUtilization: w.eventLoopUtilization,
      serverCpuPct: w.serverCpuPct,
      errors: state.errors
    };
  } finally {
    await server.stop();
  }
}

// ---------------------------------------------------------------- main

const result = {
  bench: 'async-diff',
  version: L.version,
  root: path.basename(root),
  rev: gitRev(root),
  uvThreadpoolSize: Number(process.env.UV_THREADPOOL_SIZE || 4)
};
if (PARTS.has('cost')) result.cost = await runCost();
if (PARTS.has('crossover')) {
  result.crossover = [];
  for (const size of SIZES) {
    for (const C of CROSS_CLIENTS) {
      for (const threshold of [Infinity, 0]) {
        const r = await runCrossover(size, C, threshold);
        result.crossover.push(r);
        console.error(
          `[async-diff crossover] ${size} C=${C} threshold=${r.threshold}: ` +
            `${r.updatesPerSec} upd/s, p50 ${r.latencyMs.p50} ms, p99 ${r.latencyMs.p99} ms, ` +
            `loop delay p99 ${r.eventLoopDelayMs.p99} ms`
        );
      }
    }
  }
}
if (PARTS.has('load')) {
  result.threshold = THRESHOLD;
  result.durationS = DURATION_S;
  result.load = [];
  for (const heavy of HEAVY) {
    for (const H of CLIENTS) {
      for (const threshold of [...new Set([Infinity, 0, THRESHOLD])]) {
        const r = await runLoad(heavy, H, threshold);
        result.load.push(r);
        console.error(
          `[async-diff load] ${heavy} H=${H} ${r.mode}: ${r.heavyUpdatesPerSec} upd/s, ` +
            `probe p99 ${r.probeLatencyMs.p99} ms, GET p99 ${r.httpLatencyMs.p99} ms, ` +
            `loop delay p99 ${r.eventLoopDelayMs.p99} ms`
        );
      }
    }
  }
}
emit(result);
