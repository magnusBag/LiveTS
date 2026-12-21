import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  BEGIN_MARKER,
  BLOCK_BUDGET_BYTES,
  CLAUDE_MD,
  DOCS_DIR,
  END_MARKER,
  PACKAGE_ROOT,
  linkedDocs,
  packageVersion,
  renderBlock,
  syncAgentsMd,
  upsertBlock
} from '../cli/agents-md';
import { main, type CliIo } from '../cli/index';

let tmp: string;
before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'livets-agents-md-'));
});
after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function project(name: string, files: Record<string, string> = {}): string {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), text);
  return dir;
}

function capture(cwd: string): CliIo & { out: string; err: string } {
  const io = {
    cwd,
    out: '',
    err: '',
    stdout: (text: string) => {
      io.out += text;
    },
    stderr: (text: string) => {
      io.err += text;
    }
  };
  return io;
}

describe('the rules block', () => {
  const block = renderBlock();

  test(`stays under the ${BLOCK_BUDGET_BYTES}-byte budget`, () => {
    const bytes = Buffer.byteLength(block);
    assert.ok(bytes < BLOCK_BUDGET_BYTES, `block is ${bytes} bytes`);
  });

  test('names the installed version and has no unfilled placeholder', () => {
    assert.ok(block.includes(`LiveTS ${packageVersion()}`));
    assert.doesNotMatch(block, /\{\{\w+\}\}/);
    assert.ok(block.startsWith(BEGIN_MARKER) && block.endsWith(END_MARKER));
  });

  test('points to the docs in node_modules and calls out the wrong guesses', () => {
    assert.ok(block.includes('node_modules/@magnusbag/livets-core/docs/'));
    for (const wrong of ['phx-click', '@click', 'on:click', 'hx-post']) {
      assert.ok(block.includes(wrong), `mentions ${wrong}`);
    }
  });

  test('every linked doc exists in docs/', () => {
    const docs = linkedDocs(block);
    assert.ok(docs.length >= 11, `links ${docs.length} docs`);
    for (const doc of docs) {
      assert.ok(fs.existsSync(path.join(DOCS_DIR, doc)), `docs/${doc} exists`);
    }
  });

  test('every linked doc is in the packed package', () => {
    const out = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
      cwd: PACKAGE_ROOT,
      encoding: 'utf8'
    });
    // npm <= 11 prints an array, npm 12 an object keyed by package name
    const parsed = JSON.parse(out);
    const info = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
    const packed = new Set((info as { files: { path: string }[] }).files.map(f => f.path));
    assert.ok(packed.has('docs/agents-block.md'), 'block source is packed');
    for (const doc of linkedDocs(block)) {
      assert.ok(packed.has(`docs/${doc}`), `docs/${doc} is packed`);
    }
  });
});

describe('upsertBlock', () => {
  const block = `${BEGIN_MARKER}\nnew rules\n${END_MARKER}`;

  test('creates a file with the block when there is none', () => {
    const { text, action } = upsertBlock(undefined, block);
    assert.equal(action, 'created');
    assert.ok(text.startsWith(block));
  });

  test('replaces only the marked block and keeps user content', () => {
    const existing = `# My project\n\nOur rules.\n\n${BEGIN_MARKER}\nold rules\n${END_MARKER}\n\n## More notes\nkeep me\n`;
    const { text, action } = upsertBlock(existing, block);
    assert.equal(action, 'updated');
    assert.equal(text, `# My project\n\nOur rules.\n\n${block}\n\n## More notes\nkeep me\n`);
    assert.equal(upsertBlock(text, block).action, 'unchanged');
  });

  test('appends the block to a file without markers', () => {
    const { text, action } = upsertBlock('# Ours\nhand-written', block);
    assert.equal(action, 'appended');
    assert.equal(text, `# Ours\nhand-written\n\n${block}\n`);
  });

  test('refuses malformed markers instead of guessing', () => {
    assert.throws(() => upsertBlock(`${BEGIN_MARKER}\nno end`, block), /Expected exactly one/);
    assert.throws(() => upsertBlock(`${END_MARKER}\n${BEGIN_MARKER}`, block), /BEGIN first/);
    assert.throws(
      () => upsertBlock(`${BEGIN_MARKER}${END_MARKER}${BEGIN_MARKER}${END_MARKER}`, block),
      /Expected exactly one/
    );
  });
});

describe('syncAgentsMd', () => {
  test('writes AGENTS.md and CLAUDE.md in an empty project, then is idempotent', () => {
    const dir = project('empty');
    const first = syncAgentsMd({ cwd: dir });
    assert.equal(first.agentsMd.action, 'created');
    assert.equal(first.claudeMd.action, 'created');
    assert.equal(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), CLAUDE_MD);
    assert.ok(fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8').includes(renderBlock()));

    const second = syncAgentsMd({ cwd: dir });
    assert.equal(second.agentsMd.action, 'unchanged');
    assert.equal(second.claudeMd.action, 'kept');
  });

  test('refreshes an outdated block for a new version and keeps user content', () => {
    const user = '# Team notes\n\nUse pnpm.\n';
    const dir = project('upgrade', {
      'AGENTS.md': `${user}\n${renderBlock('0.0.1')}\n\nTrailing note\n`,
      'CLAUDE.md': '@AGENTS.md\n\nMore Claude notes\n'
    });
    const result = syncAgentsMd({ cwd: dir });
    assert.equal(result.agentsMd.action, 'updated');
    assert.equal(result.claudeMd.action, 'kept');
    const text = fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8');
    assert.ok(text.startsWith(user));
    assert.ok(text.endsWith('\n\nTrailing note\n'));
    assert.ok(text.includes(`LiveTS ${packageVersion()}`));
    assert.ok(!text.includes('LiveTS 0.0.1'));
    assert.equal(
      fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'),
      '@AGENTS.md\n\nMore Claude notes\n'
    );
  });

  test('warns when an existing CLAUDE.md does not import AGENTS.md', () => {
    const dir = project('claude', { 'CLAUDE.md': '# Mine\n' });
    const result = syncAgentsMd({ cwd: dir });
    assert.equal(result.warnings.length, 1);
    assert.equal(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), '# Mine\n');
  });

  test('--check writes nothing and reports what is out of date', () => {
    const dir = project('check');
    const result = syncAgentsMd({ cwd: dir, check: true });
    assert.equal(result.ok, false);
    assert.equal(result.agentsMd.action, 'outdated');
    assert.equal(result.claudeMd.action, 'missing');
    assert.deepEqual(fs.readdirSync(dir), []);
  });
});

describe('livets CLI', () => {
  test('agents-md --json prints the result', async () => {
    const dir = project('cli-json');
    const io = capture(dir);
    assert.equal(await main(['agents-md', '--json'], io), 0);
    const result = JSON.parse(io.out);
    assert.equal(result.ok, true);
    assert.equal(result.version, packageVersion());
    assert.equal(result.agentsMd.action, 'created');
    assert.ok(result.agentsMd.blockBytes < BLOCK_BUDGET_BYTES);
  });

  test('agents-md --check exits 1 until the files are written, then 0', async () => {
    const dir = project('cli-check');
    assert.equal(await main(['agents-md', '--check'], capture(dir)), 1);
    assert.equal(await main(['agents-md', '--cwd', dir], capture(tmp)), 0);
    assert.equal(await main(['agents-md', '--check'], capture(dir)), 0);
  });

  test('malformed markers fail with a JSON error', async () => {
    const dir = project('cli-bad', { 'AGENTS.md': `${BEGIN_MARKER}\n` });
    const io = capture(dir);
    assert.equal(await main(['agents-md', '--json'], io), 1);
    assert.equal(JSON.parse(io.out).ok, false);
    assert.equal(fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8'), `${BEGIN_MARKER}\n`);
  });

  test('unknown commands and options are rejected', async () => {
    const io = capture(tmp);
    assert.equal(await main(['nope'], io), 1);
    assert.match(io.err, /Unknown command "nope"/);
    assert.match(io.err, /agents-md/);
    assert.equal(await main(['agents-md', '--bogus'], capture(tmp)), 1);
    assert.equal(await main(['--help'], capture(tmp)), 0);
  });
});
