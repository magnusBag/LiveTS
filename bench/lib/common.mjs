// Shared helpers for the LiveTS benchmark suite.
//
// Every script can run against any LiveTS checkout (built with `npm ci && npm run build`):
//   --root <path>   or   LIVETS_ROOT=<path>
// Default: the repository this bench/ directory lives in.
//
// The checkout's protocol is detected at runtime: if its native engine has
// `parseClientFrame`, it speaks wire protocol v2 (JSON array frames + join
// tokens); otherwise it is the original pipe-delimited protocol (ba12999).

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const BENCH_DIR = path.resolve(here, '..');
export const DEFAULT_ROOT = path.resolve(BENCH_DIR, '..');

export function argValue(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i !== -1 && i + 1 < process.argv.length) return process.argv[i + 1];
  const eq = process.argv.find(a => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  return fallback;
}

/**
 * Server features to switch on for a run (v2 only; older checkouts ignore them):
 *   --limits off|on    on = every rate limit enabled with limits high enough
 *                      never to trigger, so only the cost of checking is measured
 *   --metrics off|noop|prom   noop = an empty metrics hook; prom = the
 *                      built-in Prometheus collector
 */
export function serverFeatures() {
  return {
    limits: String(argValue('limits', 'off')),
    metrics: String(argValue('metrics', 'off'))
  };
}

export function resolveRoot() {
  return path.resolve(argValue('root', process.env.LIVETS_ROOT || DEFAULT_ROOT));
}

/** Loads the checkout's built packages (CommonJS) plus hono / @hono/node-server / ws. */
export function loadLiveTS(root = resolveRoot()) {
  const req = createRequire(path.join(root, 'package.json'));
  const benchReq = createRequire(path.join(DEFAULT_ROOT, 'package.json'));
  const tryReq = name => {
    try {
      return req(name);
    } catch {
      return benchReq(name);
    }
  };
  const core = req(path.join(root, 'packages/core/dist/index.js'));
  const rust = req(path.join(root, 'packages/rust-core/index.js'));
  const proto = rust.LiveTsEngine.prototype;
  const version = typeof proto.parseClientFrame === 'function' ? 'v2' : 'original';
  return {
    root,
    core,
    rust,
    version,
    hono: tryReq('hono'),
    nodeServer: tryReq('@hono/node-server'),
    WebSocket: tryReq('ws')
  };
}

export function gitRev(root) {
  try {
    return execSync('git rev-parse --short HEAD', { cwd: root }).toString().trim();
  } catch {
    return 'unknown';
  }
}

// ---------- statistics ----------

export function percentile(sorted, p) {
  if (sorted.length === 0) return NaN;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export function summarize(samples) {
  const s = Float64Array.from(samples).sort();
  let sum = 0;
  for (const v of s) sum += v;
  return {
    n: s.length,
    mean: sum / s.length,
    p50: percentile(s, 50),
    p95: percentile(s, 95),
    p99: percentile(s, 99),
    max: s[s.length - 1],
    min: s[0]
  };
}

export const round = (v, d = 2) => (Number.isFinite(v) ? Number(v.toFixed(d)) : v);
export const mb = bytes => round(bytes / 1024 / 1024, 1);

// ---------- machine info ----------

export function machineInfo() {
  const sh = cmd => {
    try {
      return execSync(cmd, { stdio: ['ignore', 'pipe', 'ignore'] })
        .toString()
        .trim();
    } catch {
      return 'unknown';
    }
  };
  const cpus = os.cpus();
  return {
    cpu: cpus[0]?.model ?? 'unknown',
    logicalCores: cpus.length,
    totalMemGB: round(os.totalmem() / 1024 ** 3, 1),
    os: `${os.type()} ${os.release()} ${os.arch()}`,
    node: process.version,
    rustc: sh(`${process.env.HOME}/.cargo/bin/rustc --version || rustc --version`),
    cpuGovernor: sh('cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_governor')
  };
}

// ---------- ports ----------

function portFree(port) {
  return new Promise(resolve => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen({ port, host: 'localhost', exclusive: true }, () => srv.close(() => resolve(true)));
  });
}

/** Finds P such that P and P+1 are free (HTTP + broker), starting at `start`. */
export async function findPortPair(start = Number(process.env.BENCH_PORT || 3500)) {
  for (let p = start; p < start + 400; p += 2) {
    if ((await portFree(p)) && (await portFree(p + 1))) return p;
  }
  throw new Error('no free port pair found');
}

// ---------- output ----------

/** Writes `result` as JSON to --out <file> (if given) and prints it. */
export function emit(result) {
  const out = argValue('out');
  const json = JSON.stringify(result, null, 2);
  if (out) {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, json + '\n');
  }
  console.log(json);
}
