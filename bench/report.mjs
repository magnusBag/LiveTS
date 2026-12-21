#!/usr/bin/env node
// Renders markdown tables from one or two run-all result directories.
//
//   node bench/report.mjs <current dir> [<baseline dir>]

import fs from 'node:fs';
import path from 'node:path';

const [curDir, baseDir] = process.argv.slice(2);
if (!curDir) {
  console.error('usage: node bench/report.mjs <current dir> [<baseline dir>]');
  process.exit(1);
}
const load = (dir, name) => {
  if (!dir) return null;
  const f = path.join(dir, `${name}.json`);
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
};
const runs = [
  { label: null, dir: curDir },
  ...(baseDir ? [{ label: null, dir: baseDir }] : [])
].map(r => {
  const m = load(r.dir, 'machine');
  return { ...r, label: m ? `${m.version} @ ${m.rev}` : path.basename(r.dir), machine: m };
});

const out = [];
const p = s => out.push(s);
const table = (head, rows) => {
  p(`| ${head.join(' | ')} |`);
  p(`|${head.map(() => '---').join('|')}|`);
  for (const r of rows) p(`| ${r.map(c => String(c).replace(/\|/g, '\\|')).join(' | ')} |`);
  p('');
};
const fmt = v =>
  v === undefined || v === null
    ? '–'
    : typeof v === 'number'
      ? v.toLocaleString('en-US')
      : String(v);

// Machine
const m = runs[0].machine;
if (m) {
  p('### Machine');
  p('');
  table(
    ['CPU', 'Logical cores', 'RAM', 'OS', 'Node', 'rustc', 'Governor'],
    [[m.cpu, m.logicalCores, `${m.totalMemGB} GB`, m.os, m.node, m.rustc, m.cpuGovernor]]
  );
}

// 1. differ
const diffs = runs.map(r => load(r.dir, 'differ'));
if (diffs[0]) {
  p('### 1. Differ / message generation (`engine.renderComponentMessage`, µs per call)');
  p('');
  const head = ['Case'];
  for (const r of runs) head.push(`${r.label} mean`, 'p50', 'p99', 'frame B', 'ops');
  const rows = diffs[0].results.map((c, i) => {
    const row = [c.case];
    for (const d of diffs) {
      const x = d?.results[i];
      if (!x) {
        row.push('–', '–', '–', '–', '–');
        continue;
      }
      const ops =
        Object.entries(x.patchOps)
          .map(([k, v]) => `${k}×${v}`)
          .join(' ') || '(none)';
      const flags = [];
      if (x.frameValidJson === false) flags.push('**invalid JSON**');
      if (x.containsNewContent === false) flags.push('**change missing**');
      if (x.frameIsNull) flags.push('null');
      row.push(
        fmt(x.meanUs),
        fmt(x.p50Us),
        fmt(x.p99Us),
        fmt(x.frameBytes),
        ops + (flags.length ? ` ${flags.join(' ')}` : '')
      );
    }
    return row;
  });
  table(head, rows);
}

// 2. roundtrip + 4. wire
const rts = runs.map(r => load(r.dir, 'roundtrip'));
if (rts[0]) {
  p(`### 2. Event round-trip over WebSocket (N=${rts[0].n} sequential increments, ms)`);
  p('');
  table(
    ['Version', 'mean', 'p50', 'p95', 'p99', 'max', 'events/s'],
    rts
      .filter(Boolean)
      .map((x, i) => [
        runs[i].label,
        x.latencyMs.mean,
        x.latencyMs.p50,
        x.latencyMs.p95,
        x.latencyMs.p99,
        x.latencyMs.max,
        fmt(x.eventsPerSec)
      ])
  );
  if (rts.some(x => x?.noop)) {
    p(
      `### 2b. No-op event round trip (N=${rts[0].n} sequential \`noop\` events with refs, ms; answered by an ack frame)`
    );
    p('');
    table(
      ['Version', 'mean', 'p50', 'p95', 'p99', 'max', 'events/s'],
      rts
        .map((x, i) => [x, runs[i].label])
        .filter(([x]) => x?.noop)
        .map(([x, label]) => [
          label,
          x.noop.latencyMs.mean,
          x.noop.latencyMs.p50,
          x.noop.latencyMs.p95,
          x.noop.latencyMs.p99,
          x.noop.latencyMs.max,
          fmt(x.noop.eventsPerSec)
        ])
    );
  }
  p('### 4. Bytes on the wire per counter increment (WS payload, excluding WS framing)');
  p('');
  table(
    ['Version', 'client→server B', 'server→client B (avg)', 'total B', 'example server frame'],
    rts
      .filter(Boolean)
      .map((x, i) => [
        runs[i].label,
        x.wire.clientFrameBytes,
        x.wire.serverFrameBytesAvg,
        Math.round((x.wire.clientFrameBytes + x.wire.serverFrameBytesAvg) * 10) / 10,
        '`' + x.wire.exampleServerFrames[0].frame + '`'
      ])
  );
}

// 3. throughput
const tps = runs.map(r => load(r.dir, 'throughput'));
if (tps[0]) {
  p(`### 3. Throughput, closed loop (${tps[0].durationS}s per level)`);
  p('');
  const rows = [];
  for (let i = 0; i < tps.length; i++) {
    const t = tps[i];
    if (!t) continue;
    for (const l of t.levels) {
      rows.push([
        runs[i].label,
        l.clients,
        fmt(l.eventsPerSec),
        l.latencyMs.p50,
        l.latencyMs.p99,
        l.errors,
        `${l.serverCpuPct}%`,
        `${l.loadgenCpuPct}%`,
        `${l.serverRssMB.idleBefore} → ${l.serverRssMB.duringLoad} → ${l.serverRssMB.afterLoadGc}`
      ]);
    }
  }
  table(
    [
      'Version',
      'C',
      'events/s',
      'p50 ms',
      'p99 ms',
      'errors',
      'server CPU',
      'loadgen CPU',
      'server RSS MB (idle → load → after+GC)'
    ],
    rows
  );
}

// 5. render + memory
const rs = runs.map(r => load(r.dir, 'render'));
if (rs[0]) {
  p(
    `### 5a. Initial page render (GET /, ${rs[0].render.requests} sequential keep-alive requests, ms)`
  );
  p('');
  table(
    ['Version', 'page B', 'mean', 'p50', 'p95', 'p99', 'req/s (sequential)'],
    rs
      .filter(Boolean)
      .map((x, i) => [
        runs[i].label,
        x.pageBytes,
        x.render.meanMs,
        x.render.p50Ms,
        x.render.p95Ms,
        x.render.p99Ms,
        fmt(x.render.reqPerSecSequential)
      ])
  );
  p(
    `### 5b. Unjoined components: ${fmt(rs[0].unjoinedGets)} GETs without a WebSocket (server after forced GC)`
  );
  p('');
  const rows = [];
  rs.forEach((x, i) => {
    if (!x) return;
    for (const s of x.memory)
      rows.push([runs[i].label, s.label, fmt(s.activeComponents), s.rssMB, s.heapUsedMB]);
  });
  table(['Version', 'Point', 'activeComponents', 'RSS MB', 'heapUsed MB'], rows);
}

// 6. server pushes
const pushes = runs.map(r => load(r.dir, 'push'));
if (pushes[0]) {
  p(
    `### 6. Server pushes: chat room over pub/sub (${pushes[0].durationS}s, steady ${pushes[0].rate} msg/s, burst ${pushes[0].burst} msg/s)`
  );
  p('');
  const rows = [];
  pushes.forEach((x, i) => {
    if (!x) return;
    for (const r of x.runs)
      rows.push([
        runs[i].label,
        r.scenario,
        r.renderBatchMs,
        `${r.clients}×${r.componentsPerConnection}`,
        fmt(r.messagesPublished),
        fmt(r.framesReceived),
        r.framesPerComponentPerMessage,
        r.latencyMs.p50,
        r.latencyMs.p99,
        `${r.serverCpuPct}%`,
        fmt(r.kbPerSec)
      ]);
  });
  table(
    [
      'Version',
      'Scenario',
      'renderBatchMs',
      'clients×components',
      'messages',
      'frames',
      'frames/component/msg',
      'p50 ms',
      'p99 ms',
      'server CPU',
      'KB/s'
    ],
    rows
  );
}

// 7. async diffs (current run only)
const ad = load(curDir, 'async-diff');
if (ad?.cost) {
  p('### 7a. Diff cost on the JS thread, sync vs async (µs per diff)');
  p('');
  table(
    [
      'Case',
      'HTML chars',
      'render',
      'sync diff',
      'async: JS-thread time',
      'async: latency',
      'async latency p99'
    ],
    ad.cost.map(c => [
      c.case,
      fmt(c.htmlChars),
      fmt(c.renderUs),
      fmt(c.syncUs),
      fmt(c.asyncMainUs),
      fmt(c.asyncLatencyUs),
      fmt(c.asyncLatencyP99Us)
    ])
  );
}
if (ad?.crossover) {
  p('### 7b. All sync (threshold ∞) vs all async (threshold 0), C clients on one component size');
  p('');
  const rows = [];
  for (let i = 0; i + 1 < ad.crossover.length; i += 2) {
    const [s, a] = [ad.crossover[i], ad.crossover[i + 1]];
    rows.push([
      s.size,
      s.clients,
      `${fmt(s.updatesPerSec)} / ${fmt(a.updatesPerSec)}`,
      `${s.latencyMs.p50} / ${a.latencyMs.p50}`,
      `${s.latencyMs.p99} / ${a.latencyMs.p99}`,
      `${s.eventLoopDelayMs.p99} / ${a.eventLoopDelayMs.p99}`
    ]);
  }
  table(
    ['Size', 'C', 'updates/s sync / async', 'p50 ms', 'p99 ms', 'event-loop delay p99 ms'],
    rows
  );
}
if (ad?.load) {
  p(
    `### 7c. Large components under load + small probes (threshold = ${fmt(ad.threshold)} chars, ${ad.durationS} s)`
  );
  p('');
  table(
    [
      'Heavy',
      'H',
      'Mode',
      'heavy upd/s',
      'heavy p99 ms',
      'counter probe p50 / p99 ms',
      'GET / p50 / p99 ms',
      'loop delay p50 / p99 / max ms',
      'ELU'
    ],
    ad.load.map(r => [
      r.heavy,
      r.heavyClients,
      r.mode,
      fmt(r.heavyUpdatesPerSec),
      r.heavyLatencyMs.p99,
      `${r.probeLatencyMs.p50} / ${r.probeLatencyMs.p99}`,
      r.httpGetsPerSec ? `${r.httpLatencyMs.p50} / ${r.httpLatencyMs.p99}` : 'none completed',
      `${r.eventLoopDelayMs.p50} / ${r.eventLoopDelayMs.p99} / ${r.eventLoopDelayMs.max}`,
      r.eventLoopUtilization
    ])
  );
}

console.log(out.join('\n'));
