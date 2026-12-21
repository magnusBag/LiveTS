#!/usr/bin/env node
/**
 * The `livets` command. A minimal dispatcher: each subcommand lives in its own
 * file in this directory and exports `command: CliCommand`; add it to
 * COMMANDS below. Commands are loaded lazily so `livets --help` stays fast.
 */

export interface CliCommand {
  /** One line for `livets --help`. */
  summary: string;
  /** Runs the command with the arguments after its name; resolves to the exit code. */
  run(args: string[]): Promise<number>;
}

const COMMANDS: Record<string, () => Promise<CliCommand>> = {
  check: async () => (await import('./check')).command
};

async function usage(): Promise<string> {
  const lines = ['Usage: livets <command> [options]', '', 'Commands:'];
  for (const [name, load] of Object.entries(COMMANDS)) {
    lines.push(`  ${name.padEnd(12)} ${(await load()).summary}`);
  }
  lines.push('', 'Run `livets <command> --help` for its options.');
  return lines.join('\n');
}

export async function main(argv: string[]): Promise<number> {
  const [name, ...args] = argv;
  if (name === undefined || name === '-h' || name === '--help' || name === 'help') {
    console.log(await usage());
    return name === undefined ? 2 : 0;
  }
  const load = COMMANDS[name];
  if (!load) {
    console.error(`Unknown command: ${name}\n\n${await usage()}`);
    return 2;
  }
  return (await load()).run(args);
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    code => {
      process.exitCode = code;
    },
    error => {
      console.error(error instanceof Error ? (error.stack ?? error.message) : error);
      process.exitCode = 1;
    }
  );
}
