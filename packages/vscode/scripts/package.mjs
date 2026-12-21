// Builds livets-vscode-<version>.vsix without publishing it.
//
// vsce only ships node_modules it finds through `npm list`, which does not work
// inside the npm workspace (and `--no-dependencies` drops node_modules
// entirely). So the extension is assembled in a temporary directory outside
// the workspace, with the staged plugin as a real dependency, and packaged
// there. Run `npm run build` first (the `package` script does).
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const VSCE = '@vscode/vsce@3.9.2';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const plugin = join(root, 'node_modules', 'livets-ts-plugin');
if (!existsSync(join(plugin, 'plugin.js'))) {
  console.error('node_modules/livets-ts-plugin is missing: run `npm run build` first');
  process.exit(1);
}

const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const { scripts: _scripts, devDependencies: _dev, ...shipped } = manifest;
shipped.dependencies = { 'livets-ts-plugin': manifest.version };

const stage = mkdtempSync(join(tmpdir(), 'livets-vscode-'));
try {
  writeFileSync(join(stage, 'package.json'), JSON.stringify(shipped, null, 2) + '\n');
  for (const entry of ['README.md', 'LICENSE', 'syntaxes', 'snippets']) {
    cpSync(join(root, entry), join(stage, entry), { recursive: true });
  }
  cpSync(plugin, join(stage, 'node_modules', 'livets-ts-plugin'), { recursive: true });
  const out = join(root, `${manifest.name}-${manifest.version}.vsix`);
  execFileSync('npx', ['--yes', VSCE, 'package', '--out', out], { cwd: stage, stdio: 'inherit' });
} finally {
  rmSync(stage, { recursive: true, force: true });
}
