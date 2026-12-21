// Copies the compiled plugin to node_modules/livets-ts-plugin, where tsserver
// looks for the plugin named in package.json `typescriptServerPlugins` (and
// where `vsce package` picks it up). See README.md, "How it is built".
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const target = join(root, 'node_modules', 'livets-ts-plugin');
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

rmSync(target, { recursive: true, force: true });
mkdirSync(target, { recursive: true });
for (const file of readdirSync(dist)) {
  if (file.endsWith('.js') || file.endsWith('.d.ts')) cpSync(join(dist, file), join(target, file));
}
writeFileSync(
  join(target, 'package.json'),
  JSON.stringify(
    { name: 'livets-ts-plugin', version, main: 'plugin.js', types: 'plugin.d.ts', license: 'MIT' },
    null,
    2
  ) + '\n'
);
console.log(`staged livets-ts-plugin@${version} in ${target}`);
