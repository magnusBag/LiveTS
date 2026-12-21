import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { LiveTSServer } from '@magnusbag/livets-core';
import { HomeView } from './home-view';

// The app listens on PORT (default 3000); the WebSocket broker uses PORT + 1.
const PORT = Number(process.env.PORT ?? 3000);

const app = new Hono();
const server = new LiveTSServer({ app, port: PORT });

// Files in ./public are served at /public/...
app.use('/public/*', serveStatic({ root: './' }));

server.registerComponent('/', HomeView, {
  title: 'App',
  scripts: ['/public/tinychart.js', '/public/hooks.js']
});

serve({ fetch: app.fetch, port: PORT, hostname: 'localhost' });
console.log(`App running on http://localhost:${PORT}`);
