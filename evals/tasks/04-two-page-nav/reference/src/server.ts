import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { LiveTSServer } from '@magnusbag/livets-core';
import { HomeView } from './home-view';
import { AboutView } from './about-view';

// The app listens on PORT (default 3000); the WebSocket broker uses PORT + 1.
const PORT = Number(process.env.PORT ?? 3000);

const app = new Hono();
const server = new LiveTSServer({ app, port: PORT });

server.registerComponent('/', HomeView, { title: 'Home' });
server.registerComponent('/about', AboutView, { title: 'About' });

serve({ fetch: app.fetch, port: PORT, hostname: 'localhost' });
console.log(`App running on http://localhost:${PORT}`);
