# Testing

This version ships no dedicated test package. Three levels work today:
render output, the full server over HTTP, and the browser end to end.

## 1. Render a component to HTML

`ComponentRenderer.renderToString(Component, props)` mounts, renders and
unmounts a component. Good for checking `render()` output and `mount()` logic.

```ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ComponentRenderer } from '@magnusbag/livets-core';
import { Counter } from '../src/counter';

test('counter renders its initial count', async () => {
  const out = await ComponentRenderer.renderToString(Counter);
  assert.match(out, /id="count">0</);
  assert.match(out, /ts-on:click="increment"/);
});
```

Run TypeScript tests with `node --test` through a loader such as `tsx`
(`npx tsx --test test/*.test.ts`), or with your test runner of choice.

## 2. Request pages through the server

A `LiveTSServer` registers its routes on your Hono app, so `app.request()`
renders a page without opening a port for HTTP:

```ts
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { LiveTSServer } from '@magnusbag/livets-core';
import { Counter } from '../src/counter';

const app = new Hono();
// The WebSocket broker still binds port + 1: use a free port per test file
const server = new LiveTSServer({ app, port: 4310 });
server.registerComponent('/', Counter);
after(() => server.close());

test('GET / returns the live page', async () => {
  const res = await app.request('/');
  assert.equal(res.status, 200);
  const page = await res.text();
  assert.match(page, /data-livets-id="/);
  assert.match(page, /\/livets\/connector\.js/);
});
```

Always `await server.close()` when done, or the test process stays alive.

## 3. Events and patches end to end

Event handling, patches, hooks, navigation and uploads run between the
browser connector and the server, so test them in a real browser. The
LiveTS repository uses Playwright against a running app (see
`examples/counter/e2e/*.spec.ts` in the repo):

```ts
import { test, expect } from '@playwright/test';

test('increments', async ({ page }) => {
  await page.goto('http://localhost:3000/');
  await page.locator('[data-livets-id]').waitFor();
  await page.getByRole('button', { name: '+1' }).click();
  await expect(page.locator('#count')).toHaveText('1');
});
```

Wait for the live connection before clicking; the first click can otherwise
land before the component has joined.

## Driving a component directly

Methods prefixed with `_` (`_mount`, `_render`) are internal and may change
between versions. If you call them in unit tests, pin the LiveTS version and
expect to update the tests on upgrade. `handleEvent(name, payload)` is public
and applies the same allowlist as the browser:

```ts
const c = new Counter();
await c._mount();               // internal
await c.handleEvent('increment', {});
assert.match(c._render(), />1</); // internal
```

## Common wrong guesses

| Wrong                                                   | Right                                      |
| ------------------------------------------------------- | ------------------------------------------ |
| `@testing-library/react`, `render(<Counter />)`         | `ComponentRenderer.renderToString(Counter)` |
| `Phoenix.LiveViewTest`, `live(conn, "/")`, `render_click` | not available; use Playwright for events |
| `import { ... } from '@magnusbag/livets-testing'`       | no such package in this version            |
| calling a method directly to "click" (`c.increment()`)  | `c.handleEvent('increment', payload)` checks the allowlist |
| leaving the server open after tests                     | `await server.close()`                      |
