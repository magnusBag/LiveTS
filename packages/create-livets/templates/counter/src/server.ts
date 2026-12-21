import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { LiveTSServer } from '@magnusbag/livets-core';
import { Counter } from './counter';

const PORT = Number(process.env.PORT ?? 3000);

const app = new Hono();
// The WebSocket broker listens on PORT + 1. In production, set LIVETS_SECRET
// (the same on every node and across restarts) so open pages survive a deploy.
const server = new LiveTSServer({ app, port: PORT });

const styles = readFileSync(join(__dirname, '..', 'public', 'styles.css'), 'utf8');
app.get('/styles.css', c => c.body(styles, 200, { 'Content-Type': 'text/css; charset=utf-8' }));

server.registerComponent('/', Counter, { title: '{{name}}', styles: ['/styles.css'] });

const httpServer = serve({ fetch: app.fetch, port: PORT, hostname: 'localhost' });
console.log(`LiveTS app running on http://localhost:${PORT}`);

// Drain on shutdown: open pages reconnect to the next process without a reload.
let closing = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (closing) return;
    closing = true;
    void server.close({ drain: true }).finally(() => {
      httpServer.close();
      process.exit(0);
    });
  });
}
