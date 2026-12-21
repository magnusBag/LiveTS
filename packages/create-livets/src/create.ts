/**
 * Scaffolding logic for `npm create livets`. Kept free of process globals so
 * the tests can drive it directly; src/index.ts wires it to argv, stdin and
 * stdout.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

export const TEMPLATES = ['counter', 'app'] as const;
export type TemplateName = (typeof TEMPLATES)[number];

export const PACKAGE_ROOT = path.resolve(__dirname, '..');
export const TEMPLATES_DIR = path.join(PACKAGE_ROOT, 'templates');

export interface Versions {
  livetsCore: string;
  livetsClient: string;
  livetsRustCore: string;
  hono: string;
  honoNodeServer: string;
}

export interface ParsedArgs {
  dir?: string;
  template?: string;
  help: boolean;
}

/** Files npm would drop or rename on publish are stored under another name. */
const RENAMED_FILES: Record<string, string> = { _gitignore: '.gitignore' };

/** Only these files get `{{placeholder}}` substitution. */
const TEXT_EXTENSIONS = new Set(['.json', '.md', '.ts', '.css', '.html']);

export function parseArgs(argv: string[]): ParsedArgs {
  const result: ParsedArgs = { help: false };
  // `--template=app` is the same as `--template app`
  argv = argv.flatMap(arg => (arg.startsWith('--template=') ? ['--template', arg.slice(11)] : arg));
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === '-h' || arg === '--help') {
      result.help = true;
    } else if (arg === '-t' || arg === '--template') {
      const value = argv[++i];
      if (value === undefined || value.startsWith('-')) {
        throw new Error(`${arg} needs a value: ${TEMPLATES.join(' | ')}`);
      }
      result.template = value;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option ${arg}`);
    } else if (result.dir === undefined) {
      result.dir = arg;
    } else {
      throw new Error(`Unexpected argument ${arg}`);
    }
  }
  return result;
}

export function isTemplateName(value: string): value is TemplateName {
  return (TEMPLATES as readonly string[]).includes(value);
}

/**
 * Turns the target directory's name into a valid npm package name: lowercase,
 * only URL-safe characters, no leading dot or underscore.
 */
export function toPackageName(dir: string): string {
  const name = path
    .basename(path.resolve(dir))
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9._~-]/g, '-')
    .replace(/^[._-]+/, '')
    .replace(/-+/g, '-');
  return name || 'livets-app';
}

export function readVersions(file = path.join(PACKAGE_ROOT, 'versions.json')): Versions {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as Versions;
}

/**
 * The LiveTS rules block for coding agents (markers included), generated
 * from @magnusbag/livets-core by scripts/sync-versions.mjs. Each template's
 * AGENTS.md embeds it as `{{agentsBlock}}`; `npx livets agents-md` in the app
 * refreshes it after an upgrade.
 */
export function readAgentsBlock(file = path.join(PACKAGE_ROOT, 'agents-block.md')): string {
  return fs.readFileSync(file, 'utf8');
}

/** True if `dir` does not exist or is an empty directory. */
export function isEmptyDir(dir: string): boolean {
  if (!fs.existsSync(dir)) return true;
  if (!fs.statSync(dir).isDirectory()) return false;
  return fs.readdirSync(dir).length === 0;
}

function substitute(text: string, vars: Record<string, string>): string {
  return text.replace(/\{\{(\w+)\}\}/g, (match, key: string) => vars[key] ?? match);
}

function copyDir(from: string, to: string, vars: Record<string, string>, written: string[]): void {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, RENAMED_FILES[entry.name] ?? entry.name);
    if (entry.isDirectory()) {
      copyDir(source, target, vars, written);
    } else if (TEXT_EXTENSIONS.has(path.extname(entry.name))) {
      fs.writeFileSync(target, substitute(fs.readFileSync(source, 'utf8'), vars));
      written.push(target);
    } else {
      fs.copyFileSync(source, target);
      written.push(target);
    }
  }
}

export interface ScaffoldOptions {
  dir: string;
  template: TemplateName;
  versions?: Versions;
  agentsBlock?: string;
  templatesDir?: string;
}

/**
 * Copies a template into `dir`, which must not exist or be empty. Returns the
 * written files, relative to `dir`, with `/` separators.
 */
export function scaffold(options: ScaffoldOptions): string[] {
  const { dir, template } = options;
  if (!isTemplateName(template)) {
    throw new Error(`Unknown template "${template}". Choose one of: ${TEMPLATES.join(', ')}`);
  }
  if (!isEmptyDir(dir)) {
    throw new Error(`${dir} is not empty. Pick a new directory name or empty it first.`);
  }
  const versions = options.versions ?? readVersions();
  const vars: Record<string, string> = {
    name: toPackageName(dir),
    ...versions,
    agentsBlock: options.agentsBlock ?? readAgentsBlock()
  };
  const written: string[] = [];
  copyDir(path.join(options.templatesDir ?? TEMPLATES_DIR, template), dir, vars, written);
  return written.map(file => path.relative(dir, file).split(path.sep).join('/')).sort();
}

/** The package manager that ran us (`npm create`, `pnpm create`, `yarn create`). */
export function detectPackageManager(userAgent = process.env.npm_config_user_agent ?? ''): string {
  const name = userAgent.split('/')[0];
  return name === 'pnpm' || name === 'yarn' || name === 'bun' ? name : 'npm';
}

export function nextSteps(dir: string, packageManager: string): string {
  const run = packageManager === 'npm' ? 'npm run' : packageManager;
  const relative = path.relative(process.cwd(), path.resolve(dir)) || '.';
  const cd =
    relative === '.' ? [] : [`  cd ${relative.includes(' ') ? `"${relative}"` : relative}`];
  return [...cd, `  ${packageManager} install`, `  ${run} dev`].join('\n');
}

export const HELP = `Usage: npm create livets [directory] [-- --template <${TEMPLATES.join('|')}>]

Creates a new LiveTS app in <directory>.

Options:
  -t, --template <name>  counter  one live component, the smallest app
                         app      several pages with ts-nav navigation,
                                  a shared counter and a chat over pub/sub
  -h, --help             show this help

Without a directory or template you are asked for them.`;
