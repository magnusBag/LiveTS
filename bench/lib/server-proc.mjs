#!/usr/bin/env node
// Benchmark server: a LiveTSServer + @hono/node-server in its own process.
// Started by the load generators with child_process.fork(); talks over IPC:
//   parent → {cmd:'stats'}  child → {type:'stats', rss, heapUsed, activeComponents, wsConnections, cpu}
//   parent → {cmd:'gc'}     child → {type:'gc'}            (needs --expose-gc)
//   parent → {cmd:'lagReset'} child → {type:'lagReset'}  (restart event-loop delay/ELU recording)
//   parent → {cmd:'lag'}    child → {type:'lag', p50Ms, p99Ms, maxMs, meanMs, elu}
//   parent → {cmd:'stop'}   child exits
// Config comes from env BENCH_SERVER = JSON {root, port, joinTimeoutMs?, asyncDiffThreshold?}
// (asyncDiffThreshold: a number or "Infinity").
// Routes: `/` BenchCounter, `/list?rows=N` BenchList, `/page` BenchPage.

import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { loadLiveTS } from './common.mjs';
import { makeComponents } from './components.mjs';

const cfg = JSON.parse(process.env.BENCH_SERVER || '{}');
const L = loadLiveTS(cfg.root);
const { BenchCounter, BenchList, BenchPage } = makeComponents(L.core);
const { Hono } = L.hono;
const { serve } = L.nodeServer;

// Keep framework debug logging out of the IPC channel but still pay its cost
// (stdout is 'ignore'd by the parent, i.e. /dev/null).
const app = new Hono();
const opts = { app, port: cfg.port, host: 'localhost' };
if (L.version === 'v2') {
  opts.wsPort = cfg.port + 1;
  if (cfg.joinTimeoutMs) opts.joinTimeoutMs = cfg.joinTimeoutMs;
  if (cfg.asyncDiffThreshold != null) opts.asyncDiffThreshold = Number(cfg.asyncDiffThreshold);
}
const server = new L.core.LiveTSServer(opts);
server.registerComponent('/', BenchCounter, { title: 'bench' });
server.registerComponent('/list', BenchList, { title: 'bench list' });
server.registerComponent('/page', BenchPage, { title: 'bench page' });

const lag = monitorEventLoopDelay({ resolution: 1 });
lag.enable();
let eluStart = performance.eventLoopUtilization();

const http = serve({ fetch: app.fetch, port: cfg.port, hostname: 'localhost' }, () => {
  process.send({ type: 'ready', version: L.version, pid: process.pid });
});

let cpuStart = process.cpuUsage();
process.on('message', async msg => {
  if (msg.cmd === 'stats') {
    const m = process.memoryUsage();
    const cpu = process.cpuUsage(cpuStart);
    process.send({
      type: 'stats',
      rss: m.rss,
      heapUsed: m.heapUsed,
      external: m.external,
      ...server.getStats(),
      cpuUserMs: cpu.user / 1000,
      cpuSystemMs: cpu.system / 1000
    });
  } else if (msg.cmd === 'lagReset') {
    lag.reset();
    eluStart = performance.eventLoopUtilization();
    process.send({ type: 'lagReset' });
  } else if (msg.cmd === 'lag') {
    const ms = ns => ns / 1e6;
    process.send({
      type: 'lag',
      p50Ms: ms(lag.percentile(50)),
      p99Ms: ms(lag.percentile(99)),
      maxMs: ms(lag.max),
      meanMs: ms(lag.mean),
      elu: performance.eventLoopUtilization(eluStart).utilization
    });
  } else if (msg.cmd === 'resetCpu') {
    cpuStart = process.cpuUsage();
    process.send({ type: 'resetCpu' });
  } else if (msg.cmd === 'gc') {
    if (global.gc) {
      global.gc();
      global.gc();
    }
    process.send({ type: 'gc' });
  } else if (msg.cmd === 'stop') {
    // The original server's close() does not await broker shutdown; just exit.
    http.close();
    setTimeout(() => process.exit(0), 50).unref();
    try {
      await Promise.race([server.close(), new Promise(r => setTimeout(r, 1000))]);
    } catch {}
    process.exit(0);
  }
});
