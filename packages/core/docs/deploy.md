# Deploying and server options

Each live component lives in the memory of one Node process. The HTTP app
(Hono) serves pages; a Rust WebSocket broker listens on `wsPort` (default
`port + 1`) at the path `/livets-ws`.

## Minimal correct production setup

```ts
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { LiveTSServer } from '@magnusbag/livets-core';
import { Counter } from './counter';

const PORT = Number(process.env.PORT ?? 3000);
const app = new Hono();
const server = new LiveTSServer({
  app,
  port: PORT,
  host: '127.0.0.1',
  wsPublicUrl: 'wss://app.example.com/livets-ws', // behind a proxy
  allowedOrigins: ['https://app.example.com'],
  secret: process.env.LIVETS_SECRET, // same on every node and restart
  healthPath: '/healthz'
});
server.registerComponent('/', Counter);

const httpServer = serve({ fetch: app.fetch, port: PORT });

process.on('SIGTERM', async () => {
  await server.close({ drain: { reconnectWindowMs: 1000 } });
  httpServer.close();
  process.exit(0);
});
```

## `LiveTSServer` options

| Option             | Default            | Purpose                                                       |
| ------------------ | ------------------ | ------------------------------------------------------------- |
| `app`              | required           | your Hono app; LiveTS adds its routes to it                   |
| `port`, `host`     | `3000`, `localhost` | HTTP address (used to derive `wsPort` and allowed origins)   |
| `wsPort`           | `port + 1`         | WebSocket broker port                                         |
| `wsPublicUrl`      | derived            | URL browsers connect to, incl. path, behind a proxy           |
| `allowedOrigins`   | the app's origin   | origins allowed to open a socket (`'*'` = any)                |
| `secret`           | `LIVETS_SECRET`, else random | signs join tokens (HMAC-SHA256); use ≥ 32 bytes    |
| `joinTimeoutMs`    | `30000`            | unmount components no WebSocket joined                        |
| `reconnectGraceMs` | `10000`            | keep components alive this long after a disconnect           |
| `pubsub`           | `InMemoryPubSub`   | pub/sub adapter (see `pubsub.md`)                             |
| `stateStore`       | none               | where `static persist = true` components save state           |
| `stateTtlMs`       | 24 h               | TTL of persisted state                                        |
| `recoveryMaxAgeMs` | 24 h               | max token age for re-mounting after a restart (`0` = no limit) |
| `devReload`        | off (`livets dev` turns it on) | save all state to disk and hot swap; ignored in production |
| `healthPath`       | none               | 200 `{"status":"ok"}`, 503 while draining                     |

`LiveTSServer` does not listen for HTTP itself: start the Hono app with
`serve()` from `@hono/node-server` (or any Hono adapter).

## Proxying one public host

Proxy `/livets-ws` to the broker with WebSocket upgrade headers, keep the
`Host` header (the broker's origin check uses it), set `proxy_read_timeout`
above the broker's 25 s ping, and set `wsPublicUrl`. The README has a full
nginx example.

## Restarts, recovery and the `secret`

- A page's component carries a signed join token (route + query props).
  After a restart, or on another node, the server re-mounts the component
  from it and replaces its root: no page reload. This needs the **same
  `secret`** everywhere; without one each process makes a random secret and
  clients reload instead (a warning is logged when `NODE_ENV=production`).
- Recovery re-runs `mount()`. To keep state built up from events, opt in:

```ts
class Cart extends LiveView {
  static persist = true; // save after every render, restore on recovery
  protected serializeState() { return { items: this.state.items }; } // optional
}
new LiveTSServer({ app, secret, stateStore, stateTtlMs: 24 * 3600_000 });
```

`stateStore` is any `{ get(key), set(key, value, ttlMs), delete(key) }` with
async methods and JSON string values; `MemoryStateStore` is included for tests.

## Drain

`server.close({ drain })` (or `server.drain()`) stops accepting joins, fails
the health check, waits for queued events (`timeoutMs`, default 5 s), then
tells clients to reconnect within `reconnectWindowMs` and closes sockets with
code 1012. Clients re-join the next process without reloading.

## Several nodes

Sticky sessions are optional (any node can recover a component from its
token with a shared `secret`) but avoid re-mounts. Use a shared `stateStore`
and a shared-broker `pubsub` adapter, and point the load balancer at
`healthPath`.

## Common wrong guesses

| Wrong                                                  | Right                                       |
| ------------------------------------------------------ | ------------------------------------------- |
| `server.listen(3000)`, `server.start()`                | `serve({ fetch: app.fetch, port })`         |
| one port for HTTP and WebSocket without a proxy        | broker on `port + 1`, or proxy `/livets-ws` |
| no `LIVETS_SECRET` in production                       | a long random shared secret                 |
| `process.exit()` on SIGTERM without draining           | `await server.close({ drain: true })`       |
| `socket.io`/`ws` server for live updates               | built in; nothing to add                    |
| expecting state to survive a restart by default        | `static persist = true` + `stateStore`      |
