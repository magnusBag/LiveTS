/**
 * HTTP side of the dev tools, mounted on the app's Hono instance only when
 * dev tools are on:
 *
 *   POST /_livets/mcp                      MCP (Streamable HTTP), for agents
 *   GET  /_livets/devtools.js              the in-page panel (lazy-loaded)
 *   GET  /_livets/devtools/api/components  panel data: component tree
 *   GET  /_livets/devtools/api/component/:id?sinceSeq=N
 *
 * Every route answers only local requests: the socket's peer must be a
 * loopback address (when the Node adapter exposes it), the Host header must
 * name localhost/127.0.0.1/[::1] (blocks DNS rebinding) and an Origin header,
 * if present, must be a loopback origin (blocks other sites in the browser).
 * POSTs must be `Content-Type: application/json`, which a cross-site form
 * cannot send without a CORS preflight that these routes never grant.
 */

import { readFileSync } from 'fs';
import type { Context, Hono } from 'hono';
import { DevtoolsError, type DevtoolsApi } from './api';
import { handleMcpMessage, mcpParseError } from './mcp';

export const DEVTOOLS_PREFIX = '/_livets';
export const MCP_PATH = `${DEVTOOLS_PREFIX}/mcp`;
export const DEVTOOLS_SCRIPT_PATH = `${DEVTOOLS_PREFIX}/devtools.js`;
const API_PATH = `${DEVTOOLS_PREFIX}/devtools/api`;

/** Keyboard shortcut that toggles the panel (KeyboardEvent.code + modifiers). */
export const DEVTOOLS_SHORTCUT = 'Alt+Shift+L';

export function registerDevtoolsRoutes(
  app: Hono,
  api: DevtoolsApi,
  serverVersion: string,
  options: { mcp?: boolean } = {}
): void {
  if (options.mcp !== false) registerMcpRoutes(app, api, serverVersion);
  registerPanelRoutes(app, api);
}

function registerMcpRoutes(app: Hono, api: DevtoolsApi, serverVersion: string): void {
  app.post(MCP_PATH, async c => {
    const denied = guard(c, true);
    if (denied) return denied;
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(mcpParseError(), 400);
    }
    const response = await handleMcpMessage(api, body, serverVersion);
    if (response === null) return c.body(null, 202);
    return c.json(response);
  });
  // No server-initiated stream and no sessions: GET/DELETE are not offered
  app.on(['GET', 'DELETE'], MCP_PATH, c => {
    const denied = guard(c, false);
    if (denied) return denied;
    c.header('Allow', 'POST');
    return c.json({ error: 'Use POST with a JSON-RPC body (MCP Streamable HTTP).' }, 405);
  });
}

/** The panel script and its JSON data endpoints. */
function registerPanelRoutes(app: Hono, api: DevtoolsApi): void {
  app.get(DEVTOOLS_SCRIPT_PATH, c => {
    const denied = guard(c, false);
    if (denied) return denied;
    c.header('Content-Type', 'application/javascript');
    c.header('Cache-Control', 'no-store');
    try {
      return c.body(loadPanelScript());
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return c.body(`console.error(${JSON.stringify(message)});`, 500);
    }
  });

  app.get(`${API_PATH}/components`, c =>
    answer(c, () =>
      api.listComponents({ includeUnmounted: c.req.query('includeUnmounted') === '1' })
    )
  );

  app.get(`${API_PATH}/component/:id`, c =>
    answer(c, () => {
      const componentId = c.req.param('id') ?? '';
      const since = Number(c.req.query('sinceSeq') ?? '0');
      const activity = api.getRecentActivity({
        componentId,
        sinceSeq: Number.isFinite(since) ? since : 0,
        limit: 200
      });
      let live: Record<string, unknown> = { mounted: false };
      try {
        live = { mounted: true, ...api.getComponentState({ componentId }) };
      } catch (e) {
        if (!(e instanceof DevtoolsError)) throw e;
      }
      return { ...live, ...activity };
    })
  );
}

async function answer(c: Context, fn: () => unknown): Promise<Response> {
  const denied = guard(c, c.req.method === 'POST');
  if (denied) return denied;
  c.header('Cache-Control', 'no-store');
  try {
    return c.json((await fn()) as object);
  } catch (e) {
    if (e instanceof DevtoolsError) return c.json({ error: e.message }, 400);
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
}

/** Returns a 403/415 response for a request that is not allowed, else undefined. */
function guard(c: Context, isPost: boolean): Response | undefined {
  const remote = remoteAddress(c);
  if (remote !== undefined && !isLoopbackAddress(remote)) {
    return deny(c, 'LiveTS dev tools only answer requests from this machine (loopback).');
  }
  const host = c.req.header('host');
  if (host !== undefined && !isLocalHostname(hostnameOf(host))) {
    return deny(
      c,
      `LiveTS dev tools refuse Host '${host.slice(0, 100)}'; use http://localhost:<port>.`
    );
  }
  const origin = c.req.header('origin');
  if (origin !== undefined) {
    let ok = false;
    try {
      ok = isLocalHostname(new URL(origin).hostname);
    } catch {
      ok = false;
    }
    if (!ok) return deny(c, 'LiveTS dev tools refuse cross-origin requests.');
  }
  if (isPost && !(c.req.header('content-type') ?? '').toLowerCase().includes('application/json')) {
    return c.json({ error: 'Content-Type must be application/json' }, 415);
  }
  return undefined;
}

function deny(c: Context, message: string): Response {
  return c.json({ error: message }, 403);
}

/** Peer address from @hono/node-server (`c.env.incoming`), if this adapter exposes one. */
function remoteAddress(c: Context): string | undefined {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  return env?.incoming?.socket?.remoteAddress;
}

export function isLoopbackAddress(address: string): boolean {
  const a = address.toLowerCase();
  return a === '::1' || a.startsWith('127.') || a.startsWith('::ffff:127.');
}

export function isLocalHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h === '::1' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)
  );
}

function hostnameOf(host: string): string {
  if (host.startsWith('[')) return host.slice(0, host.indexOf(']') + 1);
  const colon = host.lastIndexOf(':');
  return colon === -1 ? host : host.slice(0, colon);
}

let panelScript: string | undefined;
function loadPanelScript(): string {
  if (panelScript === undefined) {
    try {
      const path = require.resolve('@magnusbag/livets-client/dist/devtools.js');
      panelScript = readFileSync(path, 'utf-8');
    } catch {
      throw new Error(
        'LiveTS: could not load @magnusbag/livets-client/dist/devtools.js. ' +
          'Build the client (npm run build:client).'
      );
    }
  }
  return panelScript;
}

/**
 * Tiny inline script added to dev pages: a badge and the keyboard shortcut.
 * The panel itself (/_livets/devtools.js) is fetched on first use. The open
 * state is remembered per tab, so a full reload re-opens it.
 */
export function devtoolsLoaderScript(): string {
  const src = JSON.stringify(DEVTOOLS_SCRIPT_PATH);
  return `<script>(function(){var K='livets-devtools',pending=false;
function load(open){var d=window.__livetsDevtools;if(d){d.toggle(open);return}if(pending)return;pending=true;
var s=document.createElement('script');s.src=${src};s.onload=function(){window.__livetsDevtools&&window.__livetsDevtools.toggle(open)};document.head.appendChild(s)}
var b=document.createElement('button');b.type='button';b.id='livets-devtools-badge';b.textContent='LiveTS';
b.title='LiveTS DevTools (${DEVTOOLS_SHORTCUT})';b.setAttribute('aria-label','Toggle LiveTS DevTools');
b.style.cssText='position:fixed;right:10px;bottom:10px;z-index:2147483646;font:600 11px/1 ui-monospace,monospace;padding:5px 7px;border-radius:5px;border:1px solid #444;background:#15171b;color:#ddd;cursor:pointer;opacity:.7';
b.addEventListener('click',function(){load()});document.body.appendChild(b);
addEventListener('keydown',function(e){if(e.altKey&&e.shiftKey&&e.code==='KeyL'){e.preventDefault();load()}});
try{if(sessionStorage.getItem(K)==='open')load(true)}catch(e){}})();</script>`;
}
