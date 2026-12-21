#!/usr/bin/env node
// Overhead of rate limiting and metrics. Runs roundtrip.mjs and
// throughput.mjs (10 clients) once per configuration, interleaved over
// several rounds so drift (thermal, other load) hits every configuration alike,
// and reports the median of each:
//
//   base      rateLimit: false, no metrics
//   limits    every limit on, set out of reach (the cost of checking only):
//             per-connection token bucket in Rust, per-handler check in the
//             in-memory store, per-IP join check
//   metrics   the built-in Prometheus collector
//   both      limits + metrics
//
//   node bench/overhead.mjs [--root <checkout>] [--rounds 3] [--n 3000] [--duration 5] [--out f.json]

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { BENCH_DIR, resolveRoot, gitRev, round, emit, argValue } from './lib/common.mjs';

const root = resolveRoot();
const ROUNDS = Number(argValue('rounds', 3));
const N = String(argValue('n', 3000));
const DURATION = String(argValue('duration', 5));
const CLIENTS = String(argValue('clients', 10));

const CONFIGS = {
  base: ['--limits', 'off', '--metrics', 'off'],
  limits: ['--limits', 'on', '--metrics', 'off'],
  metrics: ['--limits', 'off', '--metrics', 'prom'],
  both: ['--limits', 'on', '--metrics', 'prom']
};

/** Runs one bench script; retries twice (another process can grab the port between probe and bind). */
function run(script, args, attempt = 1) {
  const r = spawnSync(
    process.execPath,
    [path.join(BENCH_DIR, script), '--root', root, ...args],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] }
  );
  if (r.status !== 0) {
    if (attempt < 3) return run(script, args, attempt + 1);
    throw new Error(`${script} ${args.join(' ')} failed (exit ${r.status})`);
  }
  return JSON.parse(r.stdout);
}

const median = xs => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const samples = Object.fromEntries(
  Object.keys(CONFIGS).map(k => [k, { p50: [], p99: [], evs: [], tp99: [], cpu: [] }])
);
for (let r = 1; r <= ROUNDS; r++) {
  for (const [name, flags] of Object.entries(CONFIGS)) {
    const rt = run('roundtrip.mjs', [...flags, '--n', N, '--warmup', '500']);
    const tp = run('throughput.mjs', [
      ...flags,
      '--clients',
      CLIENTS,
      '--duration',
      DURATION,
      '--warmup',
      '1'
    ]);
    const level = tp.levels[0];
    const s = samples[name];
    s.p50.push(rt.latencyMs.p50);
    s.p99.push(rt.latencyMs.p99);
    s.evs.push(level.eventsPerSec);
    s.tp99.push(level.latencyMs.p99);
    s.cpu.push(level.serverCpuPct);
    console.error(
      `[overhead round ${r}/${ROUNDS}] ${name.padEnd(7)} rt p50 ${rt.latencyMs.p50} ms, ` +
        `${level.eventsPerSec} ev/s @ C=${CLIENTS}`
    );
  }
}

const results = {};
for (const [name, s] of Object.entries(samples)) {
  results[name] = {
    roundtripP50Ms: round(median(s.p50), 3),
    roundtripP99Ms: round(median(s.p99), 3),
    eventsPerSec: round(median(s.evs), 0),
    throughputP99Ms: round(median(s.tp99), 3),
    serverCpuPct: round(median(s.cpu), 0)
  };
}
const base = results.base;
const pct = (v, b) => `${v >= b ? '+' : ''}${round(((v - b) / b) * 100, 1)}%`;
const lines = [
  `| config | round trip p50 | round trip p99 | events/s (C=${CLIENTS}) | vs base |`,
  '| --- | --- | --- | --- | --- |'
];
for (const [name, r] of Object.entries(results)) {
  lines.push(
    `| ${name} | ${r.roundtripP50Ms} ms | ${r.roundtripP99Ms} ms | ${r.eventsPerSec} | ` +
      `${name === 'base' ? '–' : pct(r.eventsPerSec, base.eventsPerSec)} |`
  );
}
console.error('\n' + lines.join('\n'));
emit({
  bench: 'overhead',
  root: path.basename(root),
  rev: gitRev(root),
  rounds: ROUNDS,
  clients: Number(CLIENTS),
  durationS: Number(DURATION),
  n: Number(N),
  results,
  markdown: lines.join('\n')
});
