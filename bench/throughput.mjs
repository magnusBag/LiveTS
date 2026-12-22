#!/usr/bin/env node
// 3. Throughput / concurrency. C clients, each with its own counter component
// and WebSocket, each sending `increment` as soon as the previous patch arrives
// (closed loop) for --duration seconds. Server in a separate process.
//
//   node bench/throughput.mjs [--root <checkout>] [--clients 1,10,100] [--duration 10] [--out f.json]

import path from 'node:path';
import {
  loadLiveTS,
  resolveRoot,
  gitRev,
  summarize,
  round,
  mb,
  emit,
  argValue,
  serverFeatures
} from './lib/common.mjs';
import { startServer, openClient } from './lib/client.mjs';

const root = resolveRoot();
const L = loadLiveTS(root);
const LEVELS = String(argValue('clients', '1,10,100')).split(',').map(Number);
const DURATION_S = Number(argValue('duration', 10));
const WARMUP_S = Number(argValue('warmup', 2));

async function runLevel(C) {
  // Fresh server per level so RSS before/after is attributable to this level.
  const server = await startServer(root);
  try {
    await server.request('gc');
    const before = await server.request('stats');

    const clients = [];
    for (let i = 0; i < C; i++) clients.push(await openClient(L, server));
    await new Promise(r => setTimeout(r, 200)); // let joins land
    const afterConnect = await server.request('stats');

    let recording = false;
    let stop = false;
    const lat = [];
    let count = 0;
    let errors = 0;
    const loop = async c => {
      while (!stop) {
        try {
          const r = await c.send('increment');
          if (recording) {
            lat.push(r.ms);
            count++;
          }
        } catch {
          errors++;
          if (stop) break;
        }
      }
    };
    const loops = clients.map(loop);

    await new Promise(r => setTimeout(r, WARMUP_S * 1000));
    await server.request('resetCpu');
    const cpu0 = process.cpuUsage();
    recording = true;
    const t0 = performance.now();
    await new Promise(r => setTimeout(r, DURATION_S * 1000));
    recording = false;
    const elapsed = (performance.now() - t0) / 1000;
    const genCpu = process.cpuUsage(cpu0);
    const during = await server.request('stats');
    stop = true;
    await Promise.all(loops);

    await server.request('gc');
    const after = await server.request('stats');
    for (const c of clients) c.close();

    const s = summarize(lat);
    return {
      clients: C,
      durationS: round(elapsed, 2),
      events: count,
      eventsPerSec: round(count / elapsed, 0),
      latencyMs: {
        p50: round(s.p50, 3),
        p95: round(s.p95, 3),
        p99: round(s.p99, 3),
        max: round(s.max, 3)
      },
      errors,
      serverCpuPct: round(((during.cpuUserMs + during.cpuSystemMs) / (elapsed * 1000)) * 100, 0),
      loadgenCpuPct: round(((genCpu.user + genCpu.system) / 1000 / (elapsed * 1000)) * 100, 0),
      serverRssMB: {
        idleBefore: mb(before.rss),
        afterConnect: mb(afterConnect.rss),
        duringLoad: mb(during.rss),
        afterLoadGc: mb(after.rss)
      },
      serverHeapUsedMB: { idleBefore: mb(before.heapUsed), afterLoadGc: mb(after.heapUsed) },
      activeComponents: after.activeComponents
    };
  } finally {
    await server.stop();
  }
}

const levels = [];
for (const C of LEVELS) {
  levels.push(await runLevel(C));
  console.error(`[throughput ${L.version}] C=${C}: ${levels.at(-1).eventsPerSec} ev/s`);
}
emit({
  bench: 'throughput',
  version: L.version,
  root: path.basename(root),
  rev: gitRev(root),
  features: serverFeatures(),
  durationS: DURATION_S,
  levels
});
