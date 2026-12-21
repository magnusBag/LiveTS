import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable, Writable } from 'node:stream';
import {
  PACKAGE_ROOT,
  parseArgs,
  readVersions,
  scaffold,
  toPackageName,
  type TemplateName
} from '../create';
import { main } from '../index';
// The renderer behind `livets agents-md`, so the scaffold and the command agree
import { renderBlock, upsertBlock } from '../../../core/src/cli/agents-md';

const WORKSPACE_ROOT = path.resolve(PACKAGE_ROOT, '..', '..');

const EXPECTED_FILES: Record<TemplateName, string[]> = {
  counter: [
    '.gitignore',
    'AGENTS.md',
    'CLAUDE.md',
    'README.md',
    'package.json',
    'public/styles.css',
    'src/counter.ts',
    'src/server.ts',
    'tsconfig.json'
  ],
  app: [
    '.gitignore',
    'AGENTS.md',
    'CLAUDE.md',
    'README.md',
    'package.json',
    'public/styles.css',
    'src/layout.ts',
    'src/pages/chat.ts',
    'src/pages/home.ts',
    'src/pages/shared-counter.ts',
    'src/server.ts',
    'tsconfig.json'
  ]
};

function listFiles(dir: string, prefix = ''): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap(entry =>
      entry.isDirectory()
        ? listFiles(path.join(dir, entry.name), `${prefix}${entry.name}/`)
        : [`${prefix}${entry.name}`]
    )
    .sort();
}

function workspaceVersion(pkg: string): string {
  const file = path.join(WORKSPACE_ROOT, 'packages', pkg, 'package.json');
  return JSON.parse(fs.readFileSync(file, 'utf8')).version;
}

class Sink extends Writable {
  text = '';
  _write(chunk: Buffer, _enc: BufferEncoding, done: () => void): void {
    this.text += chunk.toString();
    done();
  }
}

function io(lines: string[] = []) {
  const output = new Sink();
  const error = new Sink();
  return { input: Readable.from(lines.map(l => `${l}\n`)), output, error };
}

let tmp: string;
before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'create-livets-'));
});
after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('parseArgs', () => {
  test('directory and template in any order, both spellings', () => {
    assert.deepEqual(parseArgs(['my-app', '--template', 'app']), {
      dir: 'my-app',
      template: 'app',
      help: false
    });
    assert.deepEqual(parseArgs(['--template=counter', 'x']), {
      dir: 'x',
      template: 'counter',
      help: false
    });
    assert.deepEqual(parseArgs(['-t', 'app']), { template: 'app', help: false });
    assert.equal(parseArgs(['--help']).help, true);
  });

  test('rejects unknown options, extra arguments and a missing template value', () => {
    assert.throws(() => parseArgs(['--force']), /Unknown option/);
    assert.throws(() => parseArgs(['a', 'b']), /Unexpected argument/);
    assert.throws(() => parseArgs(['--template']), /needs a value/);
  });
});

test('toPackageName makes a valid npm name from the directory', () => {
  assert.equal(toPackageName('My Cool App'), 'my-cool-app');
  assert.equal(toPackageName('/some/where/_Weird@Name!'), 'weird-name-');
  assert.equal(toPackageName('apps/chat'), 'chat');
});

test('versions.json matches the workspace packages', () => {
  const versions = readVersions();
  assert.equal(versions.livetsCore, workspaceVersion('core'));
  assert.equal(versions.livetsClient, workspaceVersion('client'));
  assert.equal(versions.livetsRustCore, workspaceVersion('rust-core'));
});

for (const template of ['counter', 'app'] as const) {
  describe(`template: ${template}`, () => {
    let dir: string;
    before(() => {
      dir = path.join(tmp, `${template}-project`);
      scaffold({ dir, template });
    });

    test('writes exactly the expected files', () => {
      assert.deepEqual(listFiles(dir), EXPECTED_FILES[template]);
    });

    test('fills in the name and the LiveTS versions', () => {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      assert.equal(pkg.name, `${template}-project`);
      assert.equal(pkg.dependencies['@magnusbag/livets-core'], `^${workspaceVersion('core')}`);
      assert.equal(pkg.dependencies['@magnusbag/livets-client'], `^${workspaceVersion('client')}`);
      assert.equal(
        pkg.dependencies['@magnusbag/livets-rust-core'],
        `^${workspaceVersion('rust-core')}`
      );
      assert.ok(pkg.scripts.dev, 'has a dev script');
      assert.equal(pkg.scripts.check, 'livets check');
      for (const file of listFiles(dir)) {
        const text = fs.readFileSync(path.join(dir, file), 'utf8');
        assert.doesNotMatch(text, /\{\{\w+\}\}/, `${file} has no unfilled placeholder`);
      }
    });

    test('writes AGENTS.md with the rules block `livets agents-md` would write', () => {
      const agents = fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8');
      const block = renderBlock(workspaceVersion('core'));
      assert.ok(agents.startsWith(block), 'AGENTS.md starts with the current rules block');
      assert.equal(upsertBlock(agents, block).action, 'unchanged');
      assert.match(agents, /## This project/);
      assert.equal(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), '@AGENTS.md\n');
    });
  });

  // Scaffolded inside the workspace so imports resolve to the workspace
  // packages (symlinked in the root node_modules), then type-checked.
  test(`template: ${template} type-checks against the workspace packages`, () => {
    const scratch = path.join(PACKAGE_ROOT, '.test-output');
    fs.mkdirSync(scratch, { recursive: true });
    const dir = fs.mkdtempSync(path.join(scratch, `${template}-`));
    try {
      scaffold({ dir, template });
      const tsc = require.resolve('typescript/bin/tsc', { paths: [WORKSPACE_ROOT] });
      execFileSync(process.execPath, [tsc, '-p', dir, '--noEmit'], { stdio: 'pipe' });
    } catch (err) {
      const e = err as { stdout?: Buffer; message: string };
      assert.fail(`tsc failed for ${template}:\n${e.stdout?.toString() ?? e.message}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

describe('main', () => {
  test('scaffolds from arguments and prints the next steps', async () => {
    const dir = path.join(tmp, 'from-args');
    const streams = io();
    assert.equal(await main([dir, '--template', 'counter'], streams), 0);
    assert.ok(fs.existsSync(path.join(dir, 'src', 'counter.ts')));
    assert.match(streams.output.text, /npm install/);
    assert.match(streams.output.text, /npm run dev/);
  });

  test('asks for the directory and template when they are not given', async () => {
    const dir = path.join(tmp, 'prompted');
    const streams = io([dir, '2']);
    assert.equal(await main([], streams), 0);
    assert.match(streams.output.text, /Project directory/);
    assert.match(streams.output.text, /Template\?/);
    assert.ok(fs.existsSync(path.join(dir, 'src', 'pages', 'chat.ts')));
  });

  test('asks only for the template when the directory is given', async () => {
    const dir = path.join(tmp, 'prompted-template');
    const streams = io(['']); // Enter picks the default
    assert.equal(await main([dir], streams), 0);
    assert.doesNotMatch(streams.output.text, /Project directory/);
    assert.ok(fs.existsSync(path.join(dir, 'src', 'counter.ts')));
  });

  test('refuses a non-empty directory and leaves it alone', async () => {
    const dir = path.join(tmp, 'non-empty');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'keep.txt'), 'mine');
    const streams = io();
    assert.equal(await main([dir, '--template', 'app'], streams), 1);
    assert.match(streams.error.text, /not empty/);
    assert.deepEqual(fs.readdirSync(dir), ['keep.txt']);
  });

  test('rejects an unknown template', async () => {
    const dir = path.join(tmp, 'bad-template');
    const streams = io();
    assert.equal(await main([dir, '--template', 'nope'], streams), 1);
    assert.match(streams.error.text, /Unknown template "nope"/);
    assert.equal(fs.existsSync(dir), false);
  });
});
