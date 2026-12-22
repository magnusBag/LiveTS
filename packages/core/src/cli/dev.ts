/**
 * `livets dev <entry>`: runs the app with dev reload (see dev-runner.ts and
 * docs/design/dev-reload.md).
 */

import { DevRunner, type DevRunnerOptions } from '../dev-runner';
import type { CliIo } from './index';

export const summary = 'run the app and apply each edit with component state kept';

export const HELP = `Usage: livets dev [options] <entry> [-- app args]

Runs <entry> (e.g. src/index.ts) with tsx, watches the project and reloads on
change, keeping component state. Prints one line per reload:
  [livets] reload ok <ms>ms <hot|css|restart> <files>
  [livets] reload failed <file>[:<line>] <message>

Options:
  --watch <dir>      directory to watch (repeatable; default: the current directory)
  --port <n>         app port, for the status endpoint while the app is down
                     (default: $PORT or 3000)
  --node-arg <arg>   extra argument for node (repeatable)
  -h, --help         show this help`;

/** Parses `livets dev` arguments. Returns null for --help. */
export function parseDevArgs(argv: string[]): DevRunnerOptions | null {
  const options: DevRunnerOptions = { entry: '', watch: [], nodeArgs: [], appArgs: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${arg} needs a value`);
      return v;
    };
    if (arg === '-h' || arg === '--help') return null;
    else if (arg === '--watch') options.watch!.push(value());
    else if (arg === '--port') {
      options.port = Number(value());
      if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
        throw new Error('--port needs a port number');
      }
    } else if (arg === '--node-arg') options.nodeArgs!.push(value());
    else if (arg === '--') {
      options.appArgs = argv.slice(i + 1);
      break;
    } else if (arg.startsWith('-')) throw new Error(`unknown option ${arg}`);
    else if (!options.entry) options.entry = arg;
    else throw new Error(`unexpected argument ${arg}`);
  }
  if (!options.entry) throw new Error('missing <entry>');
  return options;
}

/** Runs until SIGINT/SIGTERM, or until another dev server turns out to run here. */
export async function run(argv: string[], io: CliIo): Promise<number> {
  let options: DevRunnerOptions | null;
  try {
    options = parseDevArgs(argv);
  } catch (e) {
    io.stderr(`livets dev: ${(e as Error).message}\n\n${HELP}\n`);
    return 1;
  }
  if (!options) {
    io.stdout(`${HELP}\n`);
    return 0;
  }
  const runner = new DevRunner({
    ...options,
    cwd: io.cwd,
    log: line => io.stdout(`${line}\n`)
  });
  const stop = () => void runner.stop();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    await runner.start();
    return await runner.stopped;
  } catch (e) {
    await runner.stop();
    io.stderr(`${(e as Error).message}\n`);
    return 1;
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}
