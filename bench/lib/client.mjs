// Load-generator side: starts the server child process and speaks both wire protocols.

import { fork } from 'node:child_process';
import path from 'node:path';
import http from 'node:http';
import { BENCH_DIR, findPortPair, serverFeatures } from './common.mjs';

/** Forks bench/lib/server-proc.mjs. Resolves once it is listening. */
// `devtools`: LiveTSServer's devtools option (default false, so the numbers
// stay comparable with runs from before dev tools existed). `nodeEnv` sets
// NODE_ENV for the server process (e.g. 'production'); `env` adds variables.
export async function startServer(
  root,
  {
    joinTimeoutMs,
    renderBatchMs,
    asyncDiffThreshold,
    exposeGc = true,
    devtools = false,
    nodeEnv,
    env: extraEnv = {},
    features = serverFeatures()
  } = {}
) {
  const port = await findPortPair();
  const cfg = {
    root,
    port,
    joinTimeoutMs,
    renderBatchMs,
    asyncDiffThreshold,
    devtools,
    ...features
  };
  const env = { ...process.env, ...extraEnv, BENCH_SERVER: JSON.stringify(cfg) };
  if (nodeEnv !== undefined) env.NODE_ENV = nodeEnv;
  const child = fork(path.join(BENCH_DIR, 'lib/server-proc.mjs'), [], {
    env,
    // BENCH_SERVER_NODE_ARGS: extra Node flags for the server, e.g. "--cpu-prof --cpu-prof-dir=/tmp/prof"
    execArgv: [
      ...(exposeGc ? ['--expose-gc'] : []),
      ...(process.env.BENCH_SERVER_NODE_ARGS
        ? process.env.BENCH_SERVER_NODE_ARGS.split(' ').filter(Boolean)
        : [])
    ],
    stdio: ['ignore', 'ignore', 'pipe', 'ipc']
  });
  let stderr = '';
  child.stderr.on('data', d => {
    stderr += d;
    if (stderr.length > 20000) stderr = stderr.slice(-10000);
  });
  const waiters = new Map();
  child.on('message', msg => {
    const w = waiters.get(msg.type);
    if (w) {
      waiters.delete(msg.type);
      w(msg);
    }
  });
  const once = type => new Promise(resolve => waiters.set(type, resolve));
  const ready = await Promise.race([
    once('ready'),
    new Promise((_, rej) =>
      child.once('exit', c => rej(new Error(`server exited ${c}: ${stderr}`)))
    )
  ]);
  return {
    port,
    wsPort: port + 1,
    version: ready.version,
    pid: ready.pid,
    child,
    stderr: () => stderr,
    request(cmd, args = {}) {
      const p = once(cmd === 'stats' ? 'stats' : cmd);
      child.send({ ...args, cmd });
      return p;
    },
    async stop() {
      const exited = new Promise(r => child.once('exit', r));
      child.send({ cmd: 'stop' });
      await Promise.race([exited, new Promise(r => setTimeout(r, 3000))]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  };
}

const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });

/** GET a path; resolves {status, body, ms}. */
export function httpGet(port, p = '/') {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const req = http.get({ host: 'localhost', port, path: p, agent }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () =>
        resolve({
          status: res.statusCode,
          body: Buffer.concat(chunks).toString(),
          ms: performance.now() - t0
        })
      );
    });
    req.on('error', reject);
  });
}

export function extractIds(body) {
  const id = body.match(/data-livets-id="([^"]+)"/)?.[1];
  const token = body.match(/data-livets-token="([^"]+)"/)?.[1];
  if (!id) throw new Error('no data-livets-id in page');
  return { id, token };
}

/**
 * One browser-equivalent session: GET page, open WS, join (v2).
 * `client.send(eventName)` resolves with {ms, outBytes, inBytes, frame} once
 * the patch frame for that event arrives (one outstanding event at a time).
 */
// `options`: a page path (string), or `{ page, refs }`.
export async function openClient(L, server, options = {}) {
  const { page = '/', refs = false } = typeof options === 'string' ? { page: options } : options;
  const { status, body } = await httpGet(server.port, page);
  if (status !== 200) throw new Error(`GET ${page} → ${status}`);
  const { id, token } = extractIds(body);
  const v2 = server.version === 'v2';
  // v2 broker only accepts /livets-ws; the original broker accepts any path.
  const url = `ws://localhost:${server.wsPort}/livets-ws`;
  const ws = new L.WebSocket(url, {
    headers: { Origin: `http://localhost:${server.port}` },
    perMessageDeflate: false
  });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  ws.on('error', () => {});

  let pending = null;
  let unexpected = 0;
  ws.on('message', data => {
    const text = data.toString();
    // With `refs` (v2), an ack frame (no patch: nothing changed) also completes the event
    const isPatch = v2
      ? text.startsWith('["p"') || (refs && text.startsWith('["a"'))
      : text.startsWith('{"t":"p"');
    if (pending && isPatch) {
      const p = pending;
      pending = null;
      p.resolve({
        ms: performance.now() - p.t0,
        inBytes: Buffer.byteLength(text),
        outBytes: p.outBytes,
        frame: text
      });
    } else {
      unexpected++;
    }
  });

  if (v2) ws.send(JSON.stringify(['j', id, token]));

  let ref = 0;
  const frameFor = eventName =>
    v2
      ? JSON.stringify(
          refs
            ? ['e', id, eventName, '', false, 'BUTTON', ++ref]
            : ['e', id, eventName, '', false, 'BUTTON']
        )
      : `"e|${id.slice(0, 8)}|${eventName}||0|button"`;

  return {
    id,
    ws,
    get unexpected() {
      return unexpected;
    },
    send(eventName = 'increment', timeoutMs = 10000) {
      if (pending) throw new Error('event already outstanding');
      const frame = frameFor(eventName);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending = null;
          reject(new Error(`timeout waiting for patch (${eventName})`));
        }, timeoutMs);
        pending = {
          t0: performance.now(),
          outBytes: Buffer.byteLength(frame),
          resolve: r => {
            clearTimeout(timer);
            resolve(r);
          }
        };
        ws.send(frame);
      });
    },
    close() {
      ws.close();
    }
  };
}
