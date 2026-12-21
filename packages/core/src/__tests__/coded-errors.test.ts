import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Hono } from 'hono';
import { LiveTSServer } from '../server';
import { LiveView } from '../live-view';
import { Event } from '../decorators';
import {
  ERROR_CODES,
  LiveTSError,
  createErrorReporter,
  didYouMean,
  editDistance,
  errorDocsUrl,
  formatErrorRecord,
  toErrorRecord,
  userFileFromStack,
  type ErrorCode,
  type ErrorRecord
} from '../errors';
import { checkTemplate } from '../template-check';

const CODES = Object.keys(ERROR_CODES) as ErrorCode[];
const ROOT = join(__dirname, '..', '..', '..', '..');
const tmp = () => mkdtempSync(join(tmpdir(), 'livets-coded-'));

/** Captures console.error/warn (silencing them) while `fn` runs. */
async function captureConsole<T>(
  fn: () => T | Promise<T>
): Promise<{ logged: string[]; result: T }> {
  const logged: string[] = [];
  const orig = { error: console.error, warn: console.warn };
  console.error = (...args: unknown[]) => logged.push(args.map(String).join(' '));
  console.warn = (...args: unknown[]) => logged.push(args.map(String).join(' '));
  try {
    return { logged, result: await fn() };
  } finally {
    Object.assign(console, orig);
  }
}

const readJsonl = (path: string): ErrorRecord[] =>
  readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line));

// ===== Registry =====

test('registry: every code is LTSdddd with a title, a level and a fix', () => {
  assert.ok(CODES.length >= 40);
  for (const code of CODES) {
    const info = ERROR_CODES[code];
    assert.match(code, /^LTS\d{4}$/);
    assert.ok(info.title.length > 0 && info.title.length < 60, code);
    assert.ok(info.level === 'error' || info.level === 'warn', code);
    assert.ok(info.fix.length > 20, `${code} has a real fix`);
  }
});

test('registry: every code has a section in docs/errors.md and a row in the README', () => {
  const docs = readFileSync(join(ROOT, 'packages/core/docs/errors.md'), 'utf8');
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  for (const code of CODES) {
    assert.match(docs, new RegExp(`^## ${code}$`, 'm'), `${code} heading in errors.md`);
    assert.ok(docs.includes(`**${ERROR_CODES[code].title}**`), `${code} title in errors.md`);
    assert.ok(readme.includes(`[${code}]`), `${code} in README`);
  }
  // No stale codes in the docs
  for (const [, code] of docs.matchAll(/^## (LTS\d{4})$/gm)) {
    assert.ok(code! in ERROR_CODES, `${code} in errors.md is not in the registry`);
  }
});

test('records carry title, level, fix, docs anchor, cause, stack and the user file', () => {
  const error = new Error('boom');
  const record = toErrorRecord({
    code: 'LTS0002',
    message: "Error in Counter handler for event 'inc': boom",
    component: 'Counter',
    event: 'inc',
    error
  });
  assert.equal(record.title, 'Error in event handler');
  assert.equal(record.level, 'error');
  assert.equal(record.fix, ERROR_CODES.LTS0002.fix);
  assert.equal(record.docs, errorDocsUrl('LTS0002'));
  assert.match(record.docs, /packages\/core\/docs\/errors\.md#lts0002$/);
  assert.equal(record.cause, 'boom');
  assert.equal(record.stack, error.stack);
  assert.match(String(record.file), /coded-errors\.test\.ts:\d+:\d+$/);
  assert.ok(!Number.isNaN(Date.parse(record.time)));

  const text = formatErrorRecord(
    toErrorRecord({
      code: 'LTS0001',
      message: "Counter has no event handler 'incremnt'; the event was ignored.",
      options: ['increment', 'decrement'],
      optionsLabel: 'Valid handlers on Counter',
      didYouMean: 'increment'
    })
  );
  assert.equal(
    text,
    [
      "[LTS0001] Counter has no event handler 'incremnt'; the event was ignored.",
      `  Fix: ${ERROR_CODES.LTS0001.fix}`,
      "  Valid handlers on Counter: increment, decrement. Did you mean 'increment'?",
      `  Docs: ${errorDocsUrl('LTS0001')}`
    ].join('\n')
  );
});

test('userFileFromStack skips node internals, node_modules and LiveTS itself', () => {
  const stack = [
    'Error: x',
    `    at LiveView._render (${join(__dirname, '..', 'live-view.ts')}:10:5)`,
    '    at foo (/app/node_modules/hono/dist/index.js:1:1)',
    '    at node:internal/process/task_queues:95:5',
    '    at Counter.render (/app/src/counter.ts:12:11)'
  ].join('\n');
  assert.equal(userFileFromStack(stack), '/app/src/counter.ts:12:11');
  assert.equal(userFileFromStack('Error: x\n    at node:internal/x:1:1'), undefined);
});

test('LiveTSError has the code and the whole record in its message', () => {
  const err = new LiveTSError({
    code: 'LTS0016',
    message: 'Counter.navigate() got an invalid target "x".'
  });
  assert.equal(err.code, 'LTS0016');
  assert.equal(err.name, 'LiveTSError');
  assert.match(err.message, /^\[LTS0016\] Counter\.navigate\(\)/);
  assert.match(err.message, /Fix: navigate\(\) takes a same-origin path/);
  assert.match(err.message, /Docs: \S+#lts0016/);
});

test('thrown errors are coded: @Event misuse, allowUpload, navigate, pushEvent, subscribe', async () => {
  assert.throws(
    () => {
      class Bad extends LiveView {
        mount() {}
        render() {
          return '<div></div>';
        }
        @Event('_secret') hidden() {}
      }
      return Bad;
    },
    (e: unknown) => e instanceof LiveTSError && e.code === 'LTS0018'
  );

  class Nav extends LiveView {
    mount() {}
    render() {
      return '<div></div>';
    }
    go(to: string) {
      this.navigate(to);
    }
    upload() {
      this.allowUpload('bad name', { accept: ['.png'] });
    }
    listen() {
      this.subscribe('t', () => {});
    }
  }
  const nav = new Nav();
  const coded = (code: ErrorCode) => (e: unknown) => e instanceof LiveTSError && e.code === code;
  assert.throws(() => nav.go('//evil.example'), coded('LTS0016'));
  assert.throws(() => nav.upload(), coded('LTS0019'));
  assert.throws(() => nav.listen(), coded('LTS0015'));
  assert.throws(() => nav._render(), coded('LTS0020'));
});

// ===== Did you mean =====

test('editDistance', () => {
  assert.equal(editDistance('', ''), 0);
  assert.equal(editDistance('abc', ''), 3);
  assert.equal(editDistance('kitten', 'sitting'), 3);
  assert.equal(editDistance('incremnet', 'increment'), 2);
  assert.equal(editDistance('same', 'same'), 0);
});

test('didYouMean picks the closest likely typo, or nothing', () => {
  const handlers = ['increment', 'decrement', 'setStep', 'reset'];
  assert.equal(didYouMean('incremnet', handlers), 'increment');
  assert.equal(didYouMean('increm', handlers), 'increment');
  assert.equal(didYouMean('setstep', handlers), 'setStep'); // case only
  assert.equal(didYouMean('rest', handlers), 'reset');
  assert.equal(didYouMean('save', handlers), undefined); // too far from all
  assert.equal(didYouMean('x', []), undefined);
  assert.equal(didYouMean('clik', ['click', 'input', 'change', 'submit']), 'click');
  // An exact match is not a suggestion
  assert.equal(didYouMean('reset', ['reset']), undefined);
});

// ===== JSONL output =====

test('reporter: appends one JSON record per line, creating the directory', async () => {
  const path = join(tmp(), 'nested', 'dir', 'errors.jsonl');
  const reporter = createErrorReporter({ jsonlPath: path });
  const { logged } = await captureConsole(() => {
    reporter.report({ code: 'LTS0305', message: 'short secret' });
    reporter.report({ code: 'LTS0002', message: 'handler threw', error: new Error('bad') });
  });
  const lines = readJsonl(path);
  assert.equal(lines.length, 2);
  assert.equal(lines[0]!.code, 'LTS0305');
  assert.equal(lines[0]!.level, 'warn');
  assert.equal(lines[1]!.cause, 'bad');
  assert.match(String(lines[1]!.stack), /Error: bad/);
  assert.equal(logged.length, 2);
  assert.match(logged[0]!, /^\[LTS0305\] short secret/);
});

class Counter extends LiveView {
  mount() {
    this.setState({ count: 0 });
  }
  render() {
    return `<div><button ts-on:click="increment">+</button><span>${this.state.count}</span></div>`;
  }
  @Event() increment() {
    this.setState({ count: this.state.count + 1 });
  }
  @Event() decrement() {
    this.setState({ count: this.state.count - 1 });
  }
}

class LookAlikes extends LiveView {
  mount() {
    this.setState({ n: 0 });
  }
  render() {
    return `<div>
      <button phx-click="increment">phx</button>
      <button @click="increment">vue</button>
      <button on:click="increment">svelte</button>
      <button v-on:click="increment">vue2</button>
      <button hx-post="/x">htmx</button>
      <button wire:click="increment">livewire</button>
      <button onclick="increment">inline</button>
      <button onclick="doSomething(1)">real js</button>
      <button ts-on:dblclick="increment">type</button>
      <button ts-on:click.prevnt="increment">modifier</button>
      <button ts-on:click="incremnet">typo</button>
      <button ts-on:click="increment">fine</button>
      <script>const s = '<a phx-click="x">';</script>
      <span>${this.state.n}</span>
    </div>`;
  }
  @Event() increment() {
    this.setState({ n: this.state.n + 1 });
  }
}

const servers: LiveTSServer[] = [];
let nextPort = 49000 + Math.floor(Math.random() * 1000) * 2;
after(async () => {
  for (const s of servers) await s.close();
});

async function serve(dev: boolean, errorLog?: string | false) {
  const app = new Hono();
  const server = new LiveTSServer({ app, port: nextPort, dev, errorLog });
  nextPort += 2;
  servers.push(server);
  server.registerComponent('/', Counter);
  server.registerComponent('/look', LookAlikes);
  (server as any).send = () => {};
  return { app, server };
}

async function joinPage(app: Hono, server: LiveTSServer, path = '/') {
  const html = await (await app.request(path)).text();
  const id = /data-livets-id="([^"]+)"/.exec(html)![1]!;
  const token = /data-livets-token="([^"]+)"/.exec(html)![1]!;
  await server.handleJoin('c1', id, token);
  return id;
}

test('dev server writes coded errors to the JSONL log for agents', async () => {
  const path = join(tmp(), 'errors.jsonl');
  const { app, server } = await serve(true, path);
  await captureConsole(async () => {
    const id = await joinPage(app, server);
    await server.handleClientEvent('c1', id, 'incremnet', {}, 1);
  });
  const records = readJsonl(path);
  const unknown = records.find(r => r.code === 'LTS0001')!;
  assert.ok(unknown, 'LTS0001 logged');
  assert.equal(unknown.component, 'Counter');
  assert.equal(unknown.event, 'incremnet');
  assert.deepEqual(unknown.options, ['increment', 'decrement']);
  assert.equal(unknown.didYouMean, 'increment');
  assert.match(unknown.docs, /#lts0001$/);
});

test('production server writes no JSONL log', async () => {
  const dir = tmp();
  const path = join(dir, 'errors.jsonl');
  const { app, server } = await serve(false, path);
  const { logged } = await captureConsole(async () => {
    const id = await joinPage(app, server);
    await server.handleClientEvent('c1', id, 'incremnet', {}, 1);
  });
  assert.equal(existsSync(path), false);
  // The coded line still goes to the server log
  assert.ok(logged.some(l => l.startsWith('[LTS0001]')));
});

test('errorLog: false turns the JSONL log off in dev', async () => {
  const cwd = process.cwd();
  const dir = tmp();
  process.chdir(dir);
  try {
    const { app, server } = await serve(true, false);
    await captureConsole(async () => {
      const id = await joinPage(app, server);
      await server.handleClientEvent('c1', id, 'nope', {}, 1);
    });
    assert.equal(existsSync(join(dir, '.livets')), false);
  } finally {
    process.chdir(cwd);
  }
});

test('dev defaults the JSONL log to .livets/errors.jsonl in the working directory', async () => {
  const cwd = process.cwd();
  const dir = tmp();
  process.chdir(dir);
  try {
    const { app, server } = await serve(true);
    await captureConsole(async () => {
      const id = await joinPage(app, server);
      await server.handleClientEvent('c1', id, 'nope', {}, 1);
    });
  } finally {
    process.chdir(cwd);
  }
  const records = readJsonl(join(dir, '.livets', 'errors.jsonl'));
  assert.ok(records.some(r => r.code === 'LTS0001' && r.event === 'nope'));
});

// ===== Look-alike attribute warnings =====

test('checkTemplate finds look-alikes and bad ts-on: bindings', () => {
  const findings = checkTemplate(new LookAlikes().render.call({ state: { n: 0 } } as any), {
    component: 'LookAlikes',
    handlers: ['increment']
  });
  const byAttr = new Map(findings.map(f => [f.report.attribute, f.report]));
  assert.equal(byAttr.get('phx-click')!.code, 'LTS0102');
  assert.match(
    byAttr.get('phx-click')!.message,
    /Phoenix LiveView attribute that LiveTS ignores\. Use ts-on:click/
  );
  assert.match(byAttr.get('@click')!.message, /Use ts-on:click="increment"/);
  assert.match(byAttr.get('on:click')!.message, /Svelte/);
  assert.match(byAttr.get('v-on:click')!.message, /Vue/);
  assert.match(byAttr.get('hx-post')!.message, /htmx/);
  assert.match(byAttr.get('wire:click')!.message, /Livewire/);
  assert.equal(byAttr.get('onclick')!.code, 'LTS0106');
  assert.match(byAttr.get('onclick')!.message, /onclick="increment"[\s\S]*ts-on:click="increment"/);
  assert.equal(byAttr.get('ts-on:dblclick')!.code, 'LTS0103');
  assert.deepEqual(byAttr.get('ts-on:dblclick')!.options, ['click', 'input', 'change', 'submit']);
  assert.equal(byAttr.get('ts-on:click.prevnt')!.code, 'LTS0104');
  assert.equal(byAttr.get('ts-on:click.prevnt')!.didYouMean, '.prevent');
  const typo = findings.find(f => f.report.code === 'LTS0105')!;
  assert.equal(typo.report.event, 'incremnet');
  assert.equal(typo.report.didYouMean, 'increment');
  // Real inline JS, valid ts-on:, and <script> contents are left alone
  assert.equal(findings.filter(f => f.report.code === 'LTS0106').length, 1);
  assert.equal(findings.length, 10);
});

test('checkTemplate: clean templates and overridden handleEvent give no findings', () => {
  const clean =
    '<form ts-on:submit="save"><input ts-on:input="draft" value="a@b" onfocus="this.select()">' +
    '<a href="mailto:x@y.z" ts-nav>@home</a><p>on:click and phx-click in text</p></form>';
  assert.deepEqual(checkTemplate(clean, { component: 'C', handlers: ['save', 'draft'] }), []);
  assert.deepEqual(
    checkTemplate('<button ts-on:click="anything">x</button>', { component: 'C' }),
    []
  );
});

test('dev: look-alike warnings are logged once per component class and attribute', async () => {
  const path = join(tmp(), 'errors.jsonl');
  const { app, server } = await serve(true, path);
  const { logged } = await captureConsole(async () => {
    const id = await joinPage(app, server, '/look');
    await server.handleClientEvent('c1', id, 'increment', {}, 1); // re-render
    await joinPage(app, server, '/look'); // a second instance of the class
  });
  const records = readJsonl(path).filter(r => r.code.startsWith('LTS01'));
  assert.equal(records.length, 10, 'each finding once');
  const phx = records.find(r => r.attribute === 'phx-click')!;
  assert.equal(phx.component, 'LookAlikes');
  assert.equal(phx.level, 'warn');
  assert.ok(logged.some(l => l.startsWith('[LTS0102] LookAlikes renders phx-click')));
  assert.equal(logged.filter(l => l.includes('renders phx-click')).length, 1);
});

test('production: no template scan and no look-alike warnings', async () => {
  const { app, server } = await serve(false, false);
  const { logged } = await captureConsole(async () => {
    const id = await joinPage(app, server, '/look');
    await server.handleClientEvent('c1', id, 'increment', {}, 1);
  });
  assert.deepEqual(
    logged.filter(l => /^\[LTS01/.test(l)),
    []
  );
});
