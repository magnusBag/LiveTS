/**
 * `ts-on:` binding parsing, modifier matching and dispatch order.
 *
 * Kept free of connector state (and of `instanceof` DOM checks) so it can be
 * unit-tested with plain objects; see src/__tests__/bindings.test.ts.
 *
 *   ts-on:<event>[.<modifier>...]="handler"
 *
 * Modifiers:
 *   behaviour  prevent, stop, once, capture
 *   system     ctrl, shift, alt, meta   (that key must be held)
 *   exact      no system modifier other than the listed ones may be held
 *   key        anything else; keydown/keyup only. Matches `KeyboardEvent.key`
 *              case-insensitively (`.s`, `.enter`, `.f1`, `.pageup`) or via
 *              KEY_ALIASES (`.space`, `.up`, `.esc`). Several key filters on
 *              one binding match any of them.
 *
 * Dispatch (see `planDispatch`): for one DOM event, capture bindings on the
 * target's ancestors fire outermost first; then the bubble bindings of the
 * closest element (target upwards) that has a matching one. A binding with
 * `.stop` ends the dispatch: no LiveTS binding after it fires for that event.
 */

/** Matches ts-on:<type> with optional modifiers, e.g. ts-on:keydown.ctrl.enter */
export const EVENT_ATTR = /^ts-on:([a-z]+)((?:\.[a-z0-9]+)*)$/;

export interface Binding {
  attrName: string;
  handler: string;
  modifiers: Set<string>;
  /** Key filters (lower case); empty means any key. */
  keys: string[];
  /** System modifiers that must be held. */
  system: SystemModifier[];
}

export type SystemModifier = 'ctrl' | 'shift' | 'alt' | 'meta';

const SYSTEM_MODIFIERS: readonly SystemModifier[] = ['ctrl', 'shift', 'alt', 'meta'];

/** Modifiers that are not key filters. */
const NON_KEY_MODIFIERS = new Set<string>([
  'prevent',
  'stop',
  'once',
  'capture',
  'exact',
  ...SYSTEM_MODIFIERS
]);

/** Short names for keys whose `KeyboardEvent.key` is not simply the name. */
export const KEY_ALIASES: Record<string, string> = {
  esc: 'escape',
  space: ' ',
  spacebar: ' ',
  up: 'arrowup',
  down: 'arrowdown',
  left: 'arrowleft',
  right: 'arrowright',
  del: 'delete'
};

/** Event types whose bindings honour key filters. */
const KEY_EVENTS = new Set(['keydown', 'keyup']);

/** The parts of a DOM event the matcher reads. */
export interface EventLike {
  key?: string;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
}

/** The parts of a DOM element the dispatcher reads. */
export interface BindingHost {
  readonly attributes: ArrayLike<{ name: string; value: string }>;
  readonly parentElement: BindingHost | null;
}

export function parseBinding(attrName: string, handler: string): [string, Binding] | null {
  const match = EVENT_ATTR.exec(attrName);
  if (!match) return null;
  const modifiers = new Set(match[2]!.split('.').filter(Boolean));
  const keys: string[] = [];
  for (const m of modifiers) if (!NON_KEY_MODIFIERS.has(m)) keys.push(m);
  const system = SYSTEM_MODIFIERS.filter(m => modifiers.has(m));
  return [match[1]!, { attrName, handler, modifiers, keys, system }];
}

/** Every `ts-on:<type>` binding on one element, in attribute order. */
export function bindingsOn(el: BindingHost, type: string): Binding[] {
  const out: Binding[] = [];
  for (const attr of Array.from(el.attributes)) {
    const parsed = parseBinding(attr.name, attr.value);
    if (parsed && parsed[0] === type) out.push(parsed[1]);
  }
  return out;
}

function held(event: EventLike, m: SystemModifier): boolean {
  return event[`${m}Key` as const] === true;
}

/** Whether `event` passes the binding's key and system-modifier filters. */
export function bindingMatches(binding: Binding, type: string, event: EventLike): boolean {
  for (const m of binding.system) if (!held(event, m)) return false;
  if (binding.modifiers.has('exact')) {
    for (const m of SYSTEM_MODIFIERS)
      if (held(event, m) && !binding.system.includes(m)) return false;
  }
  if (binding.keys.length > 0 && KEY_EVENTS.has(type)) {
    const key = (event.key ?? '').toLowerCase();
    return binding.keys.some(k => (KEY_ALIASES[k] ?? k) === key);
  }
  return true;
}

export interface PlannedBinding<E extends BindingHost = BindingHost> {
  element: E;
  binding: Binding;
}

/**
 * The bindings one DOM event fires, in order. `targetOnly` limits the search
 * to the target itself (focus/blur, which don't bubble). Stops after the
 * first binding with `.stop`.
 */
export function planDispatch<E extends BindingHost>(
  target: E | null,
  type: string,
  event: EventLike,
  targetOnly = false
): PlannedBinding<E>[] {
  const path: E[] = [];
  for (let el: E | null = target; el; el = targetOnly ? null : (el.parentElement as E | null)) {
    path.push(el);
  }
  const matching = (el: E, capture: boolean) =>
    bindingsOn(el, type)
      .filter(b => b.modifiers.has('capture') === capture && bindingMatches(b, type, event))
      .map(binding => ({ element: el, binding }));

  const plan: PlannedBinding<E>[] = [];
  for (let i = path.length - 1; i >= 0; i--) plan.push(...matching(path[i]!, true));
  for (const el of path) {
    const bubble = matching(el, false);
    if (bubble.length > 0) {
      plan.push(...bubble);
      break;
    }
  }
  const stopAt = plan.findIndex(p => p.binding.modifiers.has('stop'));
  return stopAt === -1 ? plan : plan.slice(0, stopAt + 1);
}
