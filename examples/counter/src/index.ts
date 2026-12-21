import { Hono } from 'hono';
import { LiveTSServer } from '@magnusbag/livets-core';
import { CounterComponent } from './counter-component';
import { ListFixture } from './fixtures/list-component';
import { EchoFixture } from './fixtures/echo-component';
import { SlowFixture } from './fixtures/slow-component';
import { UploadFixture, getPreview } from './fixtures/upload-component';
import { serve } from '@hono/node-server';

// Create your own Hono app
const app = new Hono();
// Create LiveTSServer with your Hono app
const PORT = Number(process.env.PORT ?? 3000);
const server = new LiveTSServer({ app, port: PORT });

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
server.registerComponent('/fixtures/slow', SlowFixture, { title: 'Slow fixture' });
server.registerComponent('/fixtures/upload', UploadFixture, { title: 'Upload fixture' });
app.get('/fixtures/upload/preview/:key', c => {
  const preview = getPreview(c.req.param('key'));
  if (!preview) return c.notFound();
  // Only ever served as an image; nosniff so it can't be reinterpreted as HTML
  const type = preview.type === 'image/jpeg' ? 'image/jpeg' : 'image/png';
  return c.body(new Uint8Array(preview.data), 200, {
    'Content-Type': type,
    'X-Content-Type-Options': 'nosniff'
  });
});

// Start the Hono server
serve({
  fetch: app.fetch,
  port: PORT,
  hostname: 'localhost'
});

console.log(`🚀 Simple counter running on http://localhost:${PORT}`);
