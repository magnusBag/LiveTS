import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';

const SCRIPT = `
const { Hono } = require(${JSON.stringify(require.resolve('hono'))});
const { LiveTSServer } = require(${JSON.stringify(path.resolve(__dirname, '..', 'server.ts'))});
new LiveTSServer({ app: new Hono(), port: 0, devLock: false, devtools: true });
process.exit(0);
`;

function startupOutput(testContext: string | undefined): string {
  const env = { ...process.env };
  delete env.NODE_ENV;
  delete env.NODE_TEST_CONTEXT;
  if (testContext) env.NODE_TEST_CONTEXT = testContext;
  return execFileSync(process.execPath, ['-r', require.resolve('tsx/cjs'), '-e', SCRIPT], {
    env,
    encoding: 'utf8'
  });
}

test('startup notices are printed normally, but not inside node --test', () => {
  assert.match(startupOutput(undefined), /LiveTS dev tools on/);
  assert.equal(startupOutput('child'), '');
});
