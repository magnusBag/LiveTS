/**
 * Type definitions for the LiveTS framework
 */

import type { Hono } from 'hono';

export interface LiveViewState {
  [key: string]: any;
}

export interface EventPayload {
  [key: string]: any;
}

export interface ComponentProps {
  [key: string]: any;
}

export type ComponentId = string;
export type ConnectionId = string;
export type EventName = string;

export interface ClientEvent {
  eventType: string;
  eventName: string;
  componentId: string;
  payload: EventPayload;
  target?: EventTarget;
}

export interface EventTarget {
  tagName: string;
  attributes: Record<string, string>;
  value?: string;
}

export interface LiveViewOptions {
  id?: string;
  props?: ComponentProps;
}

export interface ServerOptions {
  port?: number;
  host?: string;
  app: Hono;
  /** Port for the Rust WebSocket broker (default: port + 1). */
  wsPort?: number;
  /**
   * Public WebSocket URL clients should connect to, including the path
   * (e.g. `wss://example.com/livets-ws` behind a TLS proxy). When unset the
   * browser derives it from its own location and `wsPort`.
   */
  wsPublicUrl?: string;
  /**
   * Origins allowed to open WebSocket connections (e.g. `https://example.com`;
   * `'*'` allows any). Default: the HTTP server's own origin(s); when `host` is
   * a wildcard address or `wsPublicUrl` is set, any origin whose hostname
   * matches the request's Host header.
   */
  allowedOrigins?: string[];
  /**
   * Secret used to sign component join tokens (HMAC-SHA256). Defaults to a
   * random value generated at startup; set it explicitly when running several
   * server processes behind a load balancer without sticky sessions.
   */
  secret?: string | Buffer;
  /** Unmount components that no WebSocket joined within this time. Default 30000 ms. */
  joinTimeoutMs?: number;
  /**
   * When a connection closes, its components stay alive this long so a
   * reconnecting client can re-join them. 0 = unmount immediately. Default 10000 ms.
   */
  reconnectGraceMs?: number;
}

export interface RenderOptions {
  layout?: string;
  title?: string;
  meta?: Record<string, string>;
  scripts?: string[];
  styles?: string[];
}

export interface ComponentRouteConfig<T = any> {
  ComponentClass: new (props?: ComponentProps) => T;
  renderOptions?: RenderOptions;
}

export interface PubSubMessage {
  channel: string;
  data: any;
  timestamp: number;
}

export interface DomPatch {
  type:
    | 'ReplaceText'
    | 'UpdateText'
    | 'SetAttribute'
    | 'RemoveAttribute'
    | 'ReplaceInnerHtml'
    | 'ReplaceElement';
  selector: string;
  content?: string; // For ReplaceText
  text?: string; // For UpdateText
  attr?: string; // For SetAttribute/RemoveAttribute
  value?: string; // For SetAttribute
  html?: string; // For ReplaceInnerHtml
  element?: string; // For ReplaceElement
}

// Compact patch types removed - now generated directly by Rust core

export type EventHandler = (event: string, payload: EventPayload) => void | Promise<void>;
export type PubSubHandler = (data: any) => void | Promise<void>;

export interface LiveViewMetadata {
  componentId: string;
  connectionId?: string;
  mounted: boolean;
  subscriptions: Set<string>;
}
