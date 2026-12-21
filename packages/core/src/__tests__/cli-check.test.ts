import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runCheck, parseCheckArgs, formatHuman } from '../cli/check';
import { closest } from '../cli/livets-rules';

// `livets check` on the `npm create livets` templates. Each project is copied
// to a temp dir whose node_modules links to the workspace's, so
// @magnusbag/livets-core resolves to this checkout (build it first).

const REPO = path.resolve(__dirname, '..', '..', '..', '..');
const TEMPLATES = path.join(REPO, 'packages', 'create-livets', 'templates');
const CLI = path.resolve(__dirname, '..', 'cli', 'index.ts');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'livets-check-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function scaffold(template: string, name: string, scripts: Record<string, string> = {}): string {
  const dir = path.join(tmp, name);
  fs.cpSync(path.join(TEMPLATES, template), dir, { recursive: true });
  for (const file of listFiles(dir)) {
    if (file.endsWith('.ts')) {
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll('{{name}}', name));
    }
  }
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, scripts }));
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  return dir;
}

function listFiles(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap(e => (e.isDirectory() ? listFiles(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

function edit(file: string, from: string, to: string): void {
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(text.includes(from), `${file} contains ${from}`);
  fs.writeFileSync(file, text.replace(from, to));
}

function runCli(args: string[]): Promise<{ code: number; stdout: string }> {
  return new Promise(resolve => {
    execFile(
      process.execPath,
      ['--import', 'tsx', CLI, ...args],
      { cwd: path.join(REPO, 'packages', 'core') },
      (error, stdout) => {
        resolve({ code: error ? ((error.code as number) ?? 1) : 0, stdout });
      }
    );
  });
}

test('check passes on the scaffolded counter and app templates', async () => {
  for (const template of ['counter', 'app']) {
    const dir = scaffold(template, `ok-${template}`);
    const result = await runCheck({ cwd: dir });
    assert.equal(result.ok, true, formatHuman(result));
    assert.deepEqual(
      result.steps.map(s => [s.name, s.ok]),
      [
        ['typecheck', true],
        ['tests', true],
        ['livets', true]
      ]
    );
    assert.equal(result.steps[1]?.skipped, 'no test script in package.json');
    assert.deepEqual(result.steps[2]?.warnings, []);
  }
});

test('check reports a type error, a misspelled and a non-allowlisted handler as JSON', async () => {
  const dir = scaffold('counter', 'broken');
  const counter = path.join(dir, 'src', 'counter.ts');
  edit(counter, 'ts-on:click="increment"', 'ts-on:click="incremnt"');
  edit(counter, '  @Event()\n  reset()', '  reset()');
  edit(counter, 'const step = parseInt(', 'const step: string = parseInt(');

  const { code, stdout } = await runCli(['check', dir, '--json']);
  assert.equal(code, 1);
  const result = JSON.parse(stdout);
  assert.equal(result.ok, false);
  assert.deepEqual(
    result.steps.map((s: { name: string; ok: boolean }) => [s.name, s.ok]),
    [
      ['typecheck', false],
      ['tests', true],
      ['livets', false]
    ]
  );
  for (const step of result.steps) {
    assert.equal(typeof step.durationMs, 'number');
    assert.ok(Array.isArray(step.errors));
  }

  const [typeError] = result.steps[0].errors;
  assert.equal(typeError.file, path.join('src', 'counter.ts'));
  assert.equal(typeError.code, 'TS2322');
  assert.equal(typeof typeError.line, 'number');

  const [misspelled, notAllowed] = result.steps[2].errors;
  assert.deepEqual(
    { ...misspelled, message: undefined },
    {
      file: path.join('src', 'counter.ts'),
      line: 27,
      code: 'LIVETS001',
      message: undefined,
      fix: 'Did you mean "increment"? Rename the attribute to ts-on:click="increment"'
    }
  );
  assert.match(misspelled.message, /Counter has no event handler named incremnt/);
  assert.equal(notAllowed.code, 'LIVETS002');
  assert.equal(notAllowed.line, 33);
  assert.match(notAllowed.fix, /@Event\(\)/);
});

test('fail-fast stops after the first failing step; a failing test script fails the check', async () => {
  const dir = scaffold('counter', 'failing-tests', {
    test: 'node -e "console.log(\'1 failing\'); process.exit(3)"'
  });
  const all = await runCheck({ cwd: dir });
  assert.equal(all.ok, false);
  const tests = all.steps.find(s => s.name === 'tests');
  assert.equal(tests?.ok, false);
  assert.equal(tests?.errors[0]?.code, 'TESTS_FAILED');
  assert.match(tests?.errors[0]?.message ?? '', /exited with code 3[\s\S]*1 failing/);
  assert.equal(all.steps.length, 3);

  const bail = await runCheck({ cwd: dir, failFast: true });
  assert.deepEqual(
    bail.steps.map(s => s.name),
    ['typecheck', 'tests']
  );
});

test('static checks: events, modifiers, dynamic handlers, inheritance and routes', async () => {
  const dir = scaffold('counter', 'rules');
  fs.writeFileSync(
    path.join(dir, 'src', 'extra.ts'),
    `import { Hono } from 'hono';
import { LiveTSServer, LiveView, Event, html } from '@magnusbag/livets-core';

export class Base extends LiveView {
  static events = ['fromStatic'];
  render(): string { return html\`<div></div>\`; } mount(): void {}
  fromStatic(): void {}
  @Event('renamed') original(): void {}
}

export class Child extends Base {
  mount(): void { this.on('viaOn', () => {}); }
  render(): string {
    const name = 'fromStatic';
    return html\`<div>
      <button ts-on:click="fromStatic">a</button>
      <button ts-on:click="renamed">b</button>
      <button ts-on:click="viaOn">c</button>
      <button ts-on:click="\${name}">d</button>
      <input ts-on:keyup="viaOn" />
      <button ts-on:click.stop.later="viaOn">e</button>
      <button ts-on:click="_private">f</button>
    </div>\`;
  }
}

export function helper(): string {
  return html\`<button ts-on:click="anything">x</button>\`;
}

const server = new LiveTSServer({ app: new Hono(), devLock: false });
server.registerComponent('/a', Child);
server.registerComponent('/a', Base);
server.registerComponent('b', Base);
`
  );
  const result = await runCheck({ cwd: dir });
  const livets = result.steps.find(s => s.name === 'livets');
  assert.ok(livets);
  assert.equal(result.steps[0]?.ok, true, formatHuman(result));
  const codes = (list: { code: string; line: number | null }[]) =>
    list.map(i => `${i.code}@${i.line}`).sort();
  assert.deepEqual(codes(livets.errors), [
    'LIVETS004@22',
    'LIVETS005@20',
    'LIVETS010@33',
    'LIVETS011@34'
  ]);
  assert.deepEqual(codes(livets.warnings), ['LIVETS003@19', 'LIVETS006@28', 'LIVETS007@21']);
});

test('parseCheckArgs and closest', () => {
  assert.deepEqual(parseCheckArgs(['app', '--json', '--fail-fast', '-p', 'tsconfig.app.json']), {
    json: true,
    help: false,
    cwd: 'app',
    failFast: true,
    project: 'tsconfig.app.json'
  });
  assert.throws(() => parseCheckArgs(['--nope']), /Unknown option --nope/);
  assert.equal(closest('incremnt', ['increment', 'decrement']), 'increment');
  assert.equal(closest('Reset', ['reset']), 'reset');
  assert.equal(closest('somethingElse', ['reset']), undefined);
});
