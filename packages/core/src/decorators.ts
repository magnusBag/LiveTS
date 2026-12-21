/**
 * Decorators for LiveTS components
 */

import { LiveTSError } from './errors';

/**
 * Registry of client-callable event handlers declared with `@Event`.
 * Keyed by the class prototype the decorator was applied to; maps the
 * client-facing event name to the method name on the component.
 */
const EVENT_REGISTRY = new WeakMap<object, Map<string, string>>();

function registerEvent(proto: object, eventName: string, methodName: string): void {
  let map = EVENT_REGISTRY.get(proto);
  if (!map) {
    map = new Map();
    EVENT_REGISTRY.set(proto, map);
  }
  map.set(eventName, methodName);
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
 * Every event name declared with `@Event` on `instance`'s class and its
 * superclasses (for error messages that list the valid handlers).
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

function assertValidEventName(name: string, what: string): void {
  if (typeof name !== 'string' || name.length === 0 || name.startsWith('_')) {
    throw new LiveTSError({
      code: 'LTS0018',
      message: `@Event: invalid ${what} '${String(name)}' (must be non-empty and not start with '_').`
    });
  }
}

/**
 * Marks a method as callable from the client.
 *
 * Only methods decorated with `@Event`, listed in a static `events` array, or
 * registered with `this.on()` can be invoked by `ts-on:*` attributes. Any other
 * method (including lifecycle and LiveView base-class methods) is rejected.
 *
 * @param eventName client-facing event name; defaults to the method name.
 *
 * Works with both `experimentalDecorators` (legacy) and standard (TC39) decorators.
 */
export function Event(eventName?: string): any {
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
        registerEvent(Object.getPrototypeOf(this), name, methodName);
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
    registerEvent(target, name, methodName);
  };
}
