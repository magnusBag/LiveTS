/**
 * `livets agents-md`: creates or refreshes the LiveTS rules block in the
 * project's AGENTS.md, for the installed LiveTS version, and creates a
 * CLAUDE.md that imports AGENTS.md if there is none.
 *
 * LiveTS owns only the text between BEGIN_MARKER and END_MARKER; everything
 * else in AGENTS.md belongs to the project and is kept as is.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CliIo } from './index';

export const BEGIN_MARKER = '<!-- BEGIN:livets-agent-rules -->';
export const END_MARKER = '<!-- END:livets-agent-rules -->';

/** The rules block (markers included) must stay below this many bytes. */
export const BLOCK_BUDGET_BYTES = 8 * 1024;

/** Root of the installed @magnusbag/livets-core (works from src/ and dist/). */
export const PACKAGE_ROOT = path.resolve(__dirname, '..', '..');
export const DOCS_DIR = path.join(PACKAGE_ROOT, 'docs');
export const BLOCK_SOURCE = path.join(DOCS_DIR, 'agents-block.md');

/** What `@AGENTS.md` means: Claude Code imports the file at that path. */
export const CLAUDE_MD = '@AGENTS.md\n';

export function packageVersion(root = PACKAGE_ROOT): string {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {
    version: string;
  };
  return pkg.version;
}

/** The rules block for `version`, from the block source, with both markers. */
export function renderBlock(version = packageVersion(), source = BLOCK_SOURCE): string {
  const body = fs.readFileSync(source, 'utf8').split('{{version}}').join(version).trim();
  return `${BEGIN_MARKER}\n${body}\n${END_MARKER}`;
}

/** AGENTS.md for a new project: the block, and room for the project's own notes. */
export function renderAgentsFile(block: string): string {
  return `${block}\n\n<!-- Project notes go below. \`npx livets agents-md\` only rewrites the block above. -->\n`;
}

/** The documentation files the block points agents to (`*.md` names in backticks). */
export function linkedDocs(block: string): string[] {
  const names = new Set<string>();
  for (const match of block.matchAll(/`([a-z0-9-]+\.md)`/g)) {
    const name = match[1] as string;
    if (name !== 'AGENTS.md' && name !== 'CLAUDE.md') names.add(name);
  }
  return [...names].sort();
}

export type UpsertAction = 'created' | 'updated' | 'appended' | 'unchanged';

/**
 * Puts `block` into the text of an existing AGENTS.md (or `undefined` for a
 * missing file). Replaces the text between the markers, or appends the block
 * when there are no markers. Throws on a malformed pair of markers rather
 * than guess which user text to overwrite.
 */
export function upsertBlock(
  existing: string | undefined,
  block: string
): { text: string; action: UpsertAction } {
  if (existing === undefined) {
    return { text: renderAgentsFile(block), action: 'created' };
  }
  const begins = countOf(existing, BEGIN_MARKER);
  const ends = countOf(existing, END_MARKER);
  if (begins === 0 && ends === 0) {
    // One blank line between the user's text and the block
    const head = existing.trimEnd();
    return { text: head ? `${head}\n\n${block}\n` : `${block}\n`, action: 'appended' };
  }
  const start = existing.indexOf(BEGIN_MARKER);
  const end = existing.indexOf(END_MARKER);
  if (begins !== 1 || ends !== 1 || end < start) {
    throw new Error(
      `AGENTS.md has ${begins} "${BEGIN_MARKER}" and ${ends} "${END_MARKER}" markers. ` +
        'Expected exactly one of each, BEGIN first. Fix or remove them and run again.'
    );
  }
  const text = existing.slice(0, start) + block + existing.slice(end + END_MARKER.length);
  return { text, action: text === existing ? 'unchanged' : 'updated' };
}

function countOf(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

export interface AgentsMdResult {
  ok: boolean;
  version: string;
  agentsMd: { path: string; action: UpsertAction | 'outdated'; blockBytes: number };
  claudeMd: { path: string; action: 'created' | 'kept' | 'missing' };
  warnings: string[];
}

export interface AgentsMdOptions {
  cwd: string;
  /** Report what would change and fail if anything is out of date; write nothing. */
  check?: boolean;
  version?: string;
}

/** Brings AGENTS.md and CLAUDE.md in `cwd` up to date (or checks them). */
export function syncAgentsMd(options: AgentsMdOptions): AgentsMdResult {
  const version = options.version ?? packageVersion();
  const block = renderBlock(version);
  const agentsPath = path.join(options.cwd, 'AGENTS.md');
  const existing = fs.existsSync(agentsPath) ? fs.readFileSync(agentsPath, 'utf8') : undefined;
  const { text, action } = upsertBlock(existing, block);
  const outdated = action !== 'unchanged';
  if (outdated && !options.check) fs.writeFileSync(agentsPath, text);

  const claude = syncClaudeMd(path.join(options.cwd, 'CLAUDE.md'), Boolean(options.check));
  return {
    ok: !options.check || (!outdated && claude.action !== 'missing'),
    version,
    agentsMd: {
      path: agentsPath,
      action: options.check && outdated ? 'outdated' : action,
      blockBytes: Buffer.byteLength(block)
    },
    claudeMd: { path: claude.path, action: claude.action },
    warnings: claude.warnings
  };
}

/** Creates CLAUDE.md (`@AGENTS.md`) if missing; never edits an existing one. */
function syncClaudeMd(
  claudePath: string,
  check: boolean
): AgentsMdResult['claudeMd'] & { warnings: string[] } {
  if (!fs.existsSync(claudePath)) {
    if (!check) fs.writeFileSync(claudePath, CLAUDE_MD);
    return { path: claudePath, action: check ? 'missing' : 'created', warnings: [] };
  }
  const warnings = /AGENTS\.md/.test(fs.readFileSync(claudePath, 'utf8'))
    ? []
    : ['CLAUDE.md does not mention AGENTS.md. Add a line "@AGENTS.md" to import it.'];
  return { path: claudePath, action: 'kept', warnings };
}

export const summary = 'create or refresh the LiveTS rules block in AGENTS.md';

export const HELP = `Usage: livets agents-md [--check] [--json] [--cwd <dir>]

Writes the LiveTS rules block for the installed version into AGENTS.md
between ${BEGIN_MARKER} and ${END_MARKER}.
Text outside the markers is kept. Creates AGENTS.md if missing, appends the
block if the file has no markers, and creates CLAUDE.md ("@AGENTS.md") if
missing. Run it again after upgrading LiveTS.

Options:
  --check      write nothing; exit 1 if AGENTS.md or CLAUDE.md is out of date
  --json       print the result as JSON
  --cwd <dir>  project directory (default: the current directory)
  -h, --help   show this help`;

interface RunArgs {
  json: boolean;
  check: boolean;
  help: boolean;
  cwd: string;
}

function parseArgs(argv: string[], baseCwd: string): RunArgs {
  const args: RunArgs = { json: false, check: false, help: false, cwd: baseCwd };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === '--json') args.json = true;
    else if (arg === '--check') args.check = true;
    else if (arg === '-h' || arg === '--help') args.help = true;
    else if (arg.startsWith('--cwd=')) args.cwd = path.resolve(baseCwd, arg.slice(6));
    else if (arg === '--cwd' && argv[i + 1] !== undefined)
      args.cwd = path.resolve(baseCwd, argv[++i] as string);
    else
      throw new Error(
        `${arg === '--cwd' ? '--cwd needs a directory' : `Unknown option ${arg}`}\n\n${HELP}`
      );
  }
  return args;
}

export async function run(argv: string[], io: CliIo): Promise<number> {
  const json = argv.includes('--json');
  let result: AgentsMdResult;
  try {
    const args = parseArgs(argv, io.cwd);
    if (args.help) {
      io.stdout(`${HELP}\n`);
      return 0;
    }
    result = syncAgentsMd({ cwd: args.cwd, check: args.check });
  } catch (err) {
    return fail((err as Error).message, json, io);
  }

  if (json) {
    io.stdout(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    const rel = (p: string) => path.relative(io.cwd, p) || p;
    io.stdout(
      `LiveTS ${result.version}: ${rel(result.agentsMd.path)} ${result.agentsMd.action} ` +
        `(rules block ${result.agentsMd.blockBytes} bytes), ` +
        `${rel(result.claudeMd.path)} ${result.claudeMd.action}\n`
    );
    for (const warning of result.warnings) io.stderr(`warning: ${warning}\n`);
  }
  return result.ok ? 0 : 1;
}

function fail(message: string, json: boolean, io: CliIo): number {
  if (json) io.stdout(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`);
  else io.stderr(`${message}\n`);
  return 1;
}
