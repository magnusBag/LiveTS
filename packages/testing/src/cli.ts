/**
 * livets trace <command> — work with LiveTS session traces. Run through the
 * `livets` command of @magnusbag/livets-core (its cli/trace.ts loads this file).
 *
 *   livets trace show <trace.jsonl>
 *   livets trace replay <trace.jsonl> --import <module>[#Export]
 *   livets trace to-test <trace.jsonl> --import <module>[#Export] [--out <file>] [--keep-checks]
 *
 * <module> is a path to the file that exports the component (TypeScript needs
 * a loader: `npx tsx node_modules/.bin/livets trace replay ...`).
 */

import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { dirname, relative, resolve } from 'path';
import { pathToFileURL } from 'url';
import { isTraceInput, type TraceHeader } from '@magnusbag/livets-core';
import { describeInput, loadTrace, replay } from './replay';
import { toRegressionTest } from './regression';

type ComponentClass = new (...args: any[]) => any;

const USAGE = `Usage:
  livets trace show <trace.jsonl>
  livets trace replay <trace.jsonl> --import <module>[#Export]
  livets trace to-test <trace.jsonl> --import <module>[#Export] [--out <file>] [--keep-checks]`;

// A real dynamic import (TypeScript would turn import() into require() in CommonJS)
const dynamicImport = new Function('specifier', 'return import(specifier)') as (
  specifier: string
) => Promise<Record<string, unknown>>;

function option(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

async function loadComponent(
  spec: string,
  header: TraceHeader
): Promise<{ Component: ComponentClass; file: string; exportName: string }> {
  const [file, exportName = header.component] = spec.split('#') as [string, string?];
  const path = resolve(file);
  if (!existsSync(path)) throw new Error(`--import: ${path} does not exist`);
  const mod = await dynamicImport(pathToFileURL(path).href);
  const Component = (mod[exportName] ??
    (mod.default as Record<string, unknown> | undefined)?.[exportName]) as
    | ComponentClass
    | undefined;
  if (typeof Component !== 'function') {
    throw new Error(`--import: ${file} has no export named ${exportName}`);
  }
  return { Component, file: path, exportName };
}

export async function main(argv: string[]): Promise<number> {
  const [group, command, tracePath, ...rest] = argv;
  if (group !== 'trace' || !command || !tracePath) {
    console.error(USAGE);
    return 2;
  }
  const records = loadTrace(resolve(tracePath));
  const header = records[0] as TraceHeader;

  if (command === 'show') {
    console.log(
      `${header.component} (${header.route ?? 'no route'}), recorded ${header.startedAt} with LiveTS ${header.livets}`
    );
    for (const r of records) {
      if (isTraceInput(r)) {
        console.log(
          `  ${String(r.seq).padStart(4)}  +${r.ts}ms  ${describeInput(r)}${r.redacted ? ' (redacted)' : ''}`
        );
      } else if (r.t === 'error') {
        console.log(`        error: ${r.message}`);
      } else if (r.t === 'mark') {
        console.log(`        mark: ${r.note}`);
      }
    }
    return 0;
  }

  const spec = option(rest, 'import');
  if (!spec) {
    console.error(`--import <module>[#Export] is required\n${USAGE}`);
    return 2;
  }
  const { Component, file, exportName } = await loadComponent(spec, header);

  if (command === 'replay') {
    const result = await replay(records, { components: [Component] });
    for (const w of result.warnings) console.warn(`warning: ${w}`);
    if (result.ok) {
      console.log(`OK: ${result.steps} steps replayed without divergence`);
      return 0;
    }
    console.log(`DIVERGED: ${result.divergence!.message}`);
    return 1;
  }

  if (command === 'to-test') {
    const out = option(rest, 'out');
    let importFrom = file.replace(/\.(ts|tsx|mts|js|mjs)$/, '');
    if (out) {
      importFrom = relative(dirname(resolve(out)), importFrom);
      if (!importFrom.startsWith('.')) importFrom = `./${importFrom}`;
    }
    const source = await toRegressionTest(records, {
      importFrom,
      exportName,
      ...(rest.includes('--keep-checks') ? {} : { components: [Component] })
    });
    if (out) {
      mkdirSync(dirname(resolve(out)), { recursive: true });
      writeFileSync(resolve(out), source);
      console.log(`Wrote ${out}`);
    } else {
      process.stdout.write(source);
    }
    return 0;
  }

  console.error(USAGE);
  return 2;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    code => process.exit(code),
    error => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    }
  );
}
