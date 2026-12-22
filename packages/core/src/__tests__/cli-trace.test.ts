import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../cli/index';

function app(): string {
  return mkdtempSync(join(tmpdir(), 'livets-cli-trace-'));
}

test('livets trace runs the CLI of the livets-testing installed in the app', async () => {
  const cwd = app();
  try {
    const dist = join(cwd, 'node_modules/@magnusbag/livets-testing/dist');
    mkdirSync(dist, { recursive: true });
    writeFileSync(
      join(dist, 'cli.js'),
      "exports.main = async argv => (argv.join(' ') === 'trace show a.jsonl' ? 7 : 99);"
    );
    const io = { cwd, stdout: () => undefined, stderr: () => undefined };
    assert.equal(await main(['trace', 'show', 'a.jsonl'], io), 7);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('livets trace says what to install when livets-testing is missing', async () => {
  const cwd = app();
  let err = '';
  try {
    const io = { cwd, stdout: () => undefined, stderr: (t: string) => (err += t) };
    assert.equal(await main(['trace', 'show', 'a.jsonl'], io), 1);
    assert.match(err, /npm install --save-dev @magnusbag\/livets-testing/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
