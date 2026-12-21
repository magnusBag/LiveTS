/**
 * What a LiveView class allows the browser to call, read from the syntax
 * tree of one file (no type checker, so a `livets check` CLI can use it too).
 *
 * Handlers come from `@Event()` / `@Event('name')` methods, a `static events`
 * array and `this.on('name', ...)` calls, also from base classes declared in
 * the same file. When a handler could come from somewhere this cannot see (a
 * base class from another file, a computed name), `complete` is false and the
 * rules do not report unknown handlers.
 */

import type * as TS from 'typescript';

export interface HandlerInfo {
  /** Client-facing name, as written in `ts-on:click="name"`. */
  event: string;
  /** Method that runs, when known. */
  method?: string;
  /** Where the handler is declared, for go-to-definition. */
  node: TS.Node;
  via: 'decorator' | 'static' | 'on';
}

export interface ComponentInfo {
  cls: TS.ClassLikeDeclaration;
  name: string;
  handlers: HandlerInfo[];
  /** Instance methods (and arrow-function properties) by name. */
  methods: Map<string, TS.ClassElement>;
  /** False if a handler could be registered in a way this file does not show. */
  complete: boolean;
  /** Extends LiveView, directly or through classes in this file, or declares handlers. */
  isLiveView: boolean;
}

function memberName(ts: typeof TS, name: TS.PropertyName | undefined): string | undefined {
  if (!name) return undefined;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text;
  return undefined;
}

function isStatic(ts: typeof TS, member: TS.Node): boolean {
  const mods = ts.canHaveModifiers(member) ? ts.getModifiers(member) : undefined;
  return !!mods?.some(m => m.kind === ts.SyntaxKind.StaticKeyword);
}

function unwrap(ts: typeof TS, expr: TS.Expression): TS.Expression {
  let e = expr;
  while (
    ts.isAsExpression(e) ||
    ts.isParenthesizedExpression(e) ||
    ts.isTypeAssertionExpression(e) ||
    (ts.isSatisfiesExpression && ts.isSatisfiesExpression(e))
  ) {
    e = e.expression;
  }
  return e;
}

function stringLiteral(
  ts: typeof TS,
  expr: TS.Expression | undefined
): TS.StringLiteralLike | undefined {
  if (!expr) return undefined;
  const e = unwrap(ts, expr);
  return ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e) ? e : undefined;
}

/** `Name` or `x.Name` → `Name`. */
function refName(ts: typeof TS, expr: TS.Expression): string | undefined {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return undefined;
}

/** `@Event()` / `@Event('name')` / `@x.Event()` on a member: `{ name? }`, or undefined. */
function eventDecorator(
  ts: typeof TS,
  member: TS.ClassElement
): { arg?: TS.Expression } | undefined {
  const decorators = ts.canHaveDecorators(member) ? ts.getDecorators(member) : undefined;
  for (const d of decorators ?? []) {
    const call = ts.isCallExpression(d.expression) ? d.expression : undefined;
    const callee = call ? call.expression : d.expression;
    if (refName(ts, callee) === 'Event') return { arg: call?.arguments[0] };
  }
  return undefined;
}

/** `this.x` or `this.x.bind(this)` → `x`. */
function thisMethod(ts: typeof TS, expr: TS.Expression | undefined): string | undefined {
  if (!expr) return undefined;
  let e = unwrap(ts, expr);
  if (
    ts.isCallExpression(e) &&
    ts.isPropertyAccessExpression(e.expression) &&
    e.expression.name.text === 'bind'
  ) {
    e = e.expression.expression;
  }
  if (ts.isPropertyAccessExpression(e) && e.expression.kind === ts.SyntaxKind.ThisKeyword) {
    return e.name.text;
  }
  return undefined;
}

function findClass(
  ts: typeof TS,
  sf: TS.SourceFile,
  name: string
): TS.ClassDeclaration | undefined {
  for (const stmt of sf.statements) {
    if (ts.isClassDeclaration(stmt) && stmt.name?.text === name) return stmt;
  }
  return undefined;
}

function collectOwn(ts: typeof TS, cls: TS.ClassLikeDeclaration, info: ComponentInfo): void {
  for (const member of cls.members) {
    const name = memberName(ts, member.name);
    const staticMember = isStatic(ts, member);
    const isFunctionProp =
      ts.isPropertyDeclaration(member) &&
      !!member.initializer &&
      (ts.isArrowFunction(member.initializer) || ts.isFunctionExpression(member.initializer));
    if (name && !staticMember && (ts.isMethodDeclaration(member) || isFunctionProp)) {
      info.methods.set(name, member);
    }
    const decorator = eventDecorator(ts, member);
    if (decorator && name && member.name) {
      const literal = stringLiteral(ts, decorator.arg);
      if (decorator.arg && !literal) info.complete = false;
      info.handlers.push({
        event: literal ? literal.text : name,
        method: name,
        node: member.name,
        via: 'decorator'
      });
    } else if (decorator) {
      info.complete = false;
    }
    if (staticMember && name === 'events' && ts.isPropertyDeclaration(member)) {
      collectStaticEvents(ts, member, info);
    }
  }
  collectOnCalls(ts, cls, info);
}

function collectStaticEvents(
  ts: typeof TS,
  member: TS.PropertyDeclaration,
  info: ComponentInfo
): void {
  const init = member.initializer && unwrap(ts, member.initializer);
  if (!init || !ts.isArrayLiteralExpression(init)) {
    info.complete = false;
    return;
  }
  for (const el of init.elements) {
    const literal = stringLiteral(ts, el);
    if (!literal) {
      info.complete = false;
      continue;
    }
    info.handlers.push({ event: literal.text, method: literal.text, node: literal, via: 'static' });
  }
}

function collectOnCalls(ts: typeof TS, cls: TS.ClassLikeDeclaration, info: ComponentInfo): void {
  const visit = (node: TS.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'on' &&
      node.expression.expression.kind === ts.SyntaxKind.ThisKeyword
    ) {
      const literal = stringLiteral(ts, node.arguments[0]);
      if (literal) {
        const method = thisMethod(ts, node.arguments[1]);
        info.handlers.push({ event: literal.text, method, node: literal, via: 'on' });
      } else {
        info.complete = false;
      }
    }
    // Nested classes are other components
    if (!ts.isClassLike(node) || node === cls) ts.forEachChild(node, visit);
  };
  visit(cls);
}

export function analyzeComponent(
  ts: typeof TS,
  sf: TS.SourceFile,
  cls: TS.ClassLikeDeclaration,
  seen: Set<TS.ClassLikeDeclaration> = new Set()
): ComponentInfo {
  seen.add(cls);
  const info: ComponentInfo = {
    cls,
    name: cls.name?.text ?? 'this component',
    handlers: [],
    methods: new Map(),
    complete: true,
    isLiveView: false
  };

  const extendsClause = cls.heritageClauses?.find(h => h.token === ts.SyntaxKind.ExtendsKeyword);
  const base = extendsClause?.types[0]?.expression;
  if (base && refName(ts, base) === 'LiveView') {
    info.isLiveView = true;
  } else if (base) {
    const baseCls = ts.isIdentifier(base) ? findClass(ts, sf, base.text) : undefined;
    if (baseCls && !seen.has(baseCls)) {
      const inherited = analyzeComponent(ts, sf, baseCls, seen);
      info.isLiveView = inherited.isLiveView;
      info.complete = inherited.complete;
      info.handlers.push(...inherited.handlers);
      inherited.methods.forEach((m, name) => info.methods.set(name, m));
    } else {
      info.complete = false; // declared elsewhere: may add handlers we cannot see
    }
  }

  collectOwn(ts, cls, info);
  if (info.handlers.length > 0) info.isLiveView = true;
  return info;
}

/** The innermost class around a node, if any. */
export function enclosingClass(ts: typeof TS, node: TS.Node): TS.ClassLikeDeclaration | undefined {
  for (let n: TS.Node | undefined = node.parent; n; n = n.parent) {
    if (ts.isClassLike(n)) return n;
  }
  return undefined;
}

/** Allowlisted method names (what `this.handler('...')` accepts). */
export function handlerMethods(info: ComponentInfo): Set<string> {
  const names = new Set<string>();
  for (const h of info.handlers) {
    // static events and this.on() only allowlist a method under its own name
    if (h.method && (h.via === 'decorator' || h.event === h.method)) names.add(h.method);
  }
  return names;
}
