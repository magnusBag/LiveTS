/**
 * Standalone fixture server for e2e/restart.spec.ts. The test spawns it, kills
 * it (SIGTERM = graceful drain, SIGKILL = crash) and starts it again, so the
 * browser sees a real process restart.
 *
 *   PORT        HTTP port (WebSocket broker on PORT + 1). Default 4250.
 *   STATE_FILE  file for the FileStateStore (persisted components).
 */

import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { LiveTSServer } from '@magnusbag/livets-core';
import { tmpdir } from 'os';
import { join } from 'path';
import { FileStateStore } from './file-state-store';
import { PersistedRestartFixture, RestartFixture } from './restart-component';

const PORT = Number(process.env.PORT ?? 4250);
const STATE_FILE = process.env.STATE_FILE ?? join(tmpdir(), `livets-restart-${PORT}.json`);

const app = new Hono();
const server = new LiveTSServer({
  app,
  port: PORT,
  // Every incarnation must share the secret, or tokens from before the
  // restart can't be verified and clients fall back to a reload.
  secret: process.env.LIVETS_SECRET ?? 'restart-fixture-secret-not-for-production!',
  stateStore: new FileStateStore(STATE_FILE),
  healthPath: '/healthz'
});

server.registerComponent('/fixtures/restart', RestartFixture, { title: 'Restart fixture' });
server.registerComponent('/fixtures/restart-persisted', PersistedRestartFixture, {
  title: 'Persisted restart fixture'
});

const http = serve({ fetch: app.fetch, port: PORT, hostname: 'localhost' });
console.log(`restart fixture server on http://localhost:${PORT}`);

process.on('SIGTERM', () => {
  void (async () => {
    await server.close({ drain: { reconnectWindowMs: 500 } });
    http.close();
    process.exit(0);
  })();
});
