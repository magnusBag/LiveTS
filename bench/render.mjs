#!/usr/bin/env node
// 5. Initial page render + memory growth of unjoined components.
//
// Phase A: GET / (full SSR of the counter page) --requests times, sequentially
//          over keep-alive; report p50/p99 latency.
// Phase B: --gets more GETs without ever opening a WebSocket. Record server RSS,
//          heapUsed and activeComponents right after, then wait past the join
//          timeout (v2: ServerOptions.joinTimeoutMs = --join-timeout-ms) and
//          record again. The original version has no reaper.
//
//   node bench/render.mjs [--root <checkout>] [--requests 1000] [--gets 10000]
//                         [--join-timeout-ms 2000] [--out f.json]

import path from 'node:path';
import {
  loadLiveTS,
  resolveRoot,
  gitRev,
  summarize,
  round,
  mb,
  emit,
  argValue
} from './lib/common.mjs';
import { startServer, httpGet } from './lib/client.mjs';

const root = resolveRoot();
const L = loadLiveTS(root);
const REQUESTS = Number(argValue('requests', 1000));
const GETS = Number(argValue('gets', 10000));
const JOIN_TIMEOUT_MS = Number(argValue('join-timeout-ms', 2000));
// Phase A must not be disturbed by reaping, and phase B needs the reaper: use
// the short timeout throughout but run phase A first and wait it out.
const server = await startServer(root, { joinTimeoutMs: JOIN_TIMEOUT_MS });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const snap = async label => {
  await server.request('gc');
  const s = await server.request('stats');
  return {
    label,
    rssMB: mb(s.rss),
    heapUsedMB: mb(s.heapUsed),
    externalMB: mb(s.external),
    activeComponents: s.activeComponents
  };
};

let result;
try {
  // warmup
  for (let i = 0; i < 200; i++) await httpGet(server.port, '/');
  const lat = [];
  let bytes = 0;
  for (let i = 0; i < REQUESTS; i++) {
    const r = await httpGet(server.port, '/');
    if (r.status !== 200) throw new Error(`GET / → ${r.status}`);
    lat.push(r.ms);
    bytes = Buffer.byteLength(r.body);
  }
  const s = summarize(lat);

  await sleep(JOIN_TIMEOUT_MS + 1000);
  const memory = [await snap('baseline (after render phase + one join timeout)')];

  const t0 = performance.now();
  // 8 concurrent request streams to get through 10k quickly.
  let issued = 0;
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      while (issued < GETS) {
        issued++;
        await httpGet(server.port, '/');
      }
    })
  );
  const getsMs = performance.now() - t0;
  memory.push(await snap(`after ${GETS} GETs (no join)`));
  await sleep(JOIN_TIMEOUT_MS + 1500);
  memory.push(await snap(`+${JOIN_TIMEOUT_MS + 1500} ms (past join timeout)`));
  await sleep(5000);
  memory.push(await snap(`+${JOIN_TIMEOUT_MS + 6500} ms`));

  result = {
    bench: 'render',
    version: L.version,
    root: path.basename(root),
    rev: gitRev(root),
    pageBytes: bytes,
    render: {
      requests: REQUESTS,
      p50Ms: round(s.p50, 3),
      p95Ms: round(s.p95, 3),
      p99Ms: round(s.p99, 3),
      meanMs: round(s.mean, 3),
      reqPerSecSequential: round(REQUESTS / (lat.reduce((a, b) => a + b, 0) / 1000), 0)
    },
    unjoinedGets: GETS,
    unjoinedGetsPerSec: round(GETS / (getsMs / 1000), 0),
    joinTimeoutMs: L.version === 'v2' ? JOIN_TIMEOUT_MS : 'n/a (no reaper)',
    memory
  };
} finally {
  await server.stop();
}
emit(result);
