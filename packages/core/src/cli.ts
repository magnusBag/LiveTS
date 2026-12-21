#!/usr/bin/env node
/**
 * `livets` command line. Today one command: `livets dev <entry>`, the dev
 * runner (see docs/design/dev-reload.md).
 */
import { main } from './dev-runner';

main(process.argv.slice(2)).catch(error => {
  console.error(error);
  process.exit(1);
});
