/**
 * Minimal app for e2e/dev-reload.spec.ts, run with `livets dev src/index.ts`
 * from a temp copy of this folder. Editing this file means a restart; editing
 * counter.ts a hot swap; editing style.css a stylesheet reload.
 *
 *   PORT  HTTP port (WebSocket broker on PORT + 1). Default 4350.
 */

import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { readFileSync } from 'fs';
import { LiveTSServer } from '@magnusbag/livets-core';
import { DevCounter } from './counter';

const PORT = Number(process.env.PORT ?? 4350);
const app = new Hono();
// `livets dev` turns on `devReload` and sets a LIVETS_SECRET shared by every restart
const server = new LiveTSServer({ app, port: PORT });

server.registerComponent('/', DevCounter, { title: 'Dev reload', styles: ['/style.css'] });
app.get('/style.css', c => {
  c.header('Content-Type', 'text/css');
  c.header('Cache-Control', 'no-store');
  return c.body(readFileSync(new URL('./style.css', import.meta.url), 'utf8'));
});

const http = serve({ fetch: app.fetch, port: PORT, hostname: 'localhost' });

process.on('SIGTERM', () => {
  void server.close({ drain: true }).then(() => {
    http.close();
    process.exit(0);
  });
});
