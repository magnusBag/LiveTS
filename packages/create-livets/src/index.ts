#!/usr/bin/env node
/**
 * `npm create livets [dir] [-- --template counter|app]`
 *
 * Asks for whatever was not passed as an argument, refuses to write into a
 * non-empty directory, copies the template and prints the next steps. It does
 * not install dependencies.
 */

import * as readline from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import {
  HELP,
  detectPackageManager,
  nextSteps,
  parseArgs,
  scaffold,
  type ParsedArgs,
  type TemplateName
} from './create';

export interface Io {
  input: Readable & { isTTY?: boolean };
  output: Writable;
  error: Writable;
}

type Ask = (question: string) => Promise<string>;

/** Reads answers line by line, so piped input works as well as a terminal. */
function createAsk(io: Io): { ask: Ask; close: () => void } {
  const rl = readline.createInterface({
    input: io.input,
    output: io.output,
    terminal: Boolean(io.input.isTTY)
  });
  const lines = rl[Symbol.asyncIterator]();
  return {
    ask: async question => {
      io.output.write(question);
      const next = await lines.next();
      return next.done ? '' : String(next.value).trim();
    },
    close: () => rl.close()
  };
}

async function askTemplate(ask: Ask): Promise<string> {
  const answer = await ask(
    `Template?\n  1) counter  one live component\n  2) app      pages, live navigation, pub/sub\nChoose 1 or 2 (counter): `
  );
  if (answer === '' || answer === '1') return 'counter';
  if (answer === '2') return 'app';
  return answer;
}

/** Fills in the directory and template from prompts when they were not passed. */
async function resolveInputs(args: ParsedArgs, io: Io): Promise<{ dir: string; template: string }> {
  if (args.dir !== undefined && args.template !== undefined) {
    return { dir: args.dir, template: args.template };
  }
  const prompt = createAsk(io);
  try {
    const dir =
      args.dir ?? ((await prompt.ask('Project directory (my-livets-app): ')) || 'my-livets-app');
    const template = args.template ?? (await askTemplate(prompt.ask));
    return { dir, template };
  } finally {
    prompt.close();
  }
}

/** Runs the CLI. Returns the process exit code. */
export async function main(argv: string[], io: Io): Promise<number> {
  let args: ParsedArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    io.error.write(`${(err as Error).message}\n\n${HELP}\n`);
    return 1;
  }
  if (args.help) {
    io.output.write(`${HELP}\n`);
    return 0;
  }

  const { dir, template } = await resolveInputs(args, io);
  try {
    // Validates the template and refuses a non-empty directory
    scaffold({ dir, template: template as TemplateName });
  } catch (err) {
    io.error.write(`${(err as Error).message}\n`);
    return 1;
  }

  const steps = nextSteps(dir, detectPackageManager());
  io.output.write(`\nCreated ${dir} from the ${template} template. Next:\n\n${steps}\n\n`);
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2), {
    input: process.stdin,
    output: process.stdout,
    error: process.stderr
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
