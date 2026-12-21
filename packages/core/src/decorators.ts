/**
 * Decorators for LiveTS components
 */

import { resolveRateLimit, type RateLimitRule, type ResolvedRateLimit } from './rate-limit';

/**
 * Options for `@Event(options)` / `@Event(name, options)` and `this.on(name,
 * handler, options)`. Unknown keys are kept as given, so options added by
 * other features can sit alongside these.
 */
export interface EventOptions {
  /** Client-facing event name; defaults to the method name. */
  name?: string;
  /**
   * Limit how often clients may call this handler, e.g.
   * `{ max: 5, per: '1s' }`. Calls over the limit are dropped (the client's
   * loading state is cleared) and the client is told. `false` opts out of the
   * server-wide default (`rateLimit.event`).
   */
  rateLimit?: RateLimitRule | false;
  [option: string]: unknown;
}

/** EventOptions after validation (the rate limit resolved). */
export interface ResolvedEventOptions extends EventOptions {
  /** `false`: opted out; undefined: use the server default. */
  resolvedRateLimit?: ResolvedRateLimit | false;
}

interface RegisteredEvent {
  methodName: string;
  options?: ResolvedEventOptions;
}

/**
 * Registry of client-callable event handlers declared with `@Event`.
 * Keyed by the class prototype the decorator was applied to; maps the
 * client-facing event name to the method name on the component.
 */
const EVENT_REGISTRY = new WeakMap<object, Map<string, RegisteredEvent>>();

function registerEvent(
  proto: object,
  eventName: string,
  methodName: string,
  options?: ResolvedEventOptions
): void {
  let map = EVENT_REGISTRY.get(proto);
  if (!map) {
    map = new Map();
    EVENT_REGISTRY.set(proto, map);
  }
  map.set(eventName, { methodName, options });
}

/** Validates event options once, at declaration time (throws on bad input). */
export function resolveEventOptions(
  options: EventOptions | undefined
): ResolvedEventOptions | undefined {
  if (options === undefined) return undefined;
  if (!options || typeof options !== 'object') {
    throw new Error('@Event: options must be an object');
  }
  const resolved: ResolvedEventOptions = { ...options };
  if (options.rateLimit === false) {
    resolved.resolvedRateLimit = false;
  } else if (options.rateLimit !== undefined) {
    resolved.resolvedRateLimit = resolveRateLimit(options.rateLimit);
  }
  return resolved;
}

function findRegistered(instance: object, eventName: string): RegisteredEvent | undefined {
  let proto: object | null = Object.getPrototypeOf(instance);
  while (proto && proto !== Object.prototype) {
    const entry = EVENT_REGISTRY.get(proto)?.get(eventName);
    if (entry !== undefined) {
      return entry;
    }
    proto = Object.getPrototypeOf(proto);
  }
  return undefined;
}

/** Options given to `@Event` for `eventName` on `instance`'s class chain, if any. */
export function getDecoratedEventOptions(
  instance: object,
  eventName: string
): ResolvedEventOptions | undefined {
  return findRegistered(instance, eventName)?.options;
}

/**
 * Looks up the method name registered via `@Event` for `eventName`, walking the
 * prototype chain of `instance` so subclasses inherit decorated handlers.
 * Returns undefined if the event was not declared.
 */
export function getDecoratedEventMethod(instance: object, eventName: string): string | undefined {
  return findRegistered(instance, eventName)?.methodName;
}

function assertValidEventName(name: string, what: string): void {
  if (typeof name !== 'string' || name.length === 0 || name.startsWith('_')) {
    throw new Error(
      `@Event: invalid ${what} '${String(name)}' (must be non-empty and not start with '_')`
    );
  }
}

/**
 * Marks a method as callable from the client.
 *
 * Only methods decorated with `@Event`, listed in a static `events` array, or
 * registered with `this.on()` can be invoked by `ts-on:*` attributes. Any other
 * method (including lifecycle and LiveView base-class methods) is rejected.
 *
 * Forms: `@Event()`, `@Event('name')`, `@Event({ rateLimit: { max: 5, per: '1s' } })`,
 * `@Event('name', { ... })`.
 *
 * @param nameOrOptions client-facing event name (defaults to the method name),
 *   or EventOptions.
 *
 * Works with both `experimentalDecorators` (legacy) and standard (TC39) decorators.
 */
export function Event(nameOrOptions?: string | EventOptions, maybeOptions?: EventOptions): any {
  const rawOptions =
    typeof nameOrOptions === 'object' && nameOrOptions !== null ? nameOrOptions : maybeOptions;
  const eventName = typeof nameOrOptions === 'string' ? nameOrOptions : rawOptions?.name;
  const options = resolveEventOptions(rawOptions);
  return function (target: any, keyOrContext: any, _descriptor?: PropertyDescriptor): void {
    // Standard (TC39) decorator: (value, context)
    if (keyOrContext && typeof keyOrContext === 'object' && 'kind' in keyOrContext) {
      const context = keyOrContext as {
        kind: string;
        name: string | symbol;
        static?: boolean;
        private?: boolean;
        addInitializer(fn: (this: any) => void): void;
      };
      if (context.kind !== 'method' || context.static || context.private) {
        throw new Error('@Event can only decorate public instance methods');
      }
      const methodName = String(context.name);
      const name = eventName ?? methodName;
      assertValidEventName(methodName, 'method name');
      assertValidEventName(name, 'event name');
      context.addInitializer(function (this: any) {
        registerEvent(Object.getPrototypeOf(this), name, methodName, options);
      });
      return;
    }

    // Legacy (experimentalDecorators): (prototype, propertyKey, descriptor)
    if (typeof target === 'function') {
      throw new Error('@Event can only decorate instance methods, not static methods');
    }
    const methodName = String(keyOrContext);
    const name = eventName ?? methodName;
    assertValidEventName(methodName, 'method name');
    assertValidEventName(name, 'event name');
    registerEvent(target, name, methodName, options);
  };
}
