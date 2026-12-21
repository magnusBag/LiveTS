// Writes versions.json: the dependency versions the templates pin, read from
// the workspace package.json files so a scaffolded app always asks for the
// LiveTS release this create-livets was built with. Run by `build` and `test`.
//
// Also writes agents-block.md: the LiveTS rules block for coding agents that
// the templates' AGENTS.md embeds, from @magnusbag/livets-core's
// docs/agents-block.md, rendered exactly as `livets agents-md` renders it
// (packages/core/src/cli/agents-md.ts; a test checks they match).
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

const block = readFileSync(join(packages, 'core', 'docs', 'agents-block.md'), 'utf8')
  .split('{{version}}')
  .join(core.version)
  .trim();
writeFileSync(
  join(here, '..', 'agents-block.md'),
  `<!-- BEGIN:livets-agent-rules -->\n${block}\n<!-- END:livets-agent-rules -->`
);
