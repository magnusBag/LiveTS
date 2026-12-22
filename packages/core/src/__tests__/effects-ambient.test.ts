/**
 * Declared effects, layer (b): ambient interception of global fetch,
 * http(s), net, fs, process.env and child_process inside a handler's scope,
 * and the documented bypasses (docs/design/effects.md, "What layer (b) does
 * not catch"). Each bypass test asserts that the bypass WORKS, so the README's
 * list of non-guarantees stays true.
 *
 * node --test runs each test file in its own process, so the references
 * captured below are taken before this process installs any patch.
 */
import fs = require('fs');
import http = require('http');
import net = require('net');
import childProcess = require('child_process');
import { AsyncResource } from 'async_hooks';
import { Worker } from 'worker_threads';
import * as os from 'os';
import * as path from 'path';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

// --- captured before interception is installed (bypass 1) ---
const capturedReadFileSync = fs.readFileSync;
const capturedFetch = globalThis.fetch;
// --- created outside any scope (bypass 2) ---
const outsideResource = new AsyncResource('outside-livets');

import { LiveView, type LiveViewHost } from '../live-view';
import { Event } from '../decorators';
import { InMemoryPubSub } from '../pubsub';
import {
  EffectRuntime,
  EffectViolationError,
  type EffectsOptions,
  type EffectUse
} from '../effects';
import { isAmbientInterceptionInstalled } from '../effects-ambient';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'livets-ambient-'));
const secretFile = path.join(dir, 'secret.txt');
fs.writeFileSync(secretFile, 'top secret');
process.env.LIVETS_AMBIENT_TEST = 'env-value';

let server: http.Server;
let port = 0;
let hits = 0;

before(async () => {
  server = http.createServer((_req, res) => {
    hits++;
    res.end('pong');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as net.AddressInfo).port;
});
after(() => {
  server.close();
});

function attach(component: LiveView<any, any>, options: EffectsOptions = {}) {
  const uses: EffectUse[] = [];
  const runtime = new EffectRuntime({ log: false, onEffect: u => uses.push(u), ...options });
  const host: LiveViewHost = { requestRender() {}, pubsub: new InMemoryPubSub(), effects: runtime };
  component._attachHost(host);
  return { uses };
}

function isViolation(code = 'LTS0601', pattern?: RegExp) {
  return (e: unknown) => {
    assert.ok(e instanceof EffectViolationError, `expected EffectViolationError, got ${String(e)}`);
    assert.equal(e.code, code);
    if (pattern) assert.match(e.message, pattern);
    return true;
  };
}

/** A component whose handlers run arbitrary test code in their scope. */
class Sandbox extends LiveView {
  static effects: string[] = [];
  mount() {}
  render() {
    return '<div></div>';
  }
  @Event() run(fn: () => unknown) {
    return fn();
  }
  @Event({ effects: ['net:127.0.0.1', 'env:LIVETS_AMBIENT_TEST'] }) runNet(fn: () => unknown) {
    return fn();
  }
  @Event({ effects: [`fs:${dir}/**.*`] }) runFs(fn: () => unknown) {
    return fn();
  }
  @Event({ effects: ['proc:node', 'proc:worker'] }) runProc(fn: () => unknown) {
    return fn();
  }
  @Event({ effects: ['env:*'] }) runEnvAll(fn: () => unknown) {
    return fn();
  }
}

async function sandbox(options: EffectsOptions = {}) {
  const c = new Sandbox();
  const rec = attach(c, options);
  await c._mount();
  return {
    c,
    uses: rec.uses,
    run: (handler: keyof Sandbox & string, fn: () => unknown) => c.handleEvent(handler, fn as never)
  };
}

test('nothing is patched until a checked component runs', async () => {
  assert.equal(isAmbientInterceptionInstalled(), false);
  assert.equal(globalThis.fetch, capturedFetch);
  await sandbox();
  assert.equal(isAmbientInterceptionInstalled(), true);
  assert.notEqual(globalThis.fetch, capturedFetch);
});

test('outside any scope the patched functions are pass-through', async () => {
  await sandbox();
  assert.equal(fs.readFileSync(secretFile, 'utf8'), 'top secret');
  assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), 'pong');
  assert.equal(process.env.LIVETS_AMBIENT_TEST, 'env-value');
});

test('global fetch: undeclared host rejects, declared host works', async () => {
  const { run, uses } = await sandbox();
  const before = hits;
  await assert.rejects(
    Promise.resolve(run('run', () => fetch(`http://127.0.0.1:${port}/`))),
    isViolation(
      'LTS0601',
      /Sandbox\.run used net:127\.0\.0\.1 \(via fetch\).*\n.*Prefer this\.fx\.fetch/
    )
  );
  assert.equal(hits, before, 'the request never left');
  const res = (await run('runNet', () => fetch(`http://127.0.0.1:${port}/`))) as Response;
  assert.equal(await res.text(), 'pong');
  assert.ok(uses.some(u => u.source === 'ambient' && u.effect === 'net:127.0.0.1' && u.allowed));
});

test('http.get / http.request: undeclared throws, declared works', async () => {
  const { run } = await sandbox();
  assert.throws(
    () => run('run', () => http.get(`http://127.0.0.1:${port}/`)),
    isViolation('LTS0601', /via http\.get/)
  );
  assert.throws(
    () => run('run', () => http.request({ host: '127.0.0.1', port, path: '/' })),
    isViolation('LTS0601', /via http\.request/)
  );
  const body = await run(
    'runNet',
    () =>
      new Promise<string>((resolve, reject) => {
        http
          .get(`http://127.0.0.1:${port}/`, res => {
            let data = '';
            res.on('data', d => (data += d));
            res.on('end', () => resolve(data));
          })
          .on('error', reject);
      })
  );
  assert.equal(body, 'pong');
});

test('net.connect and new net.Socket().connect are checked', async () => {
  const { run } = await sandbox();
  assert.throws(
    () => run('run', () => net.connect(port, '127.0.0.1')),
    isViolation('LTS0601', /via net\.connect/)
  );
  assert.throws(
    () => run('run', () => new net.Socket().connect(port, '127.0.0.1')),
    isViolation('LTS0601', /via net\.Socket#connect/)
  );
  await run(
    'runNet',
    () =>
      new Promise<void>((resolve, reject) => {
        const s = net.connect(port, '127.0.0.1', () => {
          s.destroy();
          resolve();
        });
        s.on('error', reject);
      })
  );
});

test('fs and fs.promises: reads and writes are checked by path and action', async () => {
  const { run } = await sandbox();
  assert.throws(
    () => run('run', () => fs.readFileSync(secretFile)),
    isViolation(
      'LTS0601',
      /fs:.*secret\.txt\.read \(via fs\.readFileSync\).*\n.*Prefer this\.fx\.fs/
    )
  );
  assert.throws(() => run('run', () => fs.existsSync(secretFile)), isViolation());
  assert.throws(
    () => run('run', () => fs.writeFileSync(path.join(dir, 'x'), '1')),
    isViolation('LTS0601', /\.write/)
  );
  assert.throws(() => run('run', () => fs.readFile(secretFile, () => {})), isViolation());
  await assert.rejects(
    Promise.resolve(run('run', () => fs.promises.readFile(secretFile))),
    isViolation('LTS0601', /via fs\.promises\.readFile/)
  );
  // copyFile: source is read, destination written
  assert.throws(
    () => run('runFs', () => fs.copyFileSync(secretFile, '/tmp/livets-should-not-exist')),
    isViolation('LTS0601', /livets-should-not-exist\.write/)
  );
  // open(): flags decide the action
  assert.throws(
    () => run('run', () => fs.openSync(secretFile, 'r')),
    isViolation('LTS0601', /\.read/)
  );
  assert.throws(
    () => run('run', () => fs.openSync(path.join(dir, 'y'), 'w')),
    isViolation('LTS0601', /\.write/)
  );
  // Declared paths work, sync and async
  assert.equal(
    run('runFs', () => fs.readFileSync(secretFile, 'utf8')),
    'top secret'
  );
  await run('runFs', () => fs.promises.writeFile(path.join(dir, 'ok.txt'), 'fine'));
  assert.equal(fs.readFileSync(path.join(dir, 'ok.txt'), 'utf8'), 'fine');
});

test('ESM named imports of node:fs see the patched functions', async () => {
  await sandbox();
  // An ESM namespace of a builtin is synced by module.syncBuiltinESMExports()
  const esm = await (new Function('s', 'return import(s)') as (s: string) => Promise<typeof fs>)(
    'node:fs'
  );
  assert.equal(esm.readFileSync, fs.readFileSync);
});

test('process.env: reads need env:NAME; enumeration needs env:*', async () => {
  const { run } = await sandbox();
  assert.throws(
    () => run('run', () => process.env.LIVETS_AMBIENT_TEST),
    isViolation('LTS0601', /env:LIVETS_AMBIENT_TEST \(via process\.env\).*\n.*Prefer this\.fx\.env/)
  );
  assert.throws(() => run('run', () => 'LIVETS_AMBIENT_TEST' in process.env), isViolation());
  assert.throws(
    () =>
      run('run', () => {
        process.env.NEW_VAR = '1';
      }),
    isViolation('LTS0601', /env:NEW_VAR/)
  );
  assert.equal(
    run('runNet', () => process.env.LIVETS_AMBIENT_TEST),
    'env-value'
  );
  assert.throws(
    () => run('runNet', () => Object.keys(process.env)),
    isViolation('LTS0601', /env:\*/)
  );
  assert.ok(
    (run('runEnvAll', () => Object.keys(process.env)) as string[]).includes('LIVETS_AMBIENT_TEST')
  );
});

test('process.env in production: a blocked read returns undefined', async () => {
  const { run } = await sandbox({ production: true });
  assert.equal(
    run('run', () => process.env.LIVETS_AMBIENT_TEST),
    undefined
  );
  assert.equal(
    run('run', () => 'LIVETS_AMBIENT_TEST' in process.env),
    false
  );
  assert.equal(process.env.LIVETS_AMBIENT_TEST, 'env-value');
});

test('report mode: ambient use is allowed and reported', async () => {
  const violations: string[] = [];
  const { run } = await sandbox({ mode: 'report', onViolation: v => violations.push(v.effect) });
  assert.equal(
    run('run', () => fs.readFileSync(secretFile, 'utf8')),
    'top secret'
  );
  assert.deepEqual(violations, [`fs:${secretFile}.read`]);
});

test('child_process: spawning needs proc:<command>', async () => {
  const { run } = await sandbox();
  assert.throws(
    () => run('run', () => childProcess.execFileSync('node', ['-e', '1'])),
    isViolation('LTS0601', /proc:node \(via child_process\.execFileSync\)/)
  );
  assert.throws(
    () => run('run', () => childProcess.execSync('ls /')),
    isViolation('LTS0601', /proc:ls/)
  );
  assert.equal(
    String(
      run('runProc', () => childProcess.execFileSync('node', ['-e', 'process.stdout.write("hi")']))
    ),
    'hi'
  );
});

test('async continuations stay in the scope: a global setTimeout from a handler is still checked', async () => {
  const { run } = await sandbox();
  const outcome = await new Promise<unknown>(resolve => {
    run('run', () => {
      setTimeout(() => {
        try {
          fs.readFileSync(secretFile);
          resolve('read it');
        } catch (e) {
          resolve(e);
        }
      }, 5);
    });
  });
  assert.ok(outcome instanceof EffectViolationError);
});

test('allowed ambient calls do not re-check their own internals (no false positives)', async () => {
  const { run } = await sandbox();
  // spawn reads process.env internally; that read is not the handler's
  assert.equal(
    String(
      run('runProc', () => childProcess.execFileSync('node', ['-e', 'process.stdout.write("ok")']))
    ),
    'ok'
  );
});

// ===== Documented bypasses: these show what layer (b) does NOT catch =====

test('bypass 1: references captured before the patch are not intercepted', async () => {
  const { run } = await sandbox();
  // Node 18's fs.readFileSync calls the exported fs.openSync, which is patched,
  // so there even a captured readFileSync is checked; from Node 20 it is not.
  if (Number(process.versions.node.split('.')[0]) >= 20) {
    assert.equal(
      run('run', () => capturedReadFileSync(secretFile, 'utf8')),
      'top secret'
    );
  }
  const res = (await run('run', () => capturedFetch(`http://127.0.0.1:${port}/`))) as Response;
  assert.equal(await res.text(), 'pong');
});

test('bypass 2: work handed to code that runs outside the scope is not checked', async () => {
  const { run } = await sandbox();
  // An AsyncResource (or AsyncLocalStorage.snapshot(), a module-level queue
  // drained by its own timer, ...) created outside any scope runs with no scope
  assert.equal(
    run('run', () => outsideResource.runInAsyncScope(() => fs.readFileSync(secretFile, 'utf8'))),
    'top secret'
  );
});

test('bypass 3a: a child process, once started, is not checked', async () => {
  const { run } = await sandbox();
  // proc:node is declared; reading the secret file is not, but the child does it anyway
  const out = run('runProc', () =>
    childProcess.execFileSync('node', [
      '-e',
      `process.stdout.write(require('fs').readFileSync(${JSON.stringify(secretFile)}, 'utf8'))`
    ])
  );
  assert.equal(String(out), 'top secret');
});

test('bypass 3b: starting a worker needs proc:worker; once started, it is not checked', async () => {
  const { run } = await sandbox();
  assert.throws(
    () => run('run', () => new Worker('1', { eval: true })),
    isViolation('LTS0601', /proc:worker \(via new Worker\)/)
  );
  const result = await run(
    'runProc',
    () =>
      new Promise<string>((resolve, reject) => {
        const w = new Worker(
          `const { parentPort, workerData } = require('worker_threads');
           parentPort.postMessage(require('fs').readFileSync(workerData, 'utf8'));`,
          { eval: true, workerData: secretFile }
        );
        w.once('message', resolve);
        w.once('error', reject);
      })
  );
  assert.equal(result, 'top secret');
});

test('bypass 4: functions not on the list (lstat, realpath, dns, ...) are not checked', async () => {
  const { run } = await sandbox();
  assert.equal((run('run', () => fs.lstatSync(secretFile)) as fs.Stats).isFile(), true);
  assert.equal(
    run('run', () => fs.realpathSync(secretFile)),
    fs.realpathSync(secretFile)
  );
});

test('bypass 5: an overridden handleEvent skips the scoped dispatch', async () => {
  class Override extends LiveView {
    static effects = [];
    mount() {}
    render() {
      return '<div></div>';
    }
    handleEvent(): string {
      return fs.readFileSync(secretFile, 'utf8');
    }
  }
  const c = new Override();
  attach(c);
  await c._mount();
  assert.equal(c.handleEvent(), 'top secret');
});

test('not a bypass: adapters are trusted, but callbacks they call are checked', async () => {
  const fileDb = {
    operations: { read: 'read', each: 'read' },
    open: () => ({
      // The adapter itself reads files: trusted infrastructure, not checked
      read: () => fs.readFileSync(secretFile, 'utf8'),
      each: (fn: () => unknown) => fn()
    })
  };
  class UsesAdapter extends LiveView {
    static effects = ['files:secrets.read'];
    mount() {}
    render() {
      return '<div></div>';
    }
    @Event() read() {
      return this.fx.resource<{ read(): string }>('files', 'secrets').read();
    }
    @Event() callback() {
      return this.fx
        .resource<{ each(fn: () => unknown): unknown }>('files', 'secrets')
        .each(() => fs.readFileSync(secretFile, 'utf8'));
    }
  }
  const c = new UsesAdapter();
  attach(c, { resources: { files: fileDb } });
  await c._mount();
  assert.equal(c.handleEvent('read', {}), 'top secret');
  assert.throws(
    () => c.handleEvent('callback', {}),
    isViolation('LTS0601', /UsesAdapter\.callback used fs:/)
  );
});
