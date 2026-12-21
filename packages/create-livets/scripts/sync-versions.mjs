// Writes versions.json: the dependency versions the templates pin, read from
// the workspace package.json files so a scaffolded app always asks for the
// LiveTS release this create-livets was built with. Run by `build` and `test`.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const packages = join(here, '..', '..');
const read = name => JSON.parse(readFileSync(join(packages, name, 'package.json'), 'utf8'));

const core = read('core');
const client = read('client');
const rustCore = read('rust-core');

const versions = {
  livetsCore: core.version,
  livetsClient: client.version,
  livetsRustCore: rustCore.version,
  hono: core.dependencies.hono,
  honoNodeServer: core.dependencies['@hono/node-server']
};

writeFileSync(join(here, '..', 'versions.json'), JSON.stringify(versions, null, 2) + '\n');
