/**
 * Development-only checks of rendered HTML: attributes from other frameworks
 * that LiveTS ignores (phx-click, @click, on:click, v-on:, hx-*, wire:,
 * x-on:), inline on* attributes that look like handler names, and ts-on:
 * bindings with an unknown event type, an unknown modifier or a handler
 * that is not allowlisted. The server runs it after each render in dev and
 * reports each finding once per component class and attribute.
 */

import { didYouMean, type ErrorReport } from './errors';

/** Event types the client delegates (see packages/client/src/connector.ts). */
export const TS_ON_EVENTS = ['click', 'input', 'change', 'submit'] as const;
/** Modifiers the client understands on ts-on: attributes. */
export const TS_ON_MODIFIERS = ['prevent', 'stop', 'once'] as const;

/** One problem found in a template, before the component is attached. */
export interface TemplateFinding {
  /** Dedupe key within a component class, e.g. `phx-click` or `ts-on:click=incremnt`. */
  key: string;
  report: Omit<ErrorReport, 'component' | 'componentId'>;
}

export interface TemplateCheckContext {
  component: string;
  /** Allowlisted handler names, or undefined when handleEvent is overridden (anything goes). */
  handlers?: readonly string[];
}

const SCRIPT_OR_STYLE = /<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const TAG =
  /<([a-zA-Z][\w:-]*)((?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*\/?>/g;
const ATTR = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
/** Cheap pre-check: skip the full scan when nothing could match. */
const MAYBE = /\s(?:phx-|hx-|wire:|v-on:|x-on:|on:|@|ts-on:|on[a-z]+\s*=)/i;

/** Phoenix attributes that have a LiveTS twin. */
const PHX_EQUIVALENTS: Record<string, string> = {
  'phx-click': 'ts-on:click="handler"',
  'phx-change': 'ts-on:change="handler" (or ts-on:input for every keystroke)',
  'phx-submit': 'ts-on:submit="handler"',
  'phx-hook': 'ts-hook="HookName"',
  'phx-update': 'ts-update="ignore"',
  'phx-disable-with': 'ts-disable-with="..."',
  'phx-debounce': 'ts-debounce="ms"',
  'phx-throttle': 'ts-throttle="ms"',
  'phx-value-': 'the handler payload (payload.target.value) or component state',
  'phx-link': 'ts-nav on the <a>'
};

/** Frameworks whose event attributes are `<prefix><event>`. */
const EVENT_PREFIXES: [prefix: string, framework: string][] = [
  ['v-on:', 'Vue'],
  ['x-on:', 'Alpine.js'],
  ['wire:', 'Livewire'],
  ['on:', 'Svelte'],
  ['@', 'Vue/Alpine.js']
];

/** Scans rendered HTML and returns what it finds (in document order, deduped by key). */
export function checkTemplate(html: string, ctx: TemplateCheckContext): TemplateFinding[] {
  if (!MAYBE.test(html)) return [];
  const findings = new Map<string, TemplateFinding>();
  const add = (finding: TemplateFinding) => {
    if (!findings.has(finding.key)) findings.set(finding.key, finding);
  };
  const source = html.replace(SCRIPT_OR_STYLE, '');
  for (const tag of source.matchAll(TAG)) {
    const attrs = tag[2];
    if (!attrs) continue;
    for (const attr of attrs.matchAll(ATTR)) {
      const name = attr[1]!;
      const value = attr[2] ?? attr[3] ?? attr[4];
      const finding = checkAttribute(name, value, ctx);
      if (finding) add(finding);
    }
  }
  return [...findings.values()];
}

function checkAttribute(
  name: string,
  value: string | undefined,
  ctx: TemplateCheckContext
): TemplateFinding | undefined {
  const lower = name.toLowerCase();
  const { component } = ctx;

  if (lower.startsWith('ts-on:')) return checkTsOn(name, value, ctx);

  if (lower.startsWith('phx-')) {
    const twin =
      PHX_EQUIVALENTS[lower] ??
      (lower.startsWith('phx-value-') ? PHX_EQUIVALENTS['phx-value-'] : undefined);
    return lookAlike(
      lower.startsWith('phx-value-') ? 'phx-value-*' : lower,
      name,
      'Phoenix LiveView',
      component,
      twin
    );
  }
  if (lower.startsWith('hx-')) {
    return lookAlike(
      'hx-*',
      name,
      'htmx',
      component,
      'ts-on:click / ts-on:submit with an @Event() handler that updates state (the server re-renders and patches)'
    );
  }
  for (const [prefix, framework] of EVENT_PREFIXES) {
    if (lower.startsWith(prefix) && lower.length > prefix.length) {
      const event = lower.slice(prefix.length).split('.')[0]!;
      return lookAlike(lower, name, framework, component, eventTwin(event, value));
    }
  }
  if (/^on[a-z]+$/i.test(name) && value !== undefined && !looksLikeInlineJs(value)) {
    const event = lower.slice(2);
    const twin = (TS_ON_EVENTS as readonly string[]).includes(event)
      ? `ts-on:${event}="${value}"`
      : `ts-on:click/input/change/submit="${value}"`;
    return {
      key: `${lower}=${value}`,
      report: {
        code: 'LTS0106',
        message: `${component} renders ${name}="${value}", which the browser runs as JavaScript, not as a LiveTS handler. Use ${twin}.`,
        attribute: name,
        fix: `Replace ${name}="${value}" with ${twin}.`
      }
    };
  }
  return undefined;
}

/** The LiveTS binding for another framework's `<prefix><event>="value"`. */
function eventTwin(event: string, value: string | undefined): string {
  if ((TS_ON_EVENTS as readonly string[]).includes(event)) {
    return `ts-on:${event}="${value ?? 'handler'}"`;
  }
  if (event === 'model') return 'value="${...}" with ts-on:input="handler"';
  return `ts-on:click/input/change/submit, or a client hook (ts-hook) for '${event}'`;
}

function lookAlike(
  key: string,
  name: string,
  framework: string,
  component: string,
  twin: string | undefined
): TemplateFinding {
  const instead = twin ? `Use ${twin} instead.` : 'LiveTS has no equivalent.';
  return {
    key,
    report: {
      code: 'LTS0102',
      message: `${component} renders ${name}, a ${framework} attribute that LiveTS ignores. ${instead}`,
      attribute: name,
      fix: twin
        ? `Replace ${name} with ${twin}.`
        : `Remove ${name}; see the README for what LiveTS supports (ts-on:, ts-hook, ts-nav, ts-loading, ts-upload).`
    }
  };
}

function checkTsOn(
  name: string,
  value: string | undefined,
  ctx: TemplateCheckContext
): TemplateFinding | undefined {
  const { component } = ctx;
  const [type = '', ...modifiers] = name.slice('ts-on:'.length).split('.');
  if (!(TS_ON_EVENTS as readonly string[]).includes(type)) {
    const guess = didYouMean(type, TS_ON_EVENTS);
    return {
      key: `ts-on:${type}`,
      report: {
        code: 'LTS0103',
        message: `${component} renders ${name}, but ts-on: does not handle '${type}' events; nothing will fire.`,
        attribute: name,
        options: TS_ON_EVENTS,
        optionsLabel: 'Supported ts-on: events',
        didYouMean: guess
      }
    };
  }
  for (const modifier of modifiers) {
    if (!(TS_ON_MODIFIERS as readonly string[]).includes(modifier)) {
      return {
        key: `ts-on:.${modifier}`,
        report: {
          code: 'LTS0104',
          message: `${component} renders ${name}, but '.${modifier}' is not a ts-on: modifier; it is ignored.`,
          attribute: name,
          options: TS_ON_MODIFIERS.map(m => `.${m}`),
          optionsLabel: 'Supported modifiers',
          didYouMean: (g => (g ? `.${g}` : undefined))(didYouMean(modifier, TS_ON_MODIFIERS))
        }
      };
    }
  }
  const handler = value?.trim() ?? '';
  if (ctx.handlers && !ctx.handlers.includes(handler)) {
    return {
      key: `${name}=${handler}`,
      report: {
        code: 'LTS0105',
        message: `${component} renders ${name}="${handler}", but ${component} has no allowlisted handler '${handler}'; the event will be ignored.`,
        attribute: name,
        event: handler,
        options: ctx.handlers,
        optionsLabel: `Valid handlers on ${component}`,
        didYouMean: didYouMean(handler, ctx.handlers)
      }
    };
  }
  return undefined;
}

/** True if an on* attribute value reads as a JavaScript statement rather than a bare name. */
function looksLikeInlineJs(value: string): boolean {
  const v = value.trim();
  if (v === '') return true;
  if (/^[A-Za-z_$][\w$]*$/.test(v)) return false; // bare identifier: `onclick="increment"`
  if (/=>|^function\b|^\[object /.test(v)) return false; // a function or object was interpolated
  return true;
}
