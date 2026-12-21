/**
 * LiveView base class - The foundation for all LiveTS components
 */

import { randomUUID } from 'crypto';
import { injectReactiveSelectorsSmart, escapeHtml } from './utils';
import { getDecoratedEventMethod } from './decorators';
import type {
  LiveViewState,
  EventPayload,
  ComponentProps,
  EventHandler,
  PubSubHandler,
  LiveViewMetadata,
  PubSubMessage,
  ComponentId
} from './types';

/**
 * Names that can never be invoked as client events, regardless of how they are
 * declared. Anything defined on LiveView.prototype (and Object.prototype) is
 * rejected as well, see isAllowedEventName().
 */
const RESERVED_EVENT_NAMES = new Set(['constructor', 'mount', 'render', 'updated', 'unmount']);

const MAX_EVENT_NAME_LENGTH = 128;

export abstract class LiveView {
  protected state: LiveViewState = {};
  protected readonly componentId: ComponentId;
  protected props: ComponentProps;
  protected metadata: LiveViewMetadata;
  protected eventHandlers: Map<string, EventHandler> = new Map();
  protected subscriptions: Map<string, PubSubHandler> = new Map();
  private joinToken?: string;

  constructor(props: ComponentProps = {}) {
    // Component IDs are always server-generated; never derived from props/query.
    this.componentId = randomUUID();
    this.props = props;
    this.metadata = {
      componentId: this.componentId,
      mounted: false,
      subscriptions: new Set()
    };
  }

  // ===== Abstract Methods (must be implemented by subclasses) =====

  /**
   * Called when the component is first mounted
   * Use this to initialize state and set up subscriptions
   */
  abstract mount(): void | Promise<void>;

  /**
   * Renders the component to an HTML string
   * This method is called whenever the component needs to re-render
   */
  abstract render(): string;

  // ===== Optional Lifecycle Methods =====

  /**
   * Called after the component state has been updated
   * Use this for side effects after state changes
   */
  updated?(): void | Promise<void>;

  /**
   * Called when the component is being unmounted
   * Use this to clean up subscriptions and resources
   */
  unmount?(): void | Promise<void>;

  // ===== State Management =====

  /**
   * Updates the component state and triggers a re-render
   */
  protected setState(updates: Partial<LiveViewState>): void {
    const previousState = { ...this.state };
    this.state = { ...this.state, ...updates };

    // Trigger re-render if mounted
    if (this.metadata.mounted) {
      this.scheduleRerender();
    }

    // Call updated lifecycle hook if it exists (only once mounted)
    if (this.metadata.mounted && this.updated) {
      Promise.resolve(this.updated()).catch(error => {
        console.error(`Error in updated lifecycle for component ${this.componentId}:`, error);
      });
    }
  }

  /**
   * Gets the current state (read-only)
   */
  protected getState(): Readonly<LiveViewState> {
    return Object.freeze({ ...this.state });
  }

  // ===== Event Handling =====

  /**
   * Handles events from the client.
   *
   * Only explicitly allowed handlers are invoked, in this order:
   *  1. handlers registered with `this.on(event, handler)`
   *  2. methods decorated with `@Event()` / `@Event('name')`
   *  3. methods listed in a static `events` array on the component class
   *     (`static events = ['increment', 'decrement']`)
   *
   * Event names starting with '_', lifecycle names (mount, render, updated,
   * unmount, constructor) and any LiveView base-class / Object.prototype member
   * are always rejected. Override this method only if you validate event names
   * yourself.
   */
  handleEvent(event: string, payload: EventPayload): void | Promise<void> {
    const invoke = this.resolveEventHandler(event);
    if (!invoke) {
      console.warn(
        `Rejected event '${String(event).slice(0, MAX_EVENT_NAME_LENGTH)}' on component ${this.componentId}: not a declared event handler`
      );
      return;
    }
    return invoke(payload);
  }

  /**
   * Returns true if `event` resolves to an allowed handler on this component.
   */
  canHandleEvent(event: string): boolean {
    return this.resolveEventHandler(event) !== undefined;
  }

  private resolveEventHandler(
    event: string
  ): ((payload: EventPayload) => void | Promise<void>) | undefined {
    if (!LiveView.isAllowedEventName(event)) {
      return undefined;
    }

    const handler = this.eventHandlers.get(event);
    if (handler) {
      return payload => handler(event, payload);
    }

    let methodName = getDecoratedEventMethod(this, event);
    if (methodName === undefined) {
      const staticEvents = (this.constructor as { events?: unknown }).events;
      if (Array.isArray(staticEvents) && staticEvents.includes(event)) {
        methodName = event;
      }
    }

    if (methodName === undefined || !LiveView.isAllowedEventName(methodName)) {
      return undefined;
    }

    const method = (this as any)[methodName];
    if (typeof method !== 'function') {
      return undefined;
    }
    return payload => method.call(this, payload);
  }

  private static isAllowedEventName(name: unknown): name is string {
    return (
      typeof name === 'string' &&
      name.length > 0 &&
      name.length <= MAX_EVENT_NAME_LENGTH &&
      !name.startsWith('_') &&
      !RESERVED_EVENT_NAMES.has(name) &&
      !(name in LiveView.prototype)
    );
  }

  /**
   * Registers an event handler
   */
  protected on(event: string, handler: EventHandler): void {
    this.eventHandlers.set(event, handler);
  }

  /**
   * Removes an event handler
   */
  protected off(event: string): void {
    this.eventHandlers.delete(event);
  }

  // ===== Pub/Sub Messaging =====

  /**
   * Subscribes to a pub/sub channel
   */
  protected subscribe(channel: string, handler: PubSubHandler): void {
    this.subscriptions.set(channel, handler);
    this.metadata.subscriptions.add(channel);

    // TODO: Register with the Rust core engine
    console.log(`Component ${this.componentId} subscribed to channel: ${channel}`);
  }

  /**
   * Unsubscribes from a pub/sub channel
   */
  protected unsubscribe(channel: string): void {
    this.subscriptions.delete(channel);
    this.metadata.subscriptions.delete(channel);

    // TODO: Unregister with the Rust core engine
    console.log(`Component ${this.componentId} unsubscribed from channel: ${channel}`);
  }

  /**
   * Broadcasts a message to a pub/sub channel
   */
  protected broadcast(channel: string, data: any): void {
    const message: PubSubMessage = {
      channel,
      data,
      timestamp: Date.now()
    };

    // TODO: Send through the Rust core engine
    console.log(`Component ${this.componentId} broadcasting to channel ${channel}:`, data);
  }

  /**
   * Handles incoming pub/sub messages
   */
  handlePubSubMessage(message: PubSubMessage): void {
    const handler = this.subscriptions.get(message.channel);
    if (handler) {
      Promise.resolve(handler(message.data)).catch(error => {
        console.error(
          `Error handling pub/sub message for channel ${message.channel} on component ${this.componentId}:`,
          error
        );
      });
    }
  }

  // ===== Component Lifecycle Management =====

  /**
   * Mounts the component (internal use)
   */
  async _mount(): Promise<void> {
    if (this.metadata.mounted) {
      return;
    }

    try {
      await Promise.resolve(this.mount());
      this.metadata.mounted = true;
    } catch (error) {
      console.error(`Error mounting component ${this.componentId}:`, error);
      throw error;
    }
  }

  /**
   * Unmounts the component (internal use)
   */
  async _unmount(): Promise<void> {
    if (!this.metadata.mounted) {
      return;
    }

    try {
      // Clean up subscriptions
      for (const channel of this.metadata.subscriptions) {
        this.unsubscribe(channel);
      }

      // Call unmount lifecycle hook if it exists
      if (this.unmount) {
        await Promise.resolve(this.unmount());
      }

      this.metadata.mounted = false;
    } catch (error) {
      console.error(`Error unmounting component ${this.componentId}:`, error);
      throw error;
    }
  }

  /**
   * Renders the component (internal use)
   */
  _render(): string {
    if (!this.metadata.mounted) {
      throw new Error(`Cannot render unmounted component ${this.componentId}`);
    }

    try {
      const html = this.render();
      // Inject reactive selectors before wrapping with component ID
      // Pass state keys to help identify reactive elements
      const stateKeys = Object.keys(this.state);
      const htmlWithSelectors = injectReactiveSelectorsSmart(html, this.componentId, stateKeys);
      return this.wrapWithComponentId(htmlWithSelectors);
    } catch (error) {
      console.error(`Error rendering component ${this.componentId}:`, error);
      throw error;
    }
  }

  // ===== Utility Methods =====

  /**
   * Gets the component ID
   */
  getComponentId(): ComponentId {
    return this.componentId;
  }

  /**
   * Gets the component props
   */
  getProps(): Readonly<ComponentProps> {
    return Object.freeze({ ...this.props });
  }

  /**
   * Checks if the component is mounted
   */
  isMounted(): boolean {
    return this.metadata.mounted;
  }

  /**
   * Sets the join token rendered on the component root (internal use, set by the server)
   */
  _setJoinToken(token: string): void {
    this.joinToken = token;
  }

  /**
   * Schedules a re-render (internal use)
   */
  private scheduleRerender(): void {
    // TODO: Communicate with the Rust core to trigger a re-render
    console.log(`Scheduling re-render for component ${this.componentId}`);
  }

  /**
   * Wraps the rendered HTML with component identification
   */
  private wrapWithComponentId(html: string): string {
    // Add data attributes to identify this component (values are always escaped)
    let attrs = ` data-livets-id="${escapeHtml(this.componentId)}"`;
    if (this.joinToken) {
      attrs += ` data-livets-token="${escapeHtml(this.joinToken)}"`;
    }

    // Handle leading whitespace by finding the first tag
    const rootTag = /^(\s*)<(\w+)([^>]*)>/;
    if (!rootTag.test(html)) {
      return `<div${attrs}>${html}</div>`;
    }
    // Function replacer so '$' sequences in values are never interpreted
    return html.replace(rootTag, (_m, ws, tag, rest: string) =>
      rest.endsWith('/')
        ? `${ws}<${tag}${rest.slice(0, -1)}${attrs} />`
        : `${ws}<${tag}${rest}${attrs}>`
    );
  }
}
