/**
 * LiveTS template rules: diagnostics, completions and definitions for `ts-*`
 * attributes in `html` tagged templates.
 *
 * Everything works on one parsed source file (no type checker, no editor
 * API), so the TypeScript language service plugin (plugin.ts) and a future
 * `livets check` CLI can share it. The plugin maps the plain results here to
 * tsserver types.
 *
 * Codes (numbered like the `livets check` branch, so both can converge):
 *   LIVETS001  ts-on handler names no allowlisted handler (did you mean ...)
 *   LIVETS002  ts-on handler names a method that is not allowlisted
 *   LIVETS004  ts-on handler is empty or starts with '_' (always refused)
 *   LIVETS005  ts-on event type the connector never sends
 *   LIVETS007  unknown ts-on modifier (ignored by the connector)
 *   LIVETS008  unknown ts-* attribute
 *   LIVETS009  invalid value for a ts-* attribute
 */

import type * as TS from 'typescript';
import { analyzeComponent, enclosingClass, handlerMethods, type ComponentInfo } from './component';
import {
  PLACEHOLDER,
  expressionAt,
  findHtmlTemplates,
  scanTags,
  toOffset,
  toPos,
  type Attr,
  type HtmlTemplate,
  type Tag
} from './template';

export { analyzeComponent, type ComponentInfo, type HandlerInfo } from './component';
export { findHtmlTemplates, scanTags, type HtmlTemplate } from './template';

/** Event types the browser connector listens for (packages/client DELEGATED_EVENTS). */
export const DEFAULT_EVENTS = ['click', 'input', 'change', 'submit'];
/** ts-on modifiers the connector understands. */
export const DEFAULT_MODIFIERS = ['prevent', 'stop', 'once'];

export interface RuleOptions {
  /** Event types to accept after `ts-on:` (default DEFAULT_EVENTS). */
  events?: string[];
  /** Modifiers to accept (default DEFAULT_MODIFIERS). */
  modifiers?: string[];
}

export interface AttributeSpec {
  name: string;
  description: string;
  /** Snippet inserted on completion (VS Code snippet syntax). */
  snippet: string;
  /** Checks the value; returns a problem, or undefined if it is fine. */
  checkValue?: (value: string | undefined) => string | undefined;
}

const positiveInt = (attr: string) => (value: string | undefined) =>
  value !== undefined && /^\d+$/.test(value.trim())
    ? undefined
    : `${attr} needs a number of milliseconds, like ${attr}="300"`;

const nonEmpty = (attr: string, example: string) => (value: string | undefined) =>
  value && value.trim() ? undefined : `${attr} needs a value, like ${attr}="${example}"`;

/** `ts-*` attributes other than `ts-on:<event>`, as read by the connector and the differ. */
export const ATTRIBUTES: AttributeSpec[] = [
  {
    name: 'ts-key',
    description:
      'Stable identity for the differ, so a list item keeps its DOM node across renders.',
    snippet: 'ts-key="${1}"'
  },
  {
    name: 'ts-nav',
    description: 'Follow this link over the open socket instead of a full page load.',
    snippet: 'ts-nav'
  },
  {
    name: 'ts-debounce',
    description: 'For ts-on:input: send one event after the user stops typing for this many ms.',
    snippet: 'ts-debounce="${1:300}"',
    checkValue: positiveInt('ts-debounce')
  },
  {
    name: 'ts-throttle',
    description: 'For ts-on:input: send at most one event per this many ms.',
    snippet: 'ts-throttle="${1:300}"',
    checkValue: positiveInt('ts-throttle')
  },
  {
    name: 'ts-disable-with',
    description: 'Disable the element and show this text while its event is in flight.',
    snippet: 'ts-disable-with="${1:Saving…}"'
  },
  {
    name: 'ts-update',
    description: 'ts-update="ignore": the differ never patches this element\'s children.',
    snippet: 'ts-update="ignore"',
    checkValue: value =>
      value === 'ignore' ? undefined : 'ts-update only accepts "ignore": ts-update="ignore"'
  },
  {
    name: 'ts-hook',
    description: 'Attach the client hook window.LiveTS.hooks[Name] to this element.',
    snippet: 'ts-hook="${1:Name}"',
    checkValue: nonEmpty('ts-hook', 'Chart')
  },
  {
    name: 'ts-upload',
    description: 'On <input type="file">: upload the selected files to allowUpload(name).',
    snippet: 'ts-upload="${1:name}"',
    checkValue: nonEmpty('ts-upload', 'avatar')
  }
];

const MODIFIER_DOCS: Record<string, string> = {
  prevent: 'Call preventDefault() (submit always does).',
  stop: 'Stop the event from propagating.',
  once: 'Fire once, then remove the binding.'
};

export const CODES = {
  unknownHandler: 'LIVETS001',
  notAllowlisted: 'LIVETS002',
  invalidHandlerName: 'LIVETS004',
  unknownEvent: 'LIVETS005',
  unknownModifier: 'LIVETS007',
  unknownAttribute: 'LIVETS008',
  invalidValue: 'LIVETS009'
} as const;

export type IssueCode = (typeof CODES)[keyof typeof CODES];

export interface Issue {
  code: IssueCode;
  severity: 'error' | 'warning';
  message: string;
  /** File position and length of the text the issue is about. */
  start: number;
  length: number;
  /** Replacement that fixes it, when there is an obvious one. */
  suggestion?: string;
}

export interface Span {
  start: number;
  length: number;
}

export type CompletionKind = 'attribute' | 'event' | 'modifier' | 'handler' | 'value';

export interface Completion {
  name: string;
  kind: CompletionKind;
  detail?: string;
  /** VS Code snippet text, when it differs from `name`. */
  snippet?: string;
}

export interface CompletionResult {
  entries: Completion[];
  /** Text the chosen entry replaces. */
  replacementSpan: Span;
}

export interface DefinitionResult {
  /** The handler name the definition was asked for. */
  textSpan: Span;
  name: string;
  /** Declaration in the same file. */
  target: Span;
  containerName: string;
}

// ---------------------------------------------------------------------------
// Shared helpers

interface Vocabulary {
  events: string[];
  modifiers: string[];
}

function vocabulary(options: RuleOptions | undefined): Vocabulary {
  return {
    events: options?.events ?? DEFAULT_EVENTS,
    modifiers: options?.modifiers ?? DEFAULT_MODIFIERS
  };
}

export function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0] as number;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j] as number;
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      prev[j] = Math.min(up + 1, (prev[j - 1] as number) + 1, diag + cost);
      diag = up;
    }
  }
  return prev[b.length] as number;
}

/** The closest candidate, if it is close enough to be a likely typo. */
export function didYouMean(name: string, candidates: Iterable<string>): string | undefined {
  let best: string | undefined;
  let bestDistance = Infinity;
  for (const candidate of candidates) {
    const d = candidate.toLowerCase() === name.toLowerCase() ? 0.5 : editDistance(name, candidate);
    if (d < bestDistance) {
      best = candidate;
      bestDistance = d;
    }
  }
  const limit = Math.max(2, Math.floor(name.length / 3));
  return bestDistance <= limit ? best : undefined;
}

/** Template plus its tags and component, computed once per template. */
interface Context {
  tpl: HtmlTemplate;
  tags: Tag[];
  component?: ComponentInfo;
}

function contexts(ts: typeof TS, sf: TS.SourceFile): Context[] {
  const components = new Map<TS.ClassLikeDeclaration, ComponentInfo>();
  return findHtmlTemplates(ts, sf).map(tpl => {
    const cls = enclosingClass(ts, tpl.node);
    let component: ComponentInfo | undefined;
    if (cls) {
      component = components.get(cls) ?? analyzeComponent(ts, sf, cls);
      components.set(cls, component);
    }
    return {
      tpl,
      tags: scanTags(tpl.text),
      component: component?.isLiveView ? component : undefined
    };
  });
}

/** `this.handler('name')` → the string literal. */
function handlerCallLiteral(
  ts: typeof TS,
  expr: TS.Expression | undefined
): TS.StringLiteralLike | undefined {
  if (!expr || !ts.isCallExpression(expr)) return undefined;
  const callee = expr.expression;
  if (
    !ts.isPropertyAccessExpression(callee) ||
    callee.name.text !== 'handler' ||
    callee.expression.kind !== ts.SyntaxKind.ThisKeyword
  ) {
    return undefined;
  }
  const arg = expr.arguments[0];
  return arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))
    ? arg
    : undefined;
}

/** The value expression when a ts-on value is exactly one `${...}`. */
function valueExpression(tpl: HtmlTemplate, attr: Attr): TS.Expression | undefined {
  return attr.value?.text === PLACEHOLDER ? expressionAt(tpl, attr.value.start) : undefined;
}

function parseOn(name: string): { event: string; modifiers: string[] } | undefined {
  if (name !== 'ts-on' && !name.startsWith('ts-on:')) return undefined;
  const [event = '', ...modifiers] = name.slice('ts-on:'.length).split('.');
  return { event, modifiers };
}

function allAttributeNames(vocab: Vocabulary): string[] {
  return [...vocab.events.map(e => `ts-on:${e}`), ...ATTRIBUTES.map(a => a.name)];
}

// ---------------------------------------------------------------------------
// Diagnostics

class IssueCollector {
  readonly issues: Issue[] = [];
  constructor(
    private readonly ts: typeof TS,
    private readonly sf: TS.SourceFile,
    private readonly ctx: Context,
    private readonly vocab: Vocabulary
  ) {}

  private add(issue: Omit<Issue, 'start' | 'length'>, from: number, to: number): void {
    const start = toPos(this.ctx.tpl, from);
    this.issues.push({ ...issue, start, length: Math.max(0, toPos(this.ctx.tpl, to) - start) });
  }

  checkAttr(attr: Attr): void {
    if (!attr.name.startsWith('ts-') || attr.name.includes(PLACEHOLDER)) return;
    const on = parseOn(attr.name);
    if (on) {
      this.checkOn(attr, on);
      return;
    }
    const spec = ATTRIBUTES.find(a => a.name === attr.name);
    if (!spec) {
      const suggestion = didYouMean(attr.name, allAttributeNames(this.vocab));
      const hint = suggestion ? `. Did you mean '${suggestion}'?` : '';
      this.add(
        {
          code: CODES.unknownAttribute,
          severity: 'error',
          message: `Unknown LiveTS attribute '${attr.name}'${hint}`,
          suggestion
        },
        attr.start,
        attr.nameEnd
      );
      return;
    }
    const value = attr.value?.text;
    if (value?.includes(PLACEHOLDER)) return;
    const problem = spec.checkValue?.(value);
    if (problem) {
      const [from, to] = attr.value
        ? [attr.value.start, attr.value.end]
        : [attr.start, attr.nameEnd];
      this.add({ code: CODES.invalidValue, severity: 'error', message: problem }, from, to);
    }
  }

  private checkOn(attr: Attr, on: { event: string; modifiers: string[] }): void {
    const eventStart = attr.start + 'ts-on:'.length;
    if (!this.vocab.events.includes(on.event)) {
      const suggestion = didYouMean(on.event, this.vocab.events);
      const hint = suggestion ? ` Did you mean '${suggestion}'?` : '';
      this.add(
        {
          code: CODES.unknownEvent,
          severity: 'error',
          message: `ts-on:${on.event} is never sent: the connector only listens for ${this.vocab.events.join(', ')}.${hint}`,
          suggestion
        },
        on.event ? eventStart : attr.start,
        on.event ? eventStart + on.event.length : attr.nameEnd
      );
    }
    let offset = eventStart + on.event.length;
    for (const modifier of on.modifiers) {
      offset += 1; // the dot
      if (!this.vocab.modifiers.includes(modifier)) {
        const suggestion = didYouMean(modifier, this.vocab.modifiers);
        const hint = suggestion
          ? ` Did you mean '.${suggestion}'?`
          : ` Supported: ${this.vocab.modifiers.map(m => '.' + m).join(', ')}.`;
        this.add(
          {
            code: CODES.unknownModifier,
            severity: 'warning',
            message: `Unknown modifier '.${modifier}'; the connector ignores it.${hint}`,
            suggestion
          },
          offset,
          offset + modifier.length
        );
      }
      offset += modifier.length;
    }
    this.checkHandler(attr);
  }

  private checkHandler(attr: Attr): void {
    const component = this.ctx.component;
    const value = attr.value;
    if (
      !value ||
      value.text === '' ||
      (!value.text.includes(PLACEHOLDER) && value.text.startsWith('_'))
    ) {
      const empty = !value || value.text === '';
      this.add(
        {
          code: CODES.invalidHandlerName,
          severity: 'error',
          message: empty
            ? `${attr.name} needs a handler: ${attr.name}="methodName" with an @Event() method`
            : `Handler '${value?.text}' is always refused: names starting with '_' are never callable`
        },
        value && !empty ? value.start : attr.start,
        value && !empty ? value.end : attr.nameEnd
      );
      return;
    }
    if (!component) return;
    if (!value.text.includes(PLACEHOLDER)) {
      this.checkEventName(value.text, value.start, value.end, component);
      return;
    }
    const literal = handlerCallLiteral(this.ts, valueExpression(this.ctx.tpl, attr));
    if (literal) this.checkMethodName(literal, component);
  }

  private checkEventName(name: string, from: number, to: number, component: ComponentInfo): void {
    if (component.handlers.some(h => h.event === name)) return;
    const renamed = component.handlers.find(h => h.method === name);
    if (renamed) {
      this.add(
        {
          code: CODES.unknownHandler,
          severity: 'error',
          message: `${name}() is exposed to the browser as '${renamed.event}' (@Event('${renamed.event}')). Use '${renamed.event}'.`,
          suggestion: renamed.event
        },
        from,
        to
      );
      return;
    }
    if (component.methods.has(name)) {
      if (!component.complete) return;
      this.add(
        {
          code: CODES.notAllowlisted,
          severity: 'error',
          message: `'${name}' is a method of ${component.name} but is not allowlisted, so the server refuses it. Add @Event() to it.`
        },
        from,
        to
      );
      return;
    }
    if (!component.complete) return;
    const events = component.handlers.map(h => h.event);
    const suggestion = didYouMean(name, events);
    this.add(
      {
        code: CODES.unknownHandler,
        severity: 'error',
        message: unknownHandlerMessage(name, component.name, events, suggestion),
        suggestion
      },
      from,
      to
    );
  }

  private checkMethodName(literal: TS.StringLiteralLike, component: ComponentInfo): void {
    const name = literal.text;
    const allowed = handlerMethods(component);
    if (allowed.has(name)) return;
    const start = literal.getStart(this.sf) + 1;
    const span = { start, length: literal.getEnd() - 1 - start };
    if (component.methods.has(name)) {
      if (!component.complete) return;
      this.issues.push({
        code: CODES.notAllowlisted,
        severity: 'error',
        message: `'${name}' is a method of ${component.name} but is not allowlisted, so this.handler() throws. Add @Event() to it.`,
        ...span
      });
      return;
    }
    if (!component.complete) return;
    const suggestion = didYouMean(name, allowed);
    this.issues.push({
      code: CODES.unknownHandler,
      severity: 'error',
      message: unknownHandlerMessage(name, component.name, [...allowed], suggestion),
      suggestion,
      ...span
    });
  }
}

function unknownHandlerMessage(
  name: string,
  className: string,
  known: string[],
  suggestion: string | undefined
): string {
  let hint = ' It has no @Event() methods.';
  if (suggestion) hint = ` Did you mean '${suggestion}'?`;
  else if (known.length) hint = ` Handlers: ${known.join(', ')}.`;
  return `${className} has no event handler '${name}'.${hint}`;
}

/** All LiveTS issues in a file. */
export function getDiagnostics(ts: typeof TS, sf: TS.SourceFile, options?: RuleOptions): Issue[] {
  const vocab = vocabulary(options);
  const issues: Issue[] = [];
  for (const ctx of contexts(ts, sf)) {
    const collector = new IssueCollector(ts, sf, ctx, vocab);
    for (const tag of ctx.tags) for (const attr of tag.attrs) collector.checkAttr(attr);
    issues.push(...collector.issues);
  }
  return issues.sort((a, b) => a.start - b.start);
}

// ---------------------------------------------------------------------------
// Completions

function span(tpl: HtmlTemplate, from: number, to: number): Span {
  const start = toPos(tpl, from);
  return { start, length: toPos(tpl, to) - start };
}

function attributeCompletions(
  tpl: HtmlTemplate,
  attr: { start: number; name: string },
  offset: number,
  vocab: Vocabulary
): CompletionResult | undefined {
  const typed = attr.name.slice(0, offset - attr.start);
  if (typed.includes(PLACEHOLDER)) return undefined;
  if (!typed.startsWith('ts-') && !'ts-'.startsWith(typed)) return undefined;
  const nameEnd = attr.start + attr.name.length;

  const on = typed.startsWith('ts-on:') ? parseOn(typed) : undefined;
  if (on && on.modifiers.length > 0) {
    const partialStart = attr.start + typed.lastIndexOf('.') + 1;
    const rest = attr.name.slice(partialStart - attr.start);
    const partialEnd = partialStart + (rest.match(/^[A-Za-z0-9]*/)?.[0].length ?? 0);
    const used = new Set(on.modifiers.slice(0, -1));
    return {
      entries: vocab.modifiers
        .filter(m => !used.has(m))
        .map(m => ({ name: m, kind: 'modifier' as const, detail: MODIFIER_DOCS[m] })),
      replacementSpan: span(tpl, partialStart, partialEnd)
    };
  }
  if (on) {
    const eventStart = attr.start + 'ts-on:'.length;
    const eventLength = attr.name.slice('ts-on:'.length).match(/^[A-Za-z]*/)?.[0].length ?? 0;
    return {
      entries: vocab.events.map(e => ({ name: e, kind: 'event' as const, detail: `ts-on:${e}` })),
      replacementSpan: span(tpl, eventStart, eventStart + eventLength)
    };
  }
  return {
    entries: [
      ...vocab.events.map(e => ({
        name: `ts-on:${e}`,
        kind: 'attribute' as const,
        detail: `Call an @Event() handler on ${e}`,
        snippet: `ts-on:${e}="\${1}"`
      })),
      ...ATTRIBUTES.map(a => ({
        name: a.name,
        kind: 'attribute' as const,
        detail: a.description,
        snippet: a.snippet
      }))
    ],
    replacementSpan: span(tpl, attr.start, nameEnd)
  };
}

function valueCompletions(ctx: Context, attr: Attr, offset: number): CompletionResult | undefined {
  const value = attr.value;
  if (!value || !value.quote || offset < value.start || offset > value.end) return undefined;
  if (value.text.includes(PLACEHOLDER)) return undefined;
  const replacementSpan = span(ctx.tpl, value.start, value.end);
  if (attr.name === 'ts-update') {
    return { entries: [{ name: 'ignore', kind: 'value' }], replacementSpan };
  }
  if (!parseOn(attr.name) || !ctx.component) return undefined;
  const seen = new Set<string>();
  const entries: Completion[] = [];
  for (const h of ctx.component.handlers) {
    if (seen.has(h.event)) continue;
    seen.add(h.event);
    const detail = h.method && h.method !== h.event ? `${h.method}()` : undefined;
    entries.push({ name: h.event, kind: 'handler', detail });
  }
  return { entries, replacementSpan };
}

function tagCompletions(
  ctx: Context,
  tag: Tag,
  offset: number,
  vocab: Vocabulary
): CompletionResult | undefined {
  for (const attr of tag.attrs) {
    if (offset >= attr.start && offset <= attr.nameEnd) {
      return attributeCompletions(ctx.tpl, attr, offset, vocab);
    }
    if (attr.value && offset >= attr.value.start && offset <= attr.value.end) {
      return valueCompletions(ctx, attr, offset);
    }
  }
  // Between attributes: offer every attribute
  return attributeCompletions(ctx.tpl, { start: offset, name: '' }, offset, vocab);
}

function insideTag(tag: Tag, offset: number): boolean {
  return offset > tag.nameEnd && (tag.closed ? offset < tag.end : offset <= tag.end);
}

function handlerCallCompletions(
  ts: typeof TS,
  sf: TS.SourceFile,
  pos: number
): CompletionResult | undefined {
  const literal = findHandlerLiteralAt(ts, sf, pos);
  if (!literal) return undefined;
  const cls = enclosingClass(ts, literal);
  const component = cls && analyzeComponent(ts, sf, cls);
  if (!component?.isLiveView) return undefined;
  const start = literal.getStart(sf) + 1;
  return {
    entries: [...handlerMethods(component)].map(name => ({ name, kind: 'handler' as const })),
    replacementSpan: { start, length: literal.getEnd() - 1 - start }
  };
}

/** The string literal of `this.handler('...')` that `pos` is inside of. */
function findHandlerLiteralAt(
  ts: typeof TS,
  sf: TS.SourceFile,
  pos: number
): TS.StringLiteralLike | undefined {
  let found: TS.StringLiteralLike | undefined;
  const visit = (node: TS.Node): void => {
    if (pos < node.getFullStart() || pos > node.getEnd()) return;
    if (ts.isCallExpression(node)) {
      const literal = handlerCallLiteral(ts, node);
      if (literal && pos > literal.getStart(sf) && pos < literal.getEnd()) found = literal;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/** Completions at a file position, or undefined if LiveTS has nothing to offer there. */
export function getCompletions(
  ts: typeof TS,
  sf: TS.SourceFile,
  pos: number,
  options?: RuleOptions
): CompletionResult | undefined {
  const vocab = vocabulary(options);
  for (const ctx of contexts(ts, sf)) {
    const offset = toOffset(ctx.tpl, pos);
    if (offset === undefined) continue;
    const tag = ctx.tags.find(t => insideTag(t, offset));
    return tag ? tagCompletions(ctx, tag, offset, vocab) : undefined;
  }
  return handlerCallCompletions(ts, sf, pos);
}

// ---------------------------------------------------------------------------
// Definitions

function definitionFor(
  sf: TS.SourceFile,
  component: ComponentInfo,
  name: string,
  textSpan: Span,
  byMethod: boolean
): DefinitionResult | undefined {
  const handler = byMethod
    ? component.handlers.find(h => h.method === name)
    : component.handlers.find(h => h.event === name);
  const methodName = byMethod ? name : handler?.method;
  const method = methodName ? component.methods.get(methodName) : undefined;
  const node = method?.name ?? handler?.node;
  if (!node) return undefined;
  const start = node.getStart(sf);
  return {
    textSpan,
    name,
    target: { start, length: node.getEnd() - start },
    containerName: component.name
  };
}

/** The plain-string value of a ts-on attribute that contains `offset`. */
function handlerValueAt(ctx: Context, offset: number): Attr['value'] {
  for (const tag of ctx.tags) {
    for (const attr of tag.attrs) {
      const value = attr.value;
      if (!parseOn(attr.name) || !value || value.text.includes(PLACEHOLDER)) continue;
      if (offset >= value.start && offset <= value.end) return value;
    }
  }
  return undefined;
}

/** Go-to-definition from a ts-on handler name to the handler's declaration. */
export function getDefinition(
  ts: typeof TS,
  sf: TS.SourceFile,
  pos: number
): DefinitionResult | undefined {
  for (const ctx of contexts(ts, sf)) {
    const offset = toOffset(ctx.tpl, pos);
    if (offset === undefined) continue;
    const value = handlerValueAt(ctx, offset);
    if (!ctx.component || !value) return undefined;
    const textSpan = span(ctx.tpl, value.start, value.end);
    return definitionFor(sf, ctx.component, value.text, textSpan, false);
  }
  const literal = findHandlerLiteralAt(ts, sf, pos);
  const cls = literal && enclosingClass(ts, literal);
  const component = cls && analyzeComponent(ts, sf, cls);
  if (!literal || !component?.isLiveView) return undefined;
  const start = literal.getStart(sf) + 1;
  return definitionFor(
    sf,
    component,
    literal.text,
    { start, length: literal.getEnd() - 1 - start },
    true
  );
}
