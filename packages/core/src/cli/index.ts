#!/usr/bin/env node
/**
 * The `livets` command. Each subcommand lives in its own file in this
 * directory and exports `summary` and `run(argv, io)` (or a `command` object
 * with both); add it to COMMANDS.
 */

import * as agentsMd from './agents-md';
import { command as check } from './check';
import * as dev from './dev';
import * as trace from './trace';

export interface CliIo {
  cwd: string;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export interface Command {
  summary: string;
  run(argv: string[], io: CliIo): Promise<number>;
}

/** Same as Command; `check` is written against this name. */
export type CliCommand = Command;

export const COMMANDS: Record<string, Command> = {
  'agents-md': agentsMd,
  check,
  dev,
  trace
};

export function usage(): string {
  const width = Math.max(...Object.keys(COMMANDS).map(name => name.length));
  const lines = Object.entries(COMMANDS).map(
    ([name, command]) => `  ${name.padEnd(width)}  ${command.summary}`
  );
  return `Usage: livets <command> [options]\n\nCommands:\n${lines.join('\n')}\n\nRun "livets <command> --help" for a command's options.`;
}

/** Runs the CLI. Returns the process exit code. */
export async function main(argv: string[], io: CliIo): Promise<number> {
  const [name, ...rest] = argv;
  if (name === undefined || name === '-h' || name === '--help' || name === 'help') {
    io.stdout(`${usage()}\n`);
    return name === undefined ? 1 : 0;
  }
  const command = Object.prototype.hasOwnProperty.call(COMMANDS, name) ? COMMANDS[name] : undefined;
  if (!command) {
    io.stderr(`Unknown command "${name}".\n\n${usage()}\n`);
    return 1;
  }
  return command.run(rest, io);
}

if (require.main === module) {
  main(process.argv.slice(2), {
    cwd: process.cwd(),
    stdout: text => process.stdout.write(text),
    stderr: text => process.stderr.write(text)
  }).then(
    code => {
      process.exitCode = code;
    },
    (err: unknown) => {
      process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
      process.exitCode = 1;
    }
  );
}
