/**
 * Decorators for LiveTS components
 */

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
        throw new Error('@Event can only decorate public instance methods');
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
      throw new Error('@Event can only decorate instance methods, not static methods');
    }
    const methodName = String(keyOrContext);
    const name = eventName ?? methodName;
    assertValidEventName(methodName, 'method name');
    assertValidEventName(name, 'event name');
    registerEvent(target, name, methodName);
  };
}

/**
 * Decorator for marking methods as lifecycle hooks
 */
export function Lifecycle(hook: 'mount' | 'updated' | 'unmount') {
  return function (target: any, propertyKey: string, _descriptor: PropertyDescriptor) {
    // Validate that the method name matches the hook
    if (propertyKey !== hook) {
      throw new Error(`Lifecycle decorator '${hook}' can only be used on method '${hook}'`);
    }
  };
}

/**
 * Decorator for component state properties
 */
export function State() {
  return function (target: any, propertyKey: string) {
    // Store state property metadata
    if (!target._stateProperties) {
      target._stateProperties = new Set();
    }
    target._stateProperties.add(propertyKey);
  };
}

/**
 * Decorator for computed properties
 */
export function Computed() {
  return function (target: any, propertyKey: string, _descriptor: PropertyDescriptor) {
    // Mark as computed property
    if (!target._computedProperties) {
      target._computedProperties = new Set();
    }
    target._computedProperties.add(propertyKey);
  };
}
