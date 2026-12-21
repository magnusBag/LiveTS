// End-to-end check of `npm create livets`, as a user would run it but against
// this checkout instead of the registry:
//
//   1. `npm pack` core, client, rust-core and create-livets (build first:
//      `npm run build` at the repo root);
//   2. run the packed create-livets bin to scaffold each template;
//   3. point the @magnusbag/livets-* dependencies at the tarballs and
//      `npm install` (the rest, e.g. hono and tsx, comes from the registry);
//   4. `npm run typecheck`, `npm run check` (livets check) and `npm run build`;
//      `npx livets agents-md --check` (the installed core's bin agrees with the
//      scaffolded AGENTS.md, and every doc it links to is installed);
//   5. start the built server (`npm start`) and the dev entry (tsx), fetch
//      each page, the connector script and a live-navigation payload.
//
// Usage: node scripts/e2e.mjs [--keep]   (--keep leaves the temp dir)

import { spawn, execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..', '..');
const keep = process.argv.includes('--keep');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const CHECKS = {
  counter: [{ path: '/', expect: ['id="count"', 'ts-on:click="increment"'] }],
  app: [
    { path: '/', expect: ['id="server-time"', 'ts-nav'] },
    { path: '/counter', expect: ['Shared counter', 'id="count"'] },
    { path: '/chat', expect: ['id="messages"', 'ts-on:submit="send"'] }
  ]
};

// Over the WebSocket: join the component on this page, send this event and
// expect a patch back. Catches markup the differ cannot patch (e.g. more than
// one root element), which a plain GET does not.
const LIVE_CHECKS = {
  counter: { path: '/', event: 'increment' },
  app: { path: '/counter', event: 'increment' }
};

function log(message) {
  console.log(`[create-livets e2e] ${message}`);
}

function run(cmd, args, cwd) {
  log(`${path.relative(root, cwd) || '.'}$ ${cmd} ${args.join(' ')}`);
  execFileSync(cmd, args, { cwd, stdio: 'inherit', env: { ...process.env, CI: '1' } });
}

function pack(workspace, dest) {
  const out = execFileSync(
    npm,
    ['pack', '--workspace', workspace, '--pack-destination', dest, '--json', '--ignore-scripts'],
    { cwd: root, encoding: 'utf8' }
  );
  // npm <= 11 prints an array, npm 12 an object keyed by package name
  const parsed = JSON.parse(out);
  const info = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
  const files = info.files.map(f => f.path);
  log(`packed ${info.name}@${info.version} (${files.length} files)`);
  return { file: path.join(dest, info.filename), files };
}

async function waitForServer(url, child, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited with code ${child.exitCode}`);
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // not listening yet
    }
    await new Promise(r => setTimeout(r, 250));
  }
  throw new Error(`server did not answer ${url} within ${timeoutMs} ms`);
}

async function expectPage(base, check) {
  const res = await fetch(base + check.path);
  const body = await res.text();
  if (res.status !== 200) throw new Error(`GET ${check.path}: status ${res.status}`);
  for (const needle of ['data-livets-root', 'data-livets-token', ...check.expect]) {
    if (!body.includes(needle)) throw new Error(`GET ${check.path}: missing ${needle}`);
  }
}

async function expectLivePatch(template, cwd, port) {
  const { path: pagePath, event } = LIVE_CHECKS[template];
  const base = `http://localhost:${port}`;
  const page = await (await fetch(base + pagePath)).text();
  const match = page.match(/data-livets-id="([^"]+)" data-livets-token="([^"]+)"/);
  if (!match) throw new Error(`GET ${pagePath}: no component id and token`);
  const [, id, token] = match;

  // `ws` comes with @magnusbag/livets-core, so the scaffolded app has it
  const WebSocket = createRequire(path.join(cwd, 'package.json'))('ws');
  const socket = new WebSocket(`ws://localhost:${port + 1}/livets-ws`, { origin: base });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no patch for ${event}`)), 10_000);
      socket.on('error', reject);
      socket.on('open', () => {
        socket.send(JSON.stringify(['j', id, token]));
        socket.send(JSON.stringify(['e', id, event, '', false, 'button', 1]));
      });
      socket.on('message', data => {
        const frame = JSON.parse(String(data));
        if (frame[0] === 'p' && frame[1] === id && frame[2].length > 0 && frame[3] === 1) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
  } finally {
    socket.close();
  }
}

async function smoke(template, cwd, command, args, port) {
  const child = spawn(command, args, {
    cwd,
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32'
  });
  let output = '';
  child.stdout.on('data', d => (output += d));
  child.stderr.on('data', d => (output += d));
  const base = `http://localhost:${port}`;
  try {
    await waitForServer(base + '/', child);
    for (const check of CHECKS[template]) await expectPage(base, check);

    const connector = await fetch(`${base}/livets/connector.js`);
    if (connector.status !== 200) throw new Error(`connector.js: status ${connector.status}`);

    // A ts-nav request answers with the JSON payload instead of a full page
    const last = CHECKS[template].at(-1);
    const nav = await fetch(base + last.path, { headers: { 'X-LiveTS-Nav': '1' } });
    const payload = await nav.json();
    if (payload.livets !== 1 || !payload.html.includes('data-livets-token')) {
      throw new Error(`nav payload for ${last.path} is not a LiveTS page`);
    }

    await expectLivePatch(template, cwd, port);
    log(
      `${template}: ${command} ${args.join(' ')} serves ${CHECKS[template].length} page(s) and live patches`
    );
  } catch (err) {
    console.error(output);
    throw err;
  } finally {
    const exited =
      child.exitCode !== null || child.signalCode !== null
        ? Promise.resolve()
        : new Promise(resolve => child.once('exit', resolve));
    try {
      if (child.exitCode === null) {
        if (process.platform === 'win32') child.kill();
        else process.kill(-child.pid, 'SIGTERM');
      }
    } catch {
      // already gone
    }
    // Wait for the server to finish shutting down (it drains and flushes its
    // session traces) before the next step or the cleanup touches its files
    await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 15_000))]);
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'create-livets-e2e-'));
log(`working in ${tmp}`);
try {
  const tarballs = path.join(tmp, 'tarballs');
  fs.mkdirSync(tarballs);
  const core = pack('packages/core', tarballs);
  const client = pack('packages/client', tarballs);
  const rustCore = pack('packages/rust-core', tarballs);
  if (!rustCore.files.some(f => f.endsWith('.node'))) {
    throw new Error('rust-core tarball has no .node binary: run `npm run build` first');
  }
  const create = pack('packages/create-livets', tarballs);
  for (const required of [
    'dist/index.js',
    'versions.json',
    'agents-block.md',
    'templates/app/_gitignore',
    'templates/app/AGENTS.md'
  ]) {
    if (!create.files.includes(required))
      throw new Error(`create-livets tarball lacks ${required}`);
  }

  let port = 4300 + Math.floor(Math.random() * 500) * 2;
  for (const template of Object.keys(CHECKS)) {
    const dir = path.join(tmp, `my-${template}`);
    // The bin from the tarball, exactly as `npm create livets` would run it
    run(
      npm,
      [
        'exec',
        '--yes',
        `--package=${create.file}`,
        '--',
        'create-livets',
        dir,
        '--template',
        template
      ],
      tmp
    );

    const pkgFile = path.join(dir, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
    pkg.dependencies['@magnusbag/livets-core'] = `file:${core.file}`;
    pkg.dependencies['@magnusbag/livets-client'] = `file:${client.file}`;
    pkg.dependencies['@magnusbag/livets-rust-core'] = `file:${rustCore.file}`;
    // core depends on the client too: make sure it is the local one
    pkg.overrides = { '@magnusbag/livets-client': `file:${client.file}` };
    fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2));

    run(npm, ['install', '--no-audit', '--no-fund'], dir);
    run(npm, ['run', 'typecheck'], dir);
    run(npm, ['run', 'check'], dir);
    run(npm, ['run', 'build'], dir);
    run(npm, ['exec', '--no', '--', 'livets', 'agents-md', '--check'], dir);
    const docs = path.join(dir, 'node_modules', '@magnusbag', 'livets-core', 'docs');
    const agents = fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8');
    for (const [, doc] of agents.matchAll(/`([a-z0-9-]+\.md)`/g)) {
      if (doc === 'AGENTS.md' || doc === 'CLAUDE.md') continue;
      if (!fs.existsSync(path.join(docs, doc))) throw new Error(`AGENTS.md links missing ${doc}`);
    }

    await smoke(template, dir, npm, ['start'], port);
    port += 2; // the broker takes port + 1
    await smoke(
      template,
      dir,
      path.join(dir, 'node_modules', '.bin', 'tsx'),
      ['src/server.ts'],
      port
    );
    port += 2;
  }
  log('all checks passed');
} finally {
  if (keep) log(`kept ${tmp}`);
  // maxRetries: a just-stopped server may still be writing .livets/traces
  else fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
