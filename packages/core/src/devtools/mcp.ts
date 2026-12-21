/**
 * Dev MCP server: the tool subset of the Model Context Protocol over the
 * Streamable HTTP transport, served at `/_livets/mcp` (see routes.ts).
 *
 * Deliberately dependency-free: a stateless JSON-RPC 2.0 handler for
 * `initialize`, `ping`, `tools/list` and `tools/call`. Every POST is answered
 * with a single `application/json` body (the transport allows this instead of
 * an SSE stream); GET (server-to-client stream) is answered 405, which the
 * spec allows for servers that never send unsolicited messages.
 */

import { DevtoolsError, type DevtoolsApi } from './api';

export const MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const LATEST_PROTOCOL_VERSION = MCP_PROTOCOL_VERSIONS[0]!;

const SERVER_INSTRUCTIONS =
  'Live introspection of a running LiveTS dev server. LiveTS components are ' +
  'TypeScript classes (extends LiveView) whose state lives on the server; the browser ' +
  'sends events (ts-on:click="name") over a WebSocket and gets HTML patches back. ' +
  'Typical loop: list_components (or list_routes, then open the route in a browser) -> ' +
  'get_component_state / get_component_html -> dispatch_event to reproduce a bug -> ' +
  'get_recent_activity / get_errors to see what the handler, render and diff did. ' +
  'Component ids accept a unique prefix of 4+ characters.';

interface ToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, unknown>;
  run(api: DevtoolsApi, args: Record<string, unknown>): unknown;
}

const componentIdProp = {
  type: 'string',
  description:
    'Component id from list_components (data-livets-id in the page); a unique prefix of 4+ characters works.'
};

const READ_ONLY = { readOnlyHint: true, openWorldHint: false };

export const MCP_TOOLS: ToolDef[] = [
  {
    name: 'list_components',
    title: 'List live components',
    description:
      'Lists the LiveTS components mounted on this dev server: id, class name, route, props, ' +
      'status (joined = a browser is connected; waiting-for-join = rendered but no WebSocket yet; ' +
      'unmounted), event and error counts, and the WebSocket connections with the components ' +
      'joined on each. Start here to find the componentId the other tools need. Nothing is ' +
      'listed until a browser (or an HTTP GET) has opened a page of the app.',
    inputSchema: {
      type: 'object',
      properties: {
        route: {
          type: 'string',
          description: 'Only components mounted on this route path, e.g. "/".'
        },
        includeUnmounted: {
          type: 'boolean',
          description:
            'Also list recently unmounted components still in the activity log (default false).'
        }
      },
      additionalProperties: false
    },
    annotations: READ_ONLY,
    run: (api, a) =>
      api.listComponents({
        route: optString(a, 'route'),
        includeUnmounted: optBool(a, 'includeUnmounted')
      })
  },
  {
    name: 'get_component_state',
    title: 'Get component state',
    description:
      "Returns a live component's current server-side state (this.state, JSON), its props, " +
      'class, route, and eventHandlers: the exact event names the component accepts from ' +
      'ts-on:<event>="name" attributes or dispatch_event. Use it to check what a handler changed.',
    inputSchema: {
      type: 'object',
      properties: { componentId: componentIdProp },
      required: ['componentId'],
      additionalProperties: false
    },
    annotations: READ_ONLY,
    run: (api, a) => api.getComponentState({ componentId: reqString(a, 'componentId') })
  },
  {
    name: 'get_component_html',
    title: 'Get component HTML',
    description:
      "Returns the component's last rendered HTML: exactly what the browser's DOM was patched " +
      'to, including the root element with data-livets-id. Use it to check markup and ' +
      'ts-on:* attributes without a browser.',
    inputSchema: {
      type: 'object',
      properties: { componentId: componentIdProp },
      required: ['componentId'],
      additionalProperties: false
    },
    annotations: READ_ONLY,
    run: (api, a) => api.getComponentHtml({ componentId: reqString(a, 'componentId') })
  },
  {
    name: 'get_recent_activity',
    title: 'Get recent activity',
    description:
      'Returns recent activity, oldest first: mount, join, event (name, payload, handlerMs, ' +
      'renderMs, diffMs, patchCount, patchBytes, patches), render (server-initiated: timers, ' +
      'pub/sub), push (hook events to the browser), navigate, upload, leave, unmount and error ' +
      'entries. Each entry has a seq; pass the last seq you saw as sinceSeq to get only newer ' +
      'entries. Without componentId, all components are merged.',
    inputSchema: {
      type: 'object',
      properties: {
        componentId: componentIdProp,
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 500,
          description: 'Newest N entries (default 50).'
        },
        sinceSeq: {
          type: 'integer',
          minimum: 0,
          description: 'Only entries with seq greater than this.'
        },
        kinds: {
          type: 'array',
          items: {
            type: 'string',
            enum: [
              'mount',
              'join',
              'event',
              'render',
              'upload',
              'push',
              'navigate',
              'leave',
              'unmount',
              'error'
            ]
          },
          description: 'Only these entry kinds.'
        }
      },
      additionalProperties: false
    },
    annotations: READ_ONLY,
    run: (api, a) =>
      api.getRecentActivity({
        componentId: optString(a, 'componentId'),
        limit: optNumber(a, 'limit'),
        sinceSeq: optNumber(a, 'sinceSeq'),
        kinds: optStringArray(a, 'kinds')
      })
  },
  {
    name: 'get_errors',
    title: 'Get errors',
    description:
      'Returns recent server-side errors, oldest first: exceptions thrown by event handlers, ' +
      'render(), mount(), timers, pub/sub handlers and uploads, plus rejected events (an event ' +
      'name the component does not declare; the message lists the valid handlers). Each has ' +
      'componentId, the step that failed (name), error, a short stack and seq. Check this after ' +
      'a change or when the UI does not update.',
    inputSchema: {
      type: 'object',
      properties: {
        componentId: componentIdProp,
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 500,
          description: 'Newest N errors (default 50).'
        },
        sinceSeq: {
          type: 'integer',
          minimum: 0,
          description: 'Only errors with seq greater than this.'
        }
      },
      additionalProperties: false
    },
    annotations: READ_ONLY,
    run: (api, a) =>
      api.getErrors({
        componentId: optString(a, 'componentId'),
        limit: optNumber(a, 'limit'),
        sinceSeq: optNumber(a, 'sinceSeq')
      })
  },
  {
    name: 'list_routes',
    title: 'List routes',
    description:
      'Lists the routes registered with server.registerComponent(path, Class): path, component ' +
      'class and page title. Open one in a browser (or GET it) to mount a component.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: READ_ONLY,
    run: api => api.listRoutes()
  },
  {
    name: 'dispatch_event',
    title: 'Dispatch event',
    description:
      'Sends an event to a live component exactly as the browser would (same queue, handler, ' +
      're-render and diff), then returns ok, the activity it caused (timings, patches, errors), ' +
      'the new state and the new HTML. If a browser has joined the component, it receives the ' +
      'patches too, so a human watching sees the change. For a DOM event give value (input ' +
      'value) and/or checked; for a hook-style event give payload (an object passed to the ' +
      'handler as-is). This changes server state: use it to reproduce and debug, not on data ' +
      'you care about.',
    inputSchema: {
      type: 'object',
      properties: {
        componentId: componentIdProp,
        event: {
          type: 'string',
          description: 'Handler name, one of eventHandlers from get_component_state.'
        },
        value: {
          type: 'string',
          description: 'event.target.value the handler sees (DOM-style event).'
        },
        checked: {
          type: 'boolean',
          description: 'event.target.checked the handler sees (DOM-style event).'
        },
        payload: {
          type: 'object',
          description: 'Raw payload object passed to the handler instead of the DOM-style one.'
        }
      },
      required: ['componentId', 'event'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    },
    run: (api, a) =>
      api.dispatchEvent({
        componentId: reqString(a, 'componentId'),
        event: reqString(a, 'event'),
        value: optString(a, 'value'),
        checked: optBool(a, 'checked'),
        payload: a.payload
      })
  }
];

type JsonRpcId = string | number | null;

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

/**
 * Handles one decoded JSON-RPC body (a message or a batch). Returns the
 * response(s), or null when there is nothing to answer (only notifications).
 */
export async function handleMcpMessage(
  api: DevtoolsApi,
  body: unknown,
  serverVersion: string
): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
  if (Array.isArray(body)) {
    if (body.length === 0) return rpcError(null, INVALID_REQUEST, 'Empty batch');
    const responses = (await Promise.all(body.map(m => handleOne(api, m, serverVersion)))).filter(
      (r): r is JsonRpcResponse => r !== null
    );
    return responses.length ? responses : null;
  }
  return handleOne(api, body, serverVersion);
}

/** Response for a body that is not valid JSON. */
export function mcpParseError(): JsonRpcResponse {
  return rpcError(null, PARSE_ERROR, 'Parse error: body must be JSON-RPC 2.0');
}

async function handleOne(
  api: DevtoolsApi,
  msg: unknown,
  serverVersion: string
): Promise<JsonRpcResponse | null> {
  if (!msg || typeof msg !== 'object' || (msg as { jsonrpc?: unknown }).jsonrpc !== '2.0') {
    return rpcError(null, INVALID_REQUEST, 'Invalid JSON-RPC 2.0 message');
  }
  const m = msg as { id?: unknown; method?: unknown; params?: unknown };
  const isRequest = 'id' in m && m.id !== undefined;
  if (typeof m.method !== 'string') {
    // A response from the client (we never send requests) or garbage: nothing to answer
    return isRequest && !('result' in m || 'error' in m)
      ? rpcError(toId(m.id), INVALID_REQUEST, 'Missing method')
      : null;
  }
  if (!isRequest) return null; // notifications (notifications/initialized, cancelled, ...)
  const id = toId(m.id);
  const params = (m.params && typeof m.params === 'object' ? m.params : {}) as Record<
    string,
    unknown
  >;

  switch (m.method) {
    case 'initialize': {
      const requested = params.protocolVersion;
      const protocolVersion =
        typeof requested === 'string' && MCP_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : LATEST_PROTOCOL_VERSION;
      return rpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: {
          name: 'livets-dev',
          title: 'LiveTS dev introspection',
          version: serverVersion
        },
        instructions: SERVER_INSTRUCTIONS
      });
    }
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, {
        tools: MCP_TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({
          name,
          title,
          description,
          inputSchema,
          annotations
        }))
      });
    case 'tools/call': {
      const name = params.name;
      const tool = MCP_TOOLS.find(t => t.name === name);
      if (!tool) {
        return rpcError(
          id,
          INVALID_PARAMS,
          `Unknown tool '${String(name)}'. Tools: ${MCP_TOOLS.map(t => t.name).join(', ')}`
        );
      }
      const args = (
        params.arguments && typeof params.arguments === 'object' ? params.arguments : {}
      ) as Record<string, unknown>;
      try {
        const result = await tool.run(api, args);
        return rpcResult(id, {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
        });
      } catch (e) {
        if (e instanceof DevtoolsError) {
          // Tool-level error: reported to the model so it can correct the call
          return rpcResult(id, { content: [{ type: 'text', text: e.message }], isError: true });
        }
        return rpcResult(id, {
          content: [
            {
              type: 'text',
              text: `Internal error in ${tool.name}: ${e instanceof Error ? e.message : String(e)}`
            }
          ],
          isError: true
        });
      }
    }
    default:
      return rpcError(id, METHOD_NOT_FOUND, `Method not found: ${m.method}`);
  }
}

function toId(id: unknown): JsonRpcId {
  return typeof id === 'string' || typeof id === 'number' ? id : null;
}

function rpcResult(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id: JsonRpcId, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

// ----- argument helpers (wrong types become DevtoolsErrors the model can fix) -----

function reqString(a: Record<string, unknown>, key: string): string {
  const v = a[key];
  if (typeof v !== 'string' || v === '') {
    throw new DevtoolsError(`Argument '${key}' is required and must be a non-empty string.`);
  }
  return v;
}

function optString(a: Record<string, unknown>, key: string): string | undefined {
  const v = a[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new DevtoolsError(`Argument '${key}' must be a string.`);
  return v;
}

function optBool(a: Record<string, unknown>, key: string): boolean | undefined {
  const v = a[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'boolean') throw new DevtoolsError(`Argument '${key}' must be a boolean.`);
  return v;
}

function optNumber(a: Record<string, unknown>, key: string): number | undefined {
  const v = a[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new DevtoolsError(`Argument '${key}' must be a number.`);
  }
  return v;
}

function optStringArray(a: Record<string, unknown>, key: string): string[] | undefined {
  const v = a[key];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.some(x => typeof x !== 'string')) {
    throw new DevtoolsError(`Argument '${key}' must be an array of strings.`);
  }
  return v as string[];
}
