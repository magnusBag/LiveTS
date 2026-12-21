/**
 * The query layer both dev front ends use: MCP tools (agents) and the in-page
 * panel's JSON endpoints (humans). Combines the introspector's record with the
 * server's live maps through `IntrospectionSource`.
 */

import type { LiveView } from '../live-view';
import type { EventPayload } from '../types';
import { toJsonSafe, type ActivityEntry, type DevIntrospector } from './introspector';

/** Live state is returned, not stored, so it may be much larger than a recorded payload. */
const MAX_STATE_CHARS = 256 * 1024;

/** What the dev tools read from (and do to) a LiveTSServer. Internal. */
export interface IntrospectionSource {
  /** Live (mounted) component instances by id. */
  activeComponents(): ReadonlyMap<string, LiveView>;
  /** connectionId -> component ids joined on it. */
  connections(): ReadonlyMap<string, ReadonlySet<string>>;
  connectionOf(componentId: string): string | undefined;
  /** The HTML the client currently has (last render sent). */
  cachedHtml(componentId: string): string | undefined;
  /** Runs an event on the component's queue exactly like a browser event. */
  dispatch(componentId: string, eventName: string, payload: EventPayload): Promise<void>;
}

/** A bad request from a dev client; the message is written for the caller to act on. */
export class DevtoolsError extends Error {}

export interface ComponentSummary {
  componentId: string;
  className: string;
  route?: string;
  props: Record<string, unknown>;
  status: 'joined' | 'waiting-for-join' | 'unmounted';
  connectionId?: string;
  mountedAt: string;
  lastActivityAt: string;
  eventCount: number;
  errorCount: number;
}

export class DevtoolsApi {
  constructor(
    private readonly introspector: DevIntrospector,
    private readonly source: IntrospectionSource
  ) {}

  listComponents(args: { route?: string; includeUnmounted?: boolean } = {}): {
    components: ComponentSummary[];
    connections: { connectionId: string; componentIds: string[] }[];
  } {
    const live = this.source.activeComponents();
    const ids = new Set<string>(live.keys());
    if (args.includeUnmounted) {
      for (const id of this.introspector.componentIds()) ids.add(id);
    }
    const components: ComponentSummary[] = [];
    for (const id of ids) {
      const summary = this.summarize(id);
      if (args.route !== undefined && summary.route !== args.route) continue;
      components.push(summary);
    }
    components.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
    const connections = [...this.source.connections()].map(([connectionId, set]) => ({
      connectionId,
      componentIds: [...set]
    }));
    return { components, connections };
  }

  getComponentState(args: { componentId: string }): {
    componentId: string;
    className: string;
    route?: string;
    props: Record<string, unknown>;
    state: unknown;
    eventHandlers: string[];
  } {
    const component = this.requireLive(args.componentId);
    const id = component.getComponentId();
    const meta = this.introspector.getMeta(id);
    return {
      componentId: id,
      className: component.constructor.name,
      route: meta?.route,
      props: this.introspector.safe({ ...component.getProps() }) as Record<string, unknown>,
      state: toJsonSafe(component._inspectState(), MAX_STATE_CHARS),
      eventHandlers: component._listEventHandlers()
    };
  }

  getComponentHtml(args: { componentId: string }): { componentId: string; html: string } {
    const component = this.requireLive(args.componentId);
    const id = component.getComponentId();
    const html = this.source.cachedHtml(id) ?? component._render();
    return { componentId: id, html };
  }

  getRecentActivity(
    args: { componentId?: string; limit?: number; sinceSeq?: number; kinds?: string[] } = {}
  ): { lastSeq: number; activity: ActivityEntry[] } {
    const componentId =
      args.componentId !== undefined ? this.resolveId(args.componentId) : undefined;
    return {
      lastSeq: this.introspector.lastSeq,
      activity: this.introspector.activity({
        componentId,
        sinceSeq: args.sinceSeq,
        kinds: args.kinds,
        limit: clampLimit(args.limit, 50)
      })
    };
  }

  getErrors(args: { componentId?: string; limit?: number; sinceSeq?: number } = {}): {
    lastSeq: number;
    errors: ActivityEntry[];
  } {
    const componentId =
      args.componentId !== undefined ? this.resolveId(args.componentId) : undefined;
    return {
      lastSeq: this.introspector.lastSeq,
      errors: this.introspector.errorList({
        componentId,
        sinceSeq: args.sinceSeq,
        limit: clampLimit(args.limit, 50)
      })
    };
  }

  listRoutes(): { routes: { path: string; className: string; title?: string }[] } {
    return { routes: this.introspector.listRoutes() };
  }

  /**
   * Runs `event` on a live component as if the browser sent it. If a browser
   * has joined the component, the resulting patches are sent to it too.
   * `value`/`checked` build the payload a DOM event would carry; `payload`
   * (an object) is passed to the handler as-is instead.
   */
  async dispatchEvent(args: {
    componentId: string;
    event: string;
    payload?: unknown;
    value?: string;
    checked?: boolean;
  }): Promise<{
    componentId: string;
    ok: boolean;
    activity: ActivityEntry[];
    state: unknown;
    html: string;
  }> {
    const component = this.requireLive(args.componentId);
    const id = component.getComponentId();
    if (typeof args.event !== 'string' || args.event === '') {
      throw new DevtoolsError('`event` must be a non-empty string (a handler name).');
    }
    if (!component.canHandleEvent(args.event)) {
      throw new DevtoolsError(
        `${component.constructor.name} has no event handler '${args.event}'. ` +
          `Valid handlers: ${formatList(component._listEventHandlers())}. ` +
          'Declare one with @Event(), a static `events` list or this.on().'
      );
    }
    let payload: EventPayload;
    if (args.payload !== undefined && args.payload !== null) {
      if (typeof args.payload !== 'object' || Array.isArray(args.payload)) {
        throw new DevtoolsError('`payload` must be a JSON object.');
      }
      payload = args.payload as EventPayload;
    } else {
      payload = {
        type: args.event,
        target: {
          tagName: 'devtools',
          value: args.value ?? '',
          checked: args.checked ?? false,
          dataset: {}
        }
      };
    }
    const before = this.introspector.lastSeq;
    await this.source.dispatch(id, args.event, payload);
    const activity = this.introspector.activity({ componentId: id, sinceSeq: before });
    const ok = !activity.some(a => a.kind === 'error' || a.error !== undefined);
    const live = this.source.activeComponents().get(id);
    return {
      componentId: id,
      ok,
      activity,
      state: live ? toJsonSafe(live._inspectState(), MAX_STATE_CHARS) : null,
      html: (live && this.source.cachedHtml(id)) ?? ''
    };
  }

  // ----- helpers -----

  private summarize(id: string): ComponentSummary {
    const meta = this.introspector.getMeta(id);
    const live = this.source.activeComponents().get(id);
    const connectionId = this.source.connectionOf(id);
    const iso = (ms: number | undefined) => new Date(ms ?? Date.now()).toISOString();
    return {
      componentId: id,
      className: meta?.className ?? live?.constructor.name ?? 'unknown',
      route: meta?.route,
      props:
        meta?.props ??
        ((live ? this.introspector.safe({ ...live.getProps() }) : {}) as Record<string, unknown>),
      status: componentStatus(live !== undefined, connectionId !== undefined),
      connectionId,
      mountedAt: iso(meta?.mountedAt),
      lastActivityAt: iso(meta?.lastActivityAt),
      eventCount: meta?.eventCount ?? 0,
      errorCount: meta?.errorCount ?? 0
    };
  }

  private requireLive(componentId: unknown): LiveView {
    const id = this.resolveId(componentId);
    const component = this.source.activeComponents().get(id);
    if (!component) {
      throw new DevtoolsError(
        `Component ${id} is no longer mounted (its page was closed or navigated away). ` +
          `Use get_recent_activity with this componentId to see what it did, or ` +
          `list_components for live ones.`
      );
    }
    return component;
  }

  /**
   * Accepts a full id or a unique prefix (at least 4 characters) of a live
   * component or one the introspector still remembers.
   */
  private resolveId(componentId: unknown): string {
    if (typeof componentId !== 'string' || componentId === '') {
      throw new DevtoolsError('`componentId` must be a non-empty string (see list_components).');
    }
    const live = this.source.activeComponents();
    if (live.has(componentId)) return componentId;
    const known = new Set<string>(live.keys());
    for (const id of this.introspector.componentIds()) known.add(id);
    if (known.has(componentId)) return componentId;
    if (componentId.length >= 4) {
      const matches = [...known].filter(id => id.startsWith(componentId));
      if (matches.length === 1) return matches[0]!;
      if (matches.length > 1) {
        throw new DevtoolsError(
          `componentId prefix '${componentId}' matches ${matches.length} components: ` +
            `${formatList(matches)}. Use more characters.`
        );
      }
    }
    const liveList = [...live.values()].map(c => `${c.getComponentId()} (${c.constructor.name})`);
    throw new DevtoolsError(
      `Unknown componentId '${componentId.slice(0, 80)}'. ` +
        (liveList.length
          ? `Live components: ${formatList(liveList)}.`
          : 'No components are mounted; open a page of the app in a browser first (see list_routes).')
    );
  }
}

function componentStatus(live: boolean, joined: boolean): ComponentSummary['status'] {
  if (!live) return 'unmounted';
  return joined ? 'joined' : 'waiting-for-join';
}

function clampLimit(limit: unknown, fallback: number): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return fallback;
  return Math.max(1, Math.min(500, Math.floor(limit)));
}

function formatList(items: string[], max = 20): string {
  if (items.length === 0) return '(none)';
  const shown = items.slice(0, max).join(', ');
  return items.length > max ? `${shown}, ... (${items.length - max} more)` : shown;
}
