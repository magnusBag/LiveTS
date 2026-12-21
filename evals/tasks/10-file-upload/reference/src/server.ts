import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { LiveTSServer } from '@magnusbag/livets-core';
import { HomeView, PROGRESS_SCRIPT } from './home-view';

// The app listens on PORT (default 3000); the WebSocket broker uses PORT + 1.
const PORT = Number(process.env.PORT ?? 3000);

const app = new Hono();
const server = new LiveTSServer({ app, port: PORT });

server.registerComponent('/', HomeView, { title: 'App', scripts: ['/progress.js'] });
app.get('/progress.js', c =>
  c.body(PROGRESS_SCRIPT, 200, { 'Content-Type': 'application/javascript' })
);

serve({ fetch: app.fetch, port: PORT, hostname: 'localhost' });
console.log(`App running on http://localhost:${PORT}`);
