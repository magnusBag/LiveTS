/**
 * Decorators for LiveTS components
 */

import { registerMethodEffects, validateEffects } from './effects';
import { isStandardSchema, type InferOutput, type StandardSchemaV1 } from './checks';
import { LiveTSError } from './errors';
import { resolveRateLimit, type RateLimitRule, type ResolvedRateLimit } from './rate-limit';

/**
 * Registry of client-callable event handlers declared with `@Event`.
 * Keyed by the class prototype the decorator was applied to; maps the
 * client-facing event name to the method name on the component.
 */
const EVENT_REGISTRY = new WeakMap<object, Map<string, string>>();

/** Payload schemas declared with `@Event({ payload })`, by prototype and event name. */
const PAYLOAD_REGISTRY = new WeakMap<object, Map<string, StandardSchemaV1>>();

/** Resolved options (rate limit) declared with `@Event({ ... })`, by prototype and event name. */
const OPTIONS_REGISTRY = new WeakMap<object, Map<string, ResolvedEventOptions>>();

function registerEvent(
  proto: object,
  eventName: string,
  methodName: string,
  payload?: StandardSchemaV1,
  options?: ResolvedEventOptions
): void {
  let map = EVENT_REGISTRY.get(proto);
  if (!map) {
    map = new Map();
    EVENT_REGISTRY.set(proto, map);
  }
  map.set(eventName, methodName);
  if (payload) {
    let schemas = PAYLOAD_REGISTRY.get(proto);
    if (!schemas) {
      schemas = new Map();
      PAYLOAD_REGISTRY.set(proto, schemas);
    }
    schemas.set(eventName, payload);
  }
  if (options) {
    let registered = OPTIONS_REGISTRY.get(proto);
    if (!registered) {
      registered = new Map();
      OPTIONS_REGISTRY.set(proto, registered);
    }
    registered.set(eventName, options);
  }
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

/**
 * Options given to `@Event` for the client-facing `eventName` on `instance`'s
 * class chain (the nearest declaration wins), if any.
 */
export function getDecoratedEventOptions(
  instance: object,
  eventName: string
): ResolvedEventOptions | undefined {
  let proto: object | null = Object.getPrototypeOf(instance);
  while (proto && proto !== Object.prototype) {
    if (EVENT_REGISTRY.get(proto)?.has(eventName)) {
      return OPTIONS_REGISTRY.get(proto)?.get(eventName);
    }
    proto = Object.getPrototypeOf(proto);
  }
  return undefined;
}

/**
 * The payload schema declared with `@Event({ payload })` for the client-facing
 * `eventName`, walking the prototype chain (the nearest declaration wins).
 */
export function getDecoratedPayloadSchema(
  instance: object,
  eventName: string
): StandardSchemaV1 | undefined {
  let proto: object | null = Object.getPrototypeOf(instance);
  while (proto && proto !== Object.prototype) {
    if (EVENT_REGISTRY.get(proto)?.has(eventName)) {
      return PAYLOAD_REGISTRY.get(proto)?.get(eventName);
    }
    proto = Object.getPrototypeOf(proto);
  }
  return undefined;
}

/**
 * Client-facing event names declared with `@Event` on `instance`'s class chain
 * (also used by error messages that list the valid handlers).
 */
export function getDecoratedEventNames(instance: object): string[] {
  const names = new Set<string>();
  let proto: object | null = Object.getPrototypeOf(instance);
  while (proto && proto !== Object.prototype) {
    for (const name of EVENT_REGISTRY.get(proto)?.keys() ?? []) names.add(name);
    proto = Object.getPrototypeOf(proto);
  }
  return [...names];
}

/**
 * Looks up the method name registered via `@Event` for `eventName`, walking the
 * prototype chain of `instance` so subclasses inherit decorated handlers.
 * Returns undefined if the event was not declared.
 */
export function getDecoratedEventMethod(instance: object, eventName: string): string | undefined {
  let proto: object | null = Object.getPrototypeOf(instance);
  while (proto && proto !== Object.prototype) {
    const methodName = EVENT_REGISTRY.get(proto)?.get(eventName);
    if (methodName !== undefined) {
      return methodName;
    }
    proto = Object.getPrototypeOf(proto);
  }
  return undefined;
}

/**
 * The client-facing event name `@Event` registered for `methodName` (the
 * method name itself, or the `@Event('alias')` alias), walking the prototype
 * chain. Returns undefined if the method is not decorated.
 */
export function getDecoratedEventName(instance: object, methodName: string): string | undefined {
  let proto: object | null = Object.getPrototypeOf(instance);
  while (proto && proto !== Object.prototype) {
    const map = EVENT_REGISTRY.get(proto);
    if (map) {
      for (const [eventName, method] of map) {
        if (method === methodName) return eventName;
      }
    }
    proto = Object.getPrototypeOf(proto);
  }
  return undefined;
}

/** Method names decorated with `@Event` on `instance`'s class chain (for error messages). */
export function getDecoratedEventMethods(instance: object): string[] {
  const methods = new Set<string>();
  let proto: object | null = Object.getPrototypeOf(instance);
  while (proto && proto !== Object.prototype) {
    for (const method of EVENT_REGISTRY.get(proto)?.values() ?? []) methods.add(method);
    proto = Object.getPrototypeOf(proto);
  }
  return [...methods];
}

function assertValidEventName(name: string, what: string): void {
  if (
    typeof name !== 'string' ||
    name.length === 0 ||
    name.startsWith('_') ||
    name.startsWith('@')
  ) {
    throw new LiveTSError({
      code: 'LTS0018',
      message: `@Event: invalid ${what} '${String(name)}' (must be non-empty and not start with '_' or '@').`
    });
  }
}

/** Options of `@Event({ ... })`. */
export interface EventOptions<S extends StandardSchemaV1 = StandardSchemaV1> {
  /** Client-facing event name; defaults to the method name. */
  name?: string;
  /**
   * Effects the handler may use, added to the component's `static effects`
   * (see docs/design/effects.md): `['db:todos.write', 'net:api.example.com']`.
   */
  effects?: readonly string[];
  /**
   * Schema the payload must match (any Standard Schema: zod, valibot,
   * arktype, ...). Checked before the handler runs, in every environment; the
   * handler receives the schema's output. A payload that does not match is
   * rejected with a LiveTSCheckError and the handler does not run.
   */
  payload?: S;
  /**
   * Limit how often clients may call this handler, e.g.
   * `{ max: 5, per: '1s' }`. Calls over the limit are dropped (the client's
   * loading state is cleared) and the client is told. `false` opts out of the
   * server-wide default (`rateLimit.event`).
   */
  rateLimit?: RateLimitRule | false;
}

/** EventOptions after validation (the rate limit resolved). */
export interface ResolvedEventOptions extends EventOptions {
  /** `false`: opted out; undefined: use the server default. */
  resolvedRateLimit?: ResolvedRateLimit | false;
}

/** A handler whose payload parameter accepts what schema `S` produces. */
export type PayloadHandler<S extends StandardSchemaV1> = (
  payload: InferOutput<S>
) => void | Promise<void>;

/**
 * The decorator `@Event({ payload })` returns. Its parameter types make a
 * handler whose payload parameter does not accept the schema's output a
 * compile error (legacy and TC39 decorators).
 */
export interface PayloadEventDecorator<S extends StandardSchemaV1> {
  (
    target: object,
    propertyKey: string | symbol,
    // Only `value` is checked, so a handler that ignores the payload still fits
    descriptor: { value?: PayloadHandler<S> }
  ): void;
  (value: PayloadHandler<S>, context: ClassMethodDecoratorContext): void;
}

/**
 * Marks a method as callable from the client. This is the one way to declare
 * an event handler; bind it in a template with `this.handler`:
 *
 * ```ts
 * @Event() increment() { ... }
 * @Event({ effects: ['db:todos.write'] }) async save() { ... }
 * render() { return html`<button ts-on:click=${this.handler('increment')}>+</button>`; }
 * ```
 *
 * Only decorated methods can be invoked by `ts-on:*` attributes or client
 * hooks' `pushEvent`. Any other method (including lifecycle and LiveView
 * base-class methods) is rejected. (The older static `events` array and
 * `this.on()` still work but are deprecated.)
 *
 * Give the payload a schema to validate it at the boundary and type the
 * handler from it:
 *
 * ```ts
 * const SetStep = z.object({ target: z.object({ value: z.coerce.number().int().min(1) }) });
 * @Event({ payload: SetStep }) setStep(e: InferOutput<typeof SetStep>) { ... }
 * ```
 *
 * @param nameOrOptions client-facing event name (defaults to the method
 *   name), or `{ name?, effects?, payload? }`.
 * @param options `{ effects?, payload? }` when the first argument is a name.
 *
 * Works with both `experimentalDecorators` (legacy) and standard (TC39) decorators.
 */
export function Event<S extends StandardSchemaV1>(
  options: EventOptions<S> & { payload: S }
): PayloadEventDecorator<S>;
export function Event<S extends StandardSchemaV1>(
  eventName: string,
  options: EventOptions<S> & { payload: S }
): PayloadEventDecorator<S>;
export function Event(nameOrOptions?: string | EventOptions, options?: EventOptions): any;
export function Event(nameOrOptions?: string | EventOptions, options?: EventOptions): any {
  const opts: EventOptions =
    typeof nameOrOptions === 'object' && nameOrOptions !== null
      ? nameOrOptions
      : { ...options, name: nameOrOptions ?? options?.name };
  const eventName = opts.name;
  const effects =
    opts.effects === undefined ? undefined : validateEffects(opts.effects, `@Event effects`);
  const payload = opts.payload;
  if ('payload' in opts && !isStandardSchema(payload)) {
    throw new Error(
      '@Event({ payload }): payload must be a Standard Schema (zod, valibot, arktype, ...); ' +
        `got ${payload === null ? 'null' : typeof payload}`
    );
  }
  const resolved = opts.rateLimit === undefined ? undefined : resolveEventOptions(opts);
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
        throw new LiveTSError({
          code: 'LTS0018',
          message: `@Event can only decorate public instance methods, not '${String(context.name)}'.`
        });
      }
      const methodName = String(context.name);
      const name = eventName ?? methodName;
      assertValidEventName(methodName, 'method name');
      assertValidEventName(name, 'event name');
      context.addInitializer(function (this: any) {
        registerEvent(Object.getPrototypeOf(this), name, methodName, payload, resolved);
        if (effects) registerMethodEffects(Object.getPrototypeOf(this), methodName, effects);
      });
      return;
    }

    // Legacy (experimentalDecorators): (prototype, propertyKey, descriptor)
    if (typeof target === 'function') {
      throw new LiveTSError({
        code: 'LTS0018',
        message: `@Event can only decorate instance methods, not static method '${String(keyOrContext)}'.`
      });
    }
    const methodName = String(keyOrContext);
    const name = eventName ?? methodName;
    assertValidEventName(methodName, 'method name');
    assertValidEventName(name, 'event name');
    registerEvent(target, name, methodName, payload, resolved);
    if (effects) registerMethodEffects(target, methodName, effects);
  };
}

/**
 * Declares the effects of a lifecycle method that is not an event handler:
 * `mount`, `unmount` or `handleUpload` (see docs/design/effects.md).
 *
 * ```ts
 * @Effects(['db:todos.read', 'timer'])
 * async mount() { ... }
 * ```
 *
 * Event handlers declare theirs with `@Event({ effects })`.
 */
export function Effects(effects: readonly string[]): any {
  const validated = validateEffects(effects, '@Effects');
  return function (target: any, keyOrContext: any): void {
    if (keyOrContext && typeof keyOrContext === 'object' && 'kind' in keyOrContext) {
      const context = keyOrContext as {
        kind: string;
        name: string | symbol;
        static?: boolean;
        addInitializer(fn: (this: any) => void): void;
      };
      if (context.kind !== 'method' || context.static) {
        throw new Error('@Effects can only decorate instance methods');
      }
      const methodName = String(context.name);
      context.addInitializer(function (this: any) {
        registerMethodEffects(Object.getPrototypeOf(this), methodName, validated);
      });
      return;
    }
    if (typeof target === 'function') {
      throw new Error('@Effects can only decorate instance methods, not static methods');
    }
    registerMethodEffects(target, String(keyOrContext), validated);
  };
}
