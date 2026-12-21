import { Hono } from 'hono';
import { LiveTSServer } from '@magnusbag/livets-core';
import { CounterComponent } from './counter-component';
import { ListFixture } from './fixtures/list-component';
import { EchoFixture } from './fixtures/echo-component';
import { RestartFixture } from './fixtures/restart-component';
import { serve } from '@hono/node-server';

// Create your own Hono app
const app = new Hono();
// Create LiveTSServer with your Hono app
const PORT = Number(process.env.PORT ?? 3000);
// In production set LIVETS_SECRET (same value on every node / across restarts)
// so clients are recovered after a deploy instead of reloaded. `healthPath`
// answers 503 while draining, so a load balancer stops routing here.
const server = new LiveTSServer({ app, port: PORT, healthPath: '/healthz' });

// Add your custom routes
app.get('/api/status', c => {
  return c.json({ status: 'ok', framework: 'LiveTS', example: 'simple' });
});

// Register LiveTS components
server.registerComponent('/', CounterComponent, {
  styles: ['https://cdn.jsdelivr.net/npm/tailwindcss@2.2.19/dist/tailwind.min.css']
});

// Fixture routes used by the Playwright e2e suite (src/__tests__/e2e)
server.registerComponent('/fixtures/list', ListFixture, { title: 'List fixture' });
server.registerComponent('/fixtures/echo', EchoFixture, { title: 'Echo fixture' });
server.registerComponent('/fixtures/restart', RestartFixture, { title: 'Restart fixture' });

// Start the Hono server
const httpServer = serve({
  fetch: app.fetch,
  port: PORT,
  hostname: 'localhost'
});

console.log(`🚀 Simple counter running on http://localhost:${PORT}`);

// Graceful shutdown (deploys, `docker stop`, Kubernetes): drain first. Clients
// get a "reconnect" notice and a 1012 close, reconnect with jitter to the new
// process (or another node) and are recovered from their signed join tokens,
// with no page reload. Persisted components (static persist = true + a
// stateStore) keep their state too.
let shuttingDown = false;
process.on('SIGTERM', () => {
  if (shuttingDown) return;
  shuttingDown = true;
  void (async () => {
    await server.close({ drain: { reconnectWindowMs: 1000 } });
    httpServer.close();
    process.exit(0);
  })();
});
