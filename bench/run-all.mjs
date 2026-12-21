#!/usr/bin/env node
// Runs the whole suite against one checkout, each benchmark in its own Node
// process, and writes JSON results to a directory.
//
//   node bench/run-all.mjs [--root <checkout>] [--out-dir <dir>] [--quick] [--only differ,roundtrip,...]
//
// Default out-dir: bench/results/<version>-<git rev>/

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  BENCH_DIR,
  loadLiveTS,
  resolveRoot,
  gitRev,
  machineInfo,
  argValue
} from './lib/common.mjs';

const root = resolveRoot();
const L = loadLiveTS(root);
const rev = gitRev(root);
const outDir = path.resolve(
  argValue('out-dir', path.join(BENCH_DIR, 'results', `${L.version}-${rev}`))
);
const quick = process.argv.includes('--quick');
const only = argValue('only') ? new Set(argValue('only').split(',')) : null;
fs.mkdirSync(outDir, { recursive: true });

const benches = [
  ['differ', quick ? ['--budget-ms', '300'] : ['--budget-ms', '2000']],
  ['roundtrip', quick ? ['--n', '1000', '--warmup', '200'] : ['--n', '5000', '--warmup', '1000']],
  [
    'throughput',
    quick ? ['--duration', '3', '--warmup', '1'] : ['--duration', '10', '--warmup', '2']
  ],
  [
    'render',
    quick ? ['--requests', '300', '--gets', '2000'] : ['--requests', '1000', '--gets', '10000']
  ],
  ['push', ['--duration', quick ? '2' : '5', '--clients', '20', '--batch', '0,16']],
  ['effects', quick ? ['--rounds', '8'] : []],
  // Opt-in (~10 min): run with --only async-diff
  [
    'async-diff',
    quick
      ? [
          '--budget-ms',
          '300',
          '--duration',
          '2',
          '--warmup',
          '0.5',
          '--heavy',
          'list1000',
          '--clients',
          '4'
        ]
      : ['--crossover-clients', '1,4,16'],
    { optIn: true }
  ]
];

fs.writeFileSync(
  path.join(outDir, 'machine.json'),
  JSON.stringify(
    {
      ...machineInfo(),
      version: L.version,
      rev,
      root: path.basename(root),
      date: new Date().toISOString()
    },
    null,
    2
  ) + '\n'
);

let failed = 0;
for (const [name, args, { optIn = false } = {}] of benches) {
  if (only ? !only.has(name) : optIn) continue;
  if (name === 'push' && L.version !== 'v2') continue; // needs pub/sub
  const out = path.join(outDir, `${name}.json`);
  console.error(`▶ ${name} (${L.version} @ ${rev}) → ${path.relative(process.cwd(), out)}`);
  const t0 = Date.now();
  const r = spawnSync(
    process.execPath,
    [path.join(BENCH_DIR, `${name}.mjs`), '--root', root, '--out', out, ...args],
    { stdio: ['ignore', 'ignore', 'inherit'] }
  );
  if (r.status !== 0) {
    failed++;
    console.error(`✖ ${name} failed (exit ${r.status})`);
  } else {
    console.error(`✔ ${name} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  }
}
console.error(
  `\nResults in ${outDir}\nMarkdown: node bench/report.mjs ${path.relative(process.cwd(), outDir)} [<baseline dir>]`
);
process.exit(failed ? 1 : 0);
