import { Hono } from 'hono';
import { LiveTSServer, MemoryDb, prometheusMetrics } from '@magnusbag/livets-core';
import { CounterComponent } from './counter-component';
import { TodoComponent, todoApi } from './todo-component';
import { UndeclaredEffectFixture } from './fixtures/effects-component';
import { TodoMachineComponent } from './todo-machine-component';
import { ListFixture } from './fixtures/list-component';
import { EchoFixture } from './fixtures/echo-component';
import { HooksFixture, HOOKS_FIXTURE_SCRIPT } from './fixtures/hooks-component';
import { NavAFixture, NavBFixture, liveNavComponents } from './fixtures/nav-components';
import { ClockFixture, liveClocks } from './fixtures/clock-component';
import { ChatFixture } from './fixtures/chat-component';
import { RestartFixture } from './fixtures/restart-component';
import { SlowFixture } from './fixtures/slow-component';
import { UploadFixture, getPreview } from './fixtures/upload-component';
import { TodoApp, liveTodoItems } from './todo-app';
import { FaultyFixture } from './fixtures/faulty-component';
import { KeysFixture } from './fixtures/keys-component';
import { MultiRootFixture } from './fixtures/multi-root-component';
import { ShopFixture, CartFixture, SharedCounterFixture } from './fixtures/store-components';
import { RateLimitFixture } from './fixtures/ratelimit-component';
import { serve } from '@hono/node-server';

// Create your own Hono app
const app = new Hono();
// Create LiveTSServer with your Hono app
const PORT = Number(process.env.PORT ?? 3000);
// In production set LIVETS_SECRET (same value on every node / across restarts)
// so clients are recovered after a deploy instead of reloaded. `healthPath`
// answers 503 while draining, so a load balancer stops routing here.
// `effects.db` is the adapter behind `this.fx.db(...)` in components that
// declare effects (TodoComponent). Set NODE_ENV=production to block undeclared
// effects with a short logged error instead of a development error.
const todoDb = new MemoryDb();
todoDb.seed('todos', [{ title: 'Read the Effects section of the README', done: false }]);
todoApi.base = `http://localhost:${PORT}`;
// Rate limits are on by default (per connection, joins and uploads per IP);
// `metrics` feeds a Prometheus collector scraped at /metrics.
const prom = prometheusMetrics();
const server = new LiveTSServer({
  app,
  port: PORT,
  healthPath: '/healthz',
  effects: { db: todoDb },
  metrics: prom
});
app.get('/metrics', prom.handler);

// Add your custom routes
app.get('/api/status', c => {
  return c.json({ status: 'ok', framework: 'LiveTS', example: 'simple' });
});

// Register LiveTS components
server.registerComponent('/', CounterComponent, {
  styles: ['https://cdn.jsdelivr.net/npm/tailwindcss@2.2.19/dist/tailwind.min.css']
});

// Declared effects: a todo list backed by the db adapter, with an
// "external" suggestion API (served here so the example runs offline)
server.registerComponent('/todos', TodoComponent, { title: 'Todos' });
const suggestions = ['Water the plants', 'Call grandma', 'Write a test'];
let nextSuggestion = 0;
app.get('/api/todo-suggestion', c =>
  c.json({ title: suggestions[nextSuggestion++ % suggestions.length] })
);
// The fixture's undeclared "analytics" call targets this; it must stay at 0
let trackHits = 0;
app.post('/api/track', c => {
  trackHits++;
  return c.json({ ok: true });
});
app.get('/api/track/count', c => c.json({ hits: trackHits }));
server.registerComponent('/fixtures/effects', UndeclaredEffectFixture, {
  title: 'Effects fixture'
});

// A todo list written as a checkable state machine (schemas + invariants)
server.registerComponent('/todo-machine', TodoMachineComponent, { title: 'Todos (state machine)' });

// Composition: stateful TodoItem children inside a Layout with named slots
server.registerComponent('/todo-app', TodoApp, { title: 'Todos (composition)' });
// Texts of the TodoItem children mounted right now (e2e: removal unmounts)
app.get('/todo-app/status', c => c.json({ items: [...liveTodoItems].map(item => item.text) }));

// Fixture routes used by the Playwright e2e suite (src/__tests__/e2e)
server.registerComponent('/fixtures/list', ListFixture, { title: 'List fixture' });
server.registerComponent('/fixtures/echo', EchoFixture, { title: 'Echo fixture' });
server.registerComponent('/fixtures/multi-root', MultiRootFixture, { title: 'Multi-root fixture' });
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

// Who's online in a chat room, from any HTTP route (presence, see e2e/presence.spec.ts)
app.get('/fixtures/chat/:room/online', c =>
  c.json(
    server
      .getPresence()
      .list(`chat:${c.req.param('room')}`)
      .map(p => ({ key: p.key, tabs: p.metas.length }))
  )
);

// Restart recovery (see e2e/restart.spec.ts)
server.registerComponent('/fixtures/restart', RestartFixture, { title: 'Restart fixture' });

// Loading states and uploads (see e2e/loading-uploads.spec.ts)
server.registerComponent('/fixtures/slow', SlowFixture, { title: 'Slow fixture' });
server.registerComponent('/fixtures/upload', UploadFixture, { title: 'Upload fixture' });
server.registerComponent('/fixtures/keys', KeysFixture, { title: 'Keys fixture' });

// Development error overlay (see e2e/dev-errors.spec.ts). `dev` defaults to
// NODE_ENV !== 'production', so the overlay is on when running the example.
server.registerComponent('/fixtures/faulty', FaultyFixture, { title: 'Faulty fixture' });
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

// Shared stores (see e2e/stores.spec.ts): a session cart shown on two pages,
// and a global counter every browser shares
server.registerComponent('/fixtures/shop', ShopFixture, { title: 'Shop fixture' });
server.registerComponent('/fixtures/cart', CartFixture, { title: 'Cart fixture' });
server.registerComponent('/fixtures/shared-counter', SharedCounterFixture, {
  title: 'Shared counter fixture'
});

// Rate limiting (see e2e/ratelimit.spec.ts)
server.registerComponent('/fixtures/ratelimit', RateLimitFixture, { title: 'Rate limit fixture' });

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
