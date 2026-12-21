#!/usr/bin/env node
// 5. Server pushes: a chat room receiving a stream of pub/sub messages.
//
// C WebSocket clients each join K `BenchChat` components (K > 1: several live
// components on one connection, e.g. a dashboard). The server process
// publishes messages to the room itself (no IPC per message):
//   steady  `--rate` messages/s, one per timer callback
//   burst   every second `--burst` messages, each from its own setImmediate
//           callback (a broker adapter delivering one message per I/O callback)
// Each message carries its publish time; clients record publish → patch
// latency for every message (first arrival per component), and count frames
// and bytes. Server CPU is measured over the publish window. Needs protocol v2
// (pub/sub); run with `--batch 0,16` to also try `renderBatchMs` windows
// (ignored by checkouts without the option).
//
//   node bench/push.mjs [--root <checkout>] [--clients 100] [--duration 5]
//        [--rate 100] [--burst 100] [--batch 0] [--scenarios steady,burst,multi] [--out f.json]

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
import { startServer, httpGet, extractIds } from './lib/client.mjs';

const root = resolveRoot();
const L = loadLiveTS(root);
if (L.version !== 'v2') {
  console.error('push.mjs needs a protocol v2 checkout (pub/sub)');
  process.exit(2);
}
const CLIENTS = Number(argValue('clients', 100));
const DURATION_S = Number(argValue('duration', 5));
const RATE = Number(argValue('rate', 100));
const BURST = Number(argValue('burst', 100));
const BATCHES = String(argValue('batch', '0')).split(',').map(Number);
const SCENARIOS = String(argValue('scenarios', 'steady,burst,multi')).split(',');
const hasSkip = typeof L.core.LiveView.prototype._needsRender === 'function';

const now = () => performance.timeOrigin + performance.now();
const MSG = /m(\d+)@(\d+\.\d+)/g;

/** One socket joined to `perConn` chat components. */
async function openChatClient(server, perConn) {
  const comps = [];
  for (let i = 0; i < perConn; i++) {
    const { status, body } = await httpGet(server.port, '/chat');
    if (status !== 200) throw new Error(`GET /chat → ${status}`);
    comps.push(extractIds(body));
  }
  const ws = new L.WebSocket(`ws://localhost:${server.wsPort}/livets-ws`, {
    headers: { Origin: `http://localhost:${server.port}` },
    perMessageDeflate: false
  });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  ws.on('error', () => {});
  const state = {
    frames: 0,
    bytes: 0,
    latencies: [],
    maxSeq: new Map(comps.map(c => [c.id, 0])),
    recording: false
  };
  ws.on('message', data => {
    const t = now();
    const text = data.toString();
    if (!state.recording) return;
    state.frames++;
    state.bytes += Buffer.byteLength(text);
    // ["p","<id>",[...]]: the id is the second element
    const id = text.slice(6, 6 + 36);
    let max = state.maxSeq.get(id) ?? 0;
    const start = max;
    for (const m of text.matchAll(MSG)) {
      const seq = Number(m[1]);
      if (seq > start) {
        state.latencies.push(t - Number(m[2]));
        if (seq > max) max = seq;
      }
    }
    state.maxSeq.set(id, max);
  });
  for (const c of comps) ws.send(JSON.stringify(['j', c.id, c.token]));
  return { ws, state };
}

async function runScenario(name, renderBatchMs) {
  const perConn = name === 'multi' ? 5 : 1;
  const clientsN = name === 'multi' ? Math.max(1, Math.round(CLIENTS / perConn)) : CLIENTS;
  const mode = name === 'burst' ? 'burst' : 'steady';
  const server = await startServer(root, { renderBatchMs });
  try {
    const clients = [];
    for (let i = 0; i < clientsN; i++) clients.push(await openChatClient(server, perConn));
    await new Promise(r => setTimeout(r, 300)); // let joins land
    for (const c of clients) c.state.recording = true;
    await server.request('resetCpu');
    const t0 = performance.now();
    const { count } = await server.request('publish', {
      mode,
      rate: RATE,
      burst: BURST,
      durationMs: DURATION_S * 1000
    });
    await new Promise(r => setTimeout(r, 300)); // drain in-flight frames
    const elapsed = (performance.now() - t0) / 1000;
    const stats = await server.request('stats');
    for (const c of clients) c.state.recording = false;

    const lat = clients.flatMap(c => c.state.latencies);
    const frames = clients.reduce((a, c) => a + c.state.frames, 0);
    const bytes = clients.reduce((a, c) => a + c.state.bytes, 0);
    const components = clientsN * perConn;
    let delivered = 0;
    for (const c of clients) for (const v of c.state.maxSeq.values()) if (v === count) delivered++;
    for (const c of clients) c.ws.close();
    const s = summarize(lat);
    return {
      scenario: name,
      mode,
      renderBatchMs: hasSkip ? renderBatchMs : 'n/a',
      clients: clientsN,
      componentsPerConnection: perConn,
      messagesPublished: count,
      framesReceived: frames,
      framesPerComponentPerMessage: round(frames / (components * count), 3),
      kbPerSec: round(bytes / 1024 / elapsed, 0),
      latencyMs: { p50: round(s.p50, 2), p99: round(s.p99, 2), max: round(s.max, 2) },
      serverCpuPct: round(((stats.cpuUserMs + stats.cpuSystemMs) / (elapsed * 1000)) * 100, 0),
      componentsWithLastMessage: `${delivered}/${components}`
    };
  } finally {
    await server.stop();
  }
}

const runs = [];
for (const name of SCENARIOS) {
  for (const b of hasSkip ? BATCHES : [0]) {
    const r = await runScenario(name, b);
    runs.push(r);
    console.error(
      `[push ${L.version}] ${name} batch=${r.renderBatchMs}: ${r.framesReceived} frames, ` +
        `p50 ${r.latencyMs.p50} ms, p99 ${r.latencyMs.p99} ms, cpu ${r.serverCpuPct}%`
    );
  }
}
emit({
  bench: 'push',
  version: L.version,
  root: path.basename(root),
  rev: gitRev(root),
  durationS: DURATION_S,
  rate: RATE,
  burst: BURST,
  runs
});
