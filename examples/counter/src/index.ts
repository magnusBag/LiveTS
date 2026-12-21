import { Hono } from 'hono';
import { LiveTSServer } from '@magnusbag/livets-core';
import { CounterComponent } from './counter-component';
import { ListFixture } from './fixtures/list-component';
import { EchoFixture } from './fixtures/echo-component';
import { HooksFixture, HOOKS_FIXTURE_SCRIPT } from './fixtures/hooks-component';
import { NavAFixture, NavBFixture, liveNavComponents } from './fixtures/nav-components';
import { ClockFixture, liveClocks } from './fixtures/clock-component';
import { ChatFixture } from './fixtures/chat-component';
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
server.registerComponent('/fixtures/hooks', HooksFixture, {
  title: 'Hooks fixture',
  scripts: ['/fixtures/hooks.js']
});
app.get('/fixtures/hooks.js', c => {
  c.header('Content-Type', 'application/javascript');
  return c.body(HOOKS_FIXTURE_SCRIPT);
});

// Live navigation fixtures; nav-status tells the e2e suite whether a nav
// fixture component is still mounted on the server.
server.registerComponent('/fixtures/nav-a', NavAFixture, { title: 'Nav A' });
server.registerComponent('/fixtures/nav-b', NavBFixture, { title: 'Nav B' });
app.get('/fixtures/nav-status', c =>
  c.json({ active: liveNavComponents.has(c.req.query('id') ?? '') })
);

// Server-initiated updates: a timer-driven clock and a pub/sub chat
server.registerComponent('/fixtures/clock', ClockFixture, { title: 'Clock fixture' });
server.registerComponent('/fixtures/chat', ChatFixture, { title: 'Chat fixture' });
// Which clock intervals are still ticking, plus server-wide timer/subscription counts
app.get('/fixtures/clock/status', c =>
  c.json({ liveClocks: [...liveClocks.keys()], stats: server.getStats() })
);
// Server-side broadcast from an ordinary HTTP route (POST {"from","text"})
app.post('/fixtures/chat/:room/announce', async c => {
  const body = await c.req.json().catch(() => ({}));
  await server.broadcast(`chat:${c.req.param('room')}`, {
    from: String(body.from ?? 'server'),
    text: String(body.text ?? '')
  });
  return c.json({ ok: true });
});

// Start the Hono server
serve({
  fetch: app.fetch,
  port: PORT,
  hostname: 'localhost'
});

console.log(`🚀 Simple counter running on http://localhost:${PORT}`);
