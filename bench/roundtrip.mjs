#!/usr/bin/env node
// 2. End-to-end event round-trip latency over a real WebSocket, and
// 4. bytes on the wire per counter increment.
//
// Server runs in a separate process (bench/lib/server-proc.mjs). One client:
// GET / → extract component id (+ join token) → WS connect → join (v2) →
// warmup → N sequential `increment` events, each timed from ws.send() to the
// arrival of its patch frame. On protocol v2 a second client then sends N
// `noop` events (handler sets state to the value it already has) with event
// refs, each timed until its patch or ack frame arrives.
//
//   node bench/roundtrip.mjs [--root <checkout>] [--n 5000] [--warmup 500] [--out f.json]

import path from 'node:path';
import {
  loadLiveTS,
  resolveRoot,
  gitRev,
  summarize,
  round,
  emit,
  argValue,
  serverFeatures
} from './lib/common.mjs';
import { startServer, openClient } from './lib/client.mjs';

const root = resolveRoot();
const L = loadLiveTS(root);
const N = Number(argValue('n', 5000));
const WARMUP = Number(argValue('warmup', 500));

const server = await startServer(root);
let result;
try {
  const client = await openClient(L, server);
  // Join is fire-and-forget; give the server a moment to bind the component.
  await new Promise(r => setTimeout(r, 100));

  for (let i = 0; i < WARMUP; i++) await client.send('increment');

  const lat = [];
  const inBytes = [];
  const outBytes = [];
  const samples = [];
  const t0 = performance.now();
  for (let i = 0; i < N; i++) {
    const r = await client.send('increment');
    lat.push(r.ms);
    inBytes.push(r.inBytes);
    outBytes.push(r.outBytes);
    if (i < 3 || i === 8 || i === 9) samples.push({ i, frame: r.frame });
  }
  const wallMs = performance.now() - t0;
  const s = summarize(lat);

  let noop;
  if (server.version === 'v2') {
    const c2 = await openClient(L, server, { refs: true });
    await new Promise(r => setTimeout(r, 100));
    for (let i = 0; i < WARMUP; i++) await c2.send('noop');
    const nl = [];
    const n0 = performance.now();
    for (let i = 0; i < N; i++) nl.push((await c2.send('noop')).ms);
    const nWall = performance.now() - n0;
    const ns = summarize(nl);
    noop = {
      latencyMs: {
        mean: round(ns.mean, 3),
        p50: round(ns.p50, 3),
        p95: round(ns.p95, 3),
        p99: round(ns.p99, 3),
        max: round(ns.max, 3)
      },
      eventsPerSec: round(N / (nWall / 1000), 0)
    };
    c2.close();
  }
  const avg = a => a.reduce((x, y) => x + y, 0) / a.length;
  result = {
    bench: 'roundtrip',
    version: L.version,
    root: path.basename(root),
    rev: gitRev(root),
    features: serverFeatures(),
    n: N,
    warmup: WARMUP,
    latencyMs: {
      mean: round(s.mean, 3),
      p50: round(s.p50, 3),
      p95: round(s.p95, 3),
      p99: round(s.p99, 3),
      max: round(s.max, 3)
    },
    eventsPerSec: round(N / (wallMs / 1000), 0),
    noop,
    wire: {
      clientFrameBytes: round(avg(outBytes), 1),
      serverFrameBytesAvg: round(avg(inBytes), 1),
      serverFrameBytesMin: Math.min(...inBytes),
      serverFrameBytesMax: Math.max(...inBytes),
      exampleClientFrame:
        server.version === 'v2'
          ? JSON.stringify(['e', client.id, 'increment', '', false, 'BUTTON'])
          : `"e|${client.id.slice(0, 8)}|increment||0|button"`,
      exampleServerFrames: samples
    },
    unexpectedFrames: client.unexpected
  };
  client.close();
} finally {
  await server.stop();
}
emit(result);
