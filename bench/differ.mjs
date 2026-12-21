#!/usr/bin/env node
// 1. Differ / message-generation microbenchmark (in-process).
//
// Inputs are produced by each version's own render pipeline (LiveView._render),
// so the original version gets its injected data-ts-sel attributes exactly as in
// production. Only engine.renderComponentMessage(id, oldHtml, newHtml) is timed.
//
//   node bench/differ.mjs [--root <checkout>] [--out file.json] [--budget-ms 1500]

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
import { makeComponents } from './lib/components.mjs';

const root = resolveRoot();
const L = loadLiveTS(root);
const { BenchCounter, BenchList, BenchPage } = makeComponents(L.core);
const engine = new L.rust.LiveTsEngine();
const BUDGET_MS = Number(argValue('budget-ms', 1500));
const ID = '0123abcd-4567-89ef-0123-456789abcdef';

async function htmlPair(Cls, initialState, mutate) {
  const c = new Cls({ id: ID });
  await c._mount();
  Object.assign(c.state, initialState);
  const oldHtml = c._render();
  c.state = { ...c.state, ...mutate(c.state) };
  const newHtml = c._render();
  return { oldHtml, newHtml, id: c.getComponentId() };
}

const rows = n => Array.from({ length: n }, (_, i) => `Row ${i}`);

const cases = [['counter: count 0→1', BenchCounter, { count: 0 }, s => ({ count: s.count + 1 })]];
for (const n of [10, 100, 1000]) {
  const mid = Math.floor(n / 2);
  cases.push([
    `list ${n}: change 1 row text`,
    BenchList,
    { rows: rows(n) },
    s => ({ rows: s.rows.map((r, i) => (i === mid ? 'Row CHANGED' : r)) }),
    'Row CHANGED'
  ]);
  cases.push([
    `list ${n}: append 1 row`,
    BenchList,
    { rows: rows(n) },
    s => ({ rows: [...s.rows, 'Row APPENDED'] }),
    'Row APPENDED'
  ]);
  cases.push([
    `list ${n}: remove first row`,
    BenchList,
    { rows: rows(n) },
    s => ({ rows: s.rows.slice(1) })
  ]);
}
cases.push([
  'page ~50KB: change 1 cell',
  BenchPage,
  {},
  () => ({ marker: 'CHANGED-CELL' }),
  'CHANGED-CELL'
]);

/** Decodes a frame of either protocol into a list of op codes + payload text. */
function decode(frame) {
  if (frame == null) return { ops: [], text: '', validJson: true };
  let parsed;
  try {
    parsed = JSON.parse(frame);
  } catch {
    // The original engine interpolates HTML into JSON strings without escaping
    // quotes; its own client JSON.parse()s the frame and drops it. Recover the
    // op codes heuristically so we can still describe what it tried to send.
    const ops = [...frame.matchAll(/(?:\[|,)"([a-z])\|/g)].map(m => m[1]);
    return { ops, text: frame, validJson: false };
  }
  if (L.version === 'v2') {
    const ops = parsed[2] ?? [];
    return { ops: ops.map(o => o[0]), text: JSON.stringify(ops), validJson: true };
  }
  const d = parsed.d ?? [];
  return { ops: d.map(p => String(p).split('|')[0]), text: d.join('\n'), validJson: true };
}

function opCounts(ops) {
  const m = {};
  for (const o of ops) m[o] = (m[o] ?? 0) + 1;
  return m;
}

const results = [];
for (const [name, Cls, init, mutate, mustContain] of cases) {
  const { oldHtml, newHtml, id } = await htmlPair(Cls, init, mutate);
  const call = () => engine.renderComponentMessage(id, oldHtml, newHtml);

  let frame;
  let err = null;
  try {
    frame = call();
  } catch (e) {
    err = String(e?.message ?? e);
  }

  let stats = null;
  if (!err) {
    // warmup
    const warmEnd = performance.now() + Math.min(300, BUDGET_MS / 4);
    let w = 0;
    while (performance.now() < warmEnd || w < 20) {
      call();
      w++;
    }
    const samples = [];
    const end = performance.now() + BUDGET_MS;
    while ((performance.now() < end || samples.length < 50) && samples.length < 200000) {
      const t0 = process.hrtime.bigint();
      call();
      samples.push(Number(process.hrtime.bigint() - t0) / 1000);
    }
    const s = summarize(samples);
    stats = { iterations: s.n, meanUs: round(s.mean), p50Us: round(s.p50), p99Us: round(s.p99) };
  }

  const dec = err ? { ops: [], text: '', validJson: null } : decode(frame);
  results.push({
    case: name,
    inputBytes: { old: Buffer.byteLength(oldHtml), new: Buffer.byteLength(newHtml) },
    ...stats,
    frameBytes: frame == null ? 0 : Buffer.byteLength(frame),
    frameIsNull: frame == null,
    frameValidJson: dec.validJson,
    patchOps: opCounts(dec.ops),
    patchCount: dec.ops.length,
    containsNewContent: mustContain ? dec.text.includes(mustContain) : undefined,
    sampleFrame: frame == null ? null : frame.length > 600 ? frame.slice(0, 600) + '…' : frame,
    error: err
  });
}

emit({
  bench: 'differ',
  version: L.version,
  root: path.basename(root),
  rev: gitRev(root),
  results
});
