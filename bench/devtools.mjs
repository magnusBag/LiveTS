#!/usr/bin/env node
// Overhead of dev introspection (LiveTSServer `devtools`), three server modes:
//   production  NODE_ENV=production, devtools: true requested -> ignored, nothing
//               constructed (the stats confirm `devtools: false`)
//   off         dev, devtools: false
//   on          dev, devtools: true (records every event: payload, timings,
//               patches; the MCP endpoint and panel are idle)
//
// 1. In-process (the most stable number on a busy machine): one server per
//    mode in this process, the broker's send stubbed out, `increment` events
//    through server.handleClientEvent (handler + render + Rust diff + record).
//    Modes are interleaved, best (lowest) µs/event over the rounds is kept.
// 2. Over the wire: per mode and round, N sequential round trips over a real
//    WebSocket (p50/p99) and a closed-loop throughput run with C clients, the
//    server in its own process. Modes interleaved, median over rounds.
//
//   node bench/devtools.mjs [--rounds 3] [--n 3000] [--warmup 500] [--clients 10]
//                           [--duration 4] [--inproc-rounds 12] [--inproc-n 4000]
//                           [--modes production,off,on] [--out f.json]

import path from 'node:path';
import {
  loadLiveTS,
  resolveRoot,
  gitRev,
  summarize,
  round,
  emit,
  argValue
} from './lib/common.mjs';
import { startServer, openClient } from './lib/client.mjs';
import { makeComponents } from './lib/components.mjs';

const root = resolveRoot();
const L = loadLiveTS(root);
const ROUNDS = Number(argValue('rounds', 3));
const N = Number(argValue('n', 3000));
const WARMUP = Number(argValue('warmup', 500));
const CLIENTS = Number(argValue('clients', 10));
const DURATION_S = Number(argValue('duration', 4));

const INPROC_ROUNDS = Number(argValue('inproc-rounds', 12));
const INPROC_N = Number(argValue('inproc-n', 4000));

const MODES = {
  production: { devtools: true, nodeEnv: 'production' },
  off: { devtools: false, nodeEnv: 'development' },
  on: { devtools: true, nodeEnv: 'development' }
};

/** Builds an in-process server for a mode (NODE_ENV is read at construction). */
async function inProcessServer(mode, port) {
  const { BenchCounter } = makeComponents(L.core);
  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = MODES[mode].nodeEnv;
  const warn = console.warn;
  console.warn = () => {}; // "devtools is ignored in production"
  let server;
  const app = new L.hono.Hono();
  try {
    server = new L.core.LiveTSServer({ app, port, devtools: MODES[mode].devtools });
  } finally {
    process.env.NODE_ENV = prevEnv;
    console.warn = warn;
  }
  server.registerComponent('/', BenchCounter);
  server.send = () => {};
  const html = await (await app.request('/')).text();
  const id = /data-livets-id="([^"]+)"/.exec(html)[1];
  const token = /data-livets-token="([^"]+)"/.exec(html)[1];
  await server.handleJoin('c', id, token);
  return { server, id, constructed: server.getDevtools?.() !== undefined };
}

async function inProcess() {
  const log = console.log;
  console.log = () => {}; // startup banners
  const servers = {};
  let port = 47000 + Math.floor(Math.random() * 500) * 2;
  for (const mode of Object.keys(MODES)) servers[mode] = await inProcessServer(mode, (port += 2));
  console.log = log;
  const payload = () => ({
    type: 'increment',
    target: { tagName: 'button', value: '', checked: false, dataset: {} }
  });
  const best = Object.fromEntries(Object.keys(MODES).map(m => [m, Infinity]));
  for (let r = 0; r < INPROC_ROUNDS; r++) {
    for (const mode of Object.keys(MODES)) {
      const { server, id } = servers[mode];
      const t0 = performance.now();
      for (let i = 0; i < INPROC_N; i++) {
        await server.handleClientEvent('c', id, 'increment', payload());
      }
      best[mode] = Math.min(best[mode], ((performance.now() - t0) / INPROC_N) * 1000);
    }
  }
  for (const { server } of Object.values(servers)) await server.close();
  const out = {};
  for (const mode of Object.keys(MODES)) {
    out[mode] = {
      devtoolsConstructed: servers[mode].constructed,
      usPerEvent: round(best[mode], 1)
    };
  }
  console.error(
    `[devtools] in-process µs/event: ` +
      Object.entries(out)
        .map(([m, v]) => `${m} ${v.usPerEvent}`)
        .join(', ')
  );
  return out;
}

const inproc = await inProcess();

async function measure(mode) {
  const server = await startServer(root, MODES[mode]);
  try {
    // Sequential round trips (one client)
    const client = await openClient(L, server);
    await new Promise(r => setTimeout(r, 100));
    for (let i = 0; i < WARMUP; i++) await client.send('increment');
    const lat = [];
    for (let i = 0; i < N; i++) lat.push((await client.send('increment')).ms);
    client.close();
    const rt = summarize(lat);

    // Closed-loop throughput (C clients)
    const clients = [];
    for (let i = 0; i < CLIENTS; i++) clients.push(await openClient(L, server));
    await new Promise(r => setTimeout(r, 200));
    let stop = false;
    let recording = false;
    let count = 0;
    const loops = clients.map(async c => {
      while (!stop) {
        try {
          await c.send('increment');
          if (recording) count++;
        } catch {
          if (stop) break;
        }
      }
    });
    await new Promise(r => setTimeout(r, 1000));
    recording = true;
    const t0 = performance.now();
    await new Promise(r => setTimeout(r, DURATION_S * 1000));
    recording = false;
    const elapsed = (performance.now() - t0) / 1000;
    stop = true;
    await Promise.all(loops);
    for (const c of clients) c.close();
    await server.request('gc');
    const stats = await server.request('stats');
    return {
      devtoolsConstructed: stats.devtools,
      p50: rt.p50,
      p99: rt.p99,
      eventsPerSec: count / elapsed,
      heapUsedMB: stats.heapUsed / 1024 / 1024
    };
  } finally {
    await server.stop();
  }
}

// --modes on,off,production changes the order (each round rotates it, too)
const ORDER = String(argValue('modes', Object.keys(MODES).join(','))).split(',');
const runs = Object.fromEntries(Object.keys(MODES).map(m => [m, []]));
for (let r = 0; r < ROUNDS; r++) {
  const order = ORDER.slice(r % ORDER.length).concat(ORDER.slice(0, r % ORDER.length));
  for (const mode of order) {
    const result = await measure(mode);
    runs[mode].push(result);
    console.error(
      `[devtools] round ${r + 1} ${mode}: p50 ${result.p50.toFixed(3)} ms, ` +
        `${Math.round(result.eventsPerSec)} ev/s (C=${CLIENTS})`
    );
  }
}

const median = values => {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};
const modes = {};
for (const [mode, list] of Object.entries(runs)) {
  modes[mode] = {
    devtoolsConstructed: list.every(r => r.devtoolsConstructed),
    roundtripP50Ms: round(median(list.map(r => r.p50)), 3),
    roundtripP99Ms: round(median(list.map(r => r.p99)), 3),
    eventsPerSec: round(median(list.map(r => r.eventsPerSec)), 0),
    heapUsedMBAfterGc: round(median(list.map(r => r.heapUsedMB)), 1),
    runs: list.map(r => ({
      ...r,
      p50: round(r.p50, 3),
      p99: round(r.p99, 3),
      eventsPerSec: round(r.eventsPerSec, 0),
      heapUsedMB: round(r.heapUsedMB, 1)
    }))
  };
}
const pct = (a, b) => round(((a - b) / b) * 100, 1);
emit({
  bench: 'devtools',
  version: L.version,
  root: path.basename(root),
  rev: gitRev(root),
  rounds: ROUNDS,
  n: N,
  clients: CLIENTS,
  durationS: DURATION_S,
  modes,
  inProcess: {
    rounds: INPROC_ROUNDS,
    eventsPerRound: INPROC_N,
    modes: inproc,
    onVsOffUsPerEvent: round(inproc.on.usPerEvent - inproc.off.usPerEvent, 1),
    onVsOffPct: pct(inproc.on.usPerEvent, inproc.off.usPerEvent),
    productionVsOffPct: pct(inproc.production.usPerEvent, inproc.off.usPerEvent)
  },
  overhead: {
    onVsOff: {
      roundtripP50Pct: pct(modes.on.roundtripP50Ms, modes.off.roundtripP50Ms),
      throughputPct: pct(modes.on.eventsPerSec, modes.off.eventsPerSec)
    },
    productionVsOff: {
      roundtripP50Pct: pct(modes.production.roundtripP50Ms, modes.off.roundtripP50Ms),
      throughputPct: pct(modes.production.eventsPerSec, modes.off.eventsPerSec)
    }
  },
  note: 'on keeps at most 100 activity entries per component (200 components) and 200 errors'
});
