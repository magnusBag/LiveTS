/**
 * `livets check`: one deterministic pass/fail for a LiveTS project.
 *
 * Steps, in order:
 *   1. typecheck  the project's tsconfig, like `tsc --noEmit`
 *   2. tests      `npm test`, if package.json has a test script
 *   3. livets     LiveTS static checks (see livets-rules.ts)
 *
 * Exit code 0 when every step passes, 1 otherwise. `--json` prints
 * `{ ok, steps: [{ name, ok, durationMs, errors, warnings }] }`.
 */

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import type * as TS from 'typescript';
import type { CliCommand } from './index';
import { checkLiveTS, type CheckIssue } from './livets-rules';

export type { CheckIssue } from './livets-rules';

export interface CheckStep {
  name: 'typecheck' | 'tests' | 'livets';
  ok: boolean;
  durationMs: number;
  errors: CheckIssue[];
  warnings: CheckIssue[];
  /** Why the step did not run, when it did not. */
  skipped?: string;
}

export interface CheckResult {
  ok: boolean;
  steps: CheckStep[];
}

export interface CheckOptions {
  /** Project directory (default: the working directory). */
  cwd?: string;
  /** tsconfig path, relative to cwd (default: tsconfig.json). */
  project?: string;
  /** Stop after the first failing step. */
  failFast?: boolean;
  /** Run the project's test script (default true). */
  tests?: boolean;
}

const USAGE = `Usage: livets check [dir] [options]

Runs, in order: typecheck (tsc --noEmit), the project's tests (npm test, if
there is a test script), and LiveTS static checks (ts-on handlers, routes).
Exits 0 when all pass, 1 otherwise.

Options:
  --json            print the result as JSON
  --fail-fast       stop after the first failing step
  --no-tests        skip the test script
  -p, --project     tsconfig to use (default: tsconfig.json)
  -h, --help        show this help`;

/** npm's placeholder from `npm init`. */
const NPM_INIT_TEST = /no test specified/;

export async function runCheck(options: CheckOptions = {}): Promise<CheckResult> {
  const root = path.resolve(options.cwd ?? process.cwd());
  const steps: CheckStep[] = [];
  const done = (step: CheckStep) => {
    steps.push(step);
    return !step.ok && options.failFast;
  };

  const typecheck = await timed('typecheck', () => typecheckStep(root, options.project));
  if (done(typecheck.step)) return finish(steps);

  const tests =
    options.tests === false
      ? skipped('tests', 'disabled with --no-tests')
      : (await timed('tests', () => testStep(root))).step;
  if (done(tests)) return finish(steps);

  const { ts, program } = typecheck;
  const livets =
    ts && program
      ? (await timed('livets', () => checkLiveTS(ts, program, root))).step
      : skipped('livets', 'needs a TypeScript program; see typecheck');
  done(livets);
  return finish(steps);
}

function finish(steps: CheckStep[]): CheckResult {
  return { ok: steps.every(s => s.ok), steps };
}

function skipped(name: CheckStep['name'], reason: string): CheckStep {
  return { name, ok: true, durationMs: 0, errors: [], warnings: [], skipped: reason };
}

async function timed<T extends { errors: CheckIssue[]; warnings?: CheckIssue[]; skipped?: string }>(
  name: CheckStep['name'],
  fn: () => Promise<T> | T
): Promise<T & { step: CheckStep }> {
  const start = performance.now();
  let value: T;
  try {
    value = await fn();
  } catch (e) {
    value = {
      errors: [{ file: null, line: null, code: 'CHECK_CRASHED', message: String(e), fix: null }]
    } as unknown as T;
  }
  const step: CheckStep = {
    name,
    ok: value.errors.length === 0,
    durationMs: Math.round(performance.now() - start),
    errors: value.errors,
    warnings: value.warnings ?? []
  };
  if (value.skipped) step.skipped = value.skipped;
  return { ...value, step };
}

// ----- typecheck -----

/** The project's own TypeScript, else the one next to this package. */
export function loadTypeScript(root: string): typeof TS {
  let resolved: string;
  try {
    resolved = require.resolve('typescript', { paths: [root] });
  } catch {
    resolved = require.resolve('typescript');
  }
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require(resolved) as typeof TS;
}

function typecheckStep(
  root: string,
  project = 'tsconfig.json'
): { errors: CheckIssue[]; ts?: typeof TS; program?: TS.Program } {
  let ts: typeof TS;
  try {
    ts = loadTypeScript(root);
  } catch {
    return {
      errors: [
        {
          file: null,
          line: null,
          code: 'NO_TYPESCRIPT',
          message: 'typescript is not installed',
          fix: 'npm install --save-dev typescript'
        }
      ]
    };
  }

  const configPath = path.resolve(root, project);
  if (!fs.existsSync(configPath)) {
    return {
      ts,
      errors: [
        {
          file: path.relative(root, configPath),
          line: null,
          code: 'NO_TSCONFIG',
          message: `${path.relative(root, configPath)} not found`,
          fix: 'Add a tsconfig.json, or pass --project <path>'
        }
      ]
    };
  }

  const configErrors: TS.Diagnostic[] = [];
  const parsed = ts.getParsedCommandLineOfConfigFile(
    configPath,
    { noEmit: true },
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: d => configErrors.push(d)
    }
  );
  if (!parsed) return { ts, errors: configErrors.map(d => toIssue(ts, d, root)) };

  const program = ts.createProgram({
    rootNames: parsed.fileNames,
    options: { ...parsed.options, noEmit: true },
    projectReferences: parsed.projectReferences
  });
  const diagnostics = [
    ...configErrors,
    ...parsed.errors,
    ...ts.getPreEmitDiagnostics(program)
  ].filter(d => d.category === ts.DiagnosticCategory.Error);
  return { ts, program, errors: diagnostics.map(d => toIssue(ts, d, root)) };
}

function toIssue(ts: typeof TS, d: TS.Diagnostic, root: string): CheckIssue {
  const message = ts.flattenDiagnosticMessageText(d.messageText, '\n');
  if (!d.file || d.start === undefined) {
    return { file: null, line: null, code: `TS${d.code}`, message, fix: null };
  }
  return {
    file: path.relative(root, d.file.fileName) || d.file.fileName,
    line: d.file.getLineAndCharacterOfPosition(d.start).line + 1,
    code: `TS${d.code}`,
    message,
    fix: null
  };
}

// ----- tests -----

async function testStep(root: string): Promise<{
  errors: CheckIssue[];
  skipped?: string;
}> {
  let script: string | undefined;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    script = pkg?.scripts?.test;
  } catch {
    return { errors: [], skipped: 'no package.json' };
  }
  if (typeof script !== 'string' || NPM_INIT_TEST.test(script)) {
    return { errors: [], skipped: 'no test script in package.json' };
  }
  if (/\blivets\s+check\b/.test(script)) {
    return { errors: [], skipped: 'the test script runs livets check itself' };
  }

  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const { code, output } = await new Promise<{ code: number | null; output: string }>(resolve => {
    const child = spawn(npm, ['run', 'test', '--silent'], {
      cwd: root,
      env: { ...process.env, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: process.platform === 'win32'
    });
    let output = '';
    child.stdout.on('data', d => (output += d));
    child.stderr.on('data', d => (output += d));
    child.on('error', e => resolve({ code: 1, output: output + String(e) }));
    child.on('close', code => resolve({ code, output }));
  });
  if (code === 0) return { errors: [] };
  const tail = output.trimEnd().split('\n').slice(-40).join('\n');
  return {
    errors: [
      {
        file: null,
        line: null,
        code: 'TESTS_FAILED',
        message: `npm test exited with code ${code}\n${tail}`,
        fix: 'Run `npm test` for the full output'
      }
    ]
  };
}

// ----- output -----

export function formatHuman(result: CheckResult, maxPerStep = 20): string {
  const lines: string[] = [];
  const where = (i: CheckIssue) =>
    i.file ? `${i.file}${i.line !== null ? `:${i.line}` : ''} ` : '';
  for (const step of result.steps) {
    let mark = step.ok ? '✓' : '✗';
    if (step.skipped) mark = '-';
    const detail = step.skipped ? `skipped: ${step.skipped}` : `${step.durationMs} ms`;
    lines.push(`${mark} ${step.name} (${detail})`);
    const shown = [
      ...step.errors.map(i => ({ i, kind: 'error' })),
      ...step.warnings.map(i => ({ i, kind: 'warning' }))
    ];
    for (const { i, kind } of shown.slice(0, maxPerStep)) {
      const [first, ...rest] = i.message.split('\n');
      lines.push(`  ${where(i)}${kind} ${i.code}: ${first}`);
      for (const line of rest) lines.push(`    ${line}`);
      if (i.fix) lines.push(`    fix: ${i.fix}`);
    }
    if (shown.length > maxPerStep) {
      lines.push(`  … ${shown.length - maxPerStep} more (use --json for all)`);
    }
  }
  const failed = result.steps.filter(s => !s.ok).map(s => s.name);
  lines.push(result.ok ? 'livets check passed' : `livets check failed: ${failed.join(', ')}`);
  return lines.join('\n');
}

export function parseCheckArgs(args: string[]): CheckOptions & { json: boolean; help: boolean } {
  const options: CheckOptions & { json: boolean; help: boolean } = { json: false, help: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === '--json') options.json = true;
    else if (arg === '--fail-fast' || arg === '--bail') options.failFast = true;
    else if (arg === '--no-tests') options.tests = false;
    else if (arg === '-h' || arg === '--help') options.help = true;
    else if (arg === '-p' || arg === '--project') {
      const value = args[++i];
      if (!value) throw new Error(`${arg} needs a path`);
      options.project = value;
    } else if (arg.startsWith('--project=')) options.project = arg.slice('--project='.length);
    else if (arg.startsWith('-')) throw new Error(`Unknown option ${arg}`);
    else if (options.cwd === undefined) options.cwd = arg;
    else throw new Error(`Unexpected argument ${arg}`);
  }
  return options;
}

export const command: CliCommand = {
  summary: 'typecheck, test and statically check a LiveTS project (pass/fail)',
  async run(args) {
    let options: ReturnType<typeof parseCheckArgs>;
    try {
      options = parseCheckArgs(args);
    } catch (e) {
      console.error(`${(e as Error).message}\n\n${USAGE}`);
      return 2;
    }
    if (options.help) {
      console.log(USAGE);
      return 0;
    }
    const result = await runCheck(options);
    console.log(options.json ? JSON.stringify(result, null, 2) : formatHuman(result));
    return result.ok ? 0 : 1;
  }
};
