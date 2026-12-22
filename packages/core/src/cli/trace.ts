/**
 * `livets trace` — show, replay and convert session traces. Implemented by
 * @magnusbag/livets-testing (a dev dependency of the app), loaded from there so
 * that only this package installs a `livets` command.
 */

import { createRequire } from 'module';
import { join } from 'path';
import type { CliIo } from './index';

export const summary = 'show or replay a session trace (needs @magnusbag/livets-testing)';

const TRACE_CLI = '@magnusbag/livets-testing/dist/cli.js';

const USAGE = `Usage: livets trace <show|replay|to-test> <trace.jsonl> [options]

  show <trace.jsonl>
  replay <trace.jsonl> --import <module>[#Export]
  to-test <trace.jsonl> --import <module>[#Export] [--out <file>] [--keep-checks]
`;

export async function run(argv: string[], io: CliIo): Promise<number> {
  if (argv.includes('-h') || argv.includes('--help')) {
    io.stdout(USAGE);
    return 0;
  }
  const appRequire = createRequire(join(io.cwd, 'package.json'));
  let path: string;
  try {
    path = appRequire.resolve(TRACE_CLI);
  } catch {
    io.stderr(
      '`livets trace` needs @magnusbag/livets-testing. Run: npm install --save-dev @magnusbag/livets-testing\n'
    );
    return 1;
  }
  const cli = appRequire(path) as { main(argv: string[]): Promise<number> };
  return cli.main(['trace', ...argv]);
}
