/**
 * LiveTS-specific static checks for `livets check`, on the TypeScript program
 * the typecheck step built. They only report what they can tell for sure as
 * errors; anything they cannot resolve statically is a warning.
 *
 * Codes:
 *   LIVETS001  ts-on handler names no method or allowlisted event on the component
 *   LIVETS002  ts-on handler names a method that is not allowlisted (runtime refuses it)
 *   LIVETS003  ts-on handler is built from an interpolation; not checked
 *   LIVETS004  ts-on handler is empty or starts with '_' (always refused)
 *   LIVETS005  ts-on event type the browser connector never sends
 *   LIVETS006  ts-on in an `html` template outside a LiveView class; not checked
 *   LIVETS007  unknown ts-on modifier (ignored by the connector)
 *   LIVETS010  the same route path is registered twice on one server
 *   LIVETS011  route path does not start with '/'
 *   LIVETS012  registered component is not a LiveView class
 */

import * as path from 'path';
import type * as TS from 'typescript';

export interface CheckIssue {
  file: string | null;
  line: number | null;
  code: string;
  message: string;
  fix: string | null;
}

export interface RuleResult {
  errors: CheckIssue[];
  warnings: CheckIssue[];
}

/** Event types the connector listens for (packages/client DELEGATED_EVENTS). */
export const SUPPORTED_EVENTS = ['click', 'input', 'change', 'submit'];
/** Modifiers the connector understands. */
export const SUPPORTED_MODIFIERS = ['prevent', 'stop', 'once'];

/** Allowlisted handler names of a component, and whether that list is complete. */
interface Allowlist {
  names: Set<string>;
  /** False if a handler could be added in a way this check cannot see. */
  complete: boolean;
  /** Every method / property name on the instance type. */
  members: Set<string>;
}

const PLACEHOLDER = '\u0000';
const TS_ON_ATTR = /(^|[\s"'])ts-on:([^\s=>"'/]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/g;

export function checkLiveTS(ts: typeof TS, program: TS.Program, root: string): RuleResult {
  const checker = program.getTypeChecker();
  const result: RuleResult = { errors: [], warnings: [] };
  const allowlists = new Map<TS.ClassLikeDeclaration, Allowlist | null>();
  // Routes per server: keyed by the symbol of the LiveTSServer variable
  const routesByServer = new Map<TS.Symbol, Map<string, { file: string; line: number }>>();

  const sourceFiles = program
    .getSourceFiles()
    .filter(sf => !sf.isDeclarationFile && !sf.fileName.includes('/node_modules/'));

  for (const sf of sourceFiles) {
    const file = path.relative(root, sf.fileName) || sf.fileName;
    const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;
    const issue = (pos: number, code: string, message: string, fix: string | null) => ({
      file,
      line: lineOf(pos),
      code,
      message,
      fix
    });

    const visit = (node: TS.Node): void => {
      if (ts.isTaggedTemplateExpression(node) && isHtmlTag(ts, node.tag)) {
        checkTemplate(node);
      } else if (ts.isCallExpression(node)) {
        checkRegisterComponent(node);
      }
      ts.forEachChild(node, visit);
    };

    const checkTemplate = (node: TS.TaggedTemplateExpression): void => {
      const segments = templateSegments(ts, node.template);
      const text = segments.map(s => s.text).join(PLACEHOLDER);
      const posAt = (offset: number): number => {
        let start = 0;
        for (const segment of segments) {
          if (offset <= start + segment.text.length) return segment.pos + (offset - start);
          start += segment.text.length + 1;
        }
        return node.getStart();
      };

      const cls = enclosingClass(ts, node);
      const allowlist = cls ? getAllowlist(cls) : null;
      const className = cls?.name?.text ?? 'this component';

      TS_ON_ATTR.lastIndex = 0;
      for (let match = TS_ON_ATTR.exec(text); match; match = TS_ON_ATTR.exec(text)) {
        const pos = posAt(match.index + (match[1] ?? '').length);
        const attr = match[2] as string;
        const value = match[3] ?? match[4] ?? match[5] ?? '';
        if (attr.includes(PLACEHOLDER)) continue;

        const [eventType = '', ...modifiers] = attr.split('.');
        if (!SUPPORTED_EVENTS.includes(eventType)) {
          result.errors.push(
            issue(
              pos,
              'LIVETS005',
              `ts-on:${eventType} is never sent: the connector only listens for ${SUPPORTED_EVENTS.join(', ')}`,
              `Use one of ts-on:${SUPPORTED_EVENTS.join(', ts-on:')}`
            )
          );
        }
        for (const modifier of modifiers) {
          if (!SUPPORTED_MODIFIERS.includes(modifier)) {
            result.warnings.push(
              issue(
                pos,
                'LIVETS007',
                `Unknown modifier .${modifier} on ts-on:${attr}; the connector ignores it`,
                `Supported modifiers: ${SUPPORTED_MODIFIERS.map(m => '.' + m).join(', ')}`
              )
            );
          }
        }

        if (value.includes(PLACEHOLDER)) {
          result.warnings.push(
            issue(
              pos,
              'LIVETS003',
              `ts-on:${attr} handler is built from an interpolation, so it is not checked`,
              null
            )
          );
          continue;
        }
        if (value === '' || value.startsWith('_')) {
          result.errors.push(
            issue(
              pos,
              'LIVETS004',
              `ts-on:${attr}="${value}": ${value === '' ? 'empty handler name' : "handler names starting with '_' are always refused"}`,
              'Name a public method marked with @Event()'
            )
          );
          continue;
        }
        if (!cls) {
          result.warnings.push(
            issue(
              pos,
              'LIVETS006',
              `ts-on:${attr}="${value}" is in an html template outside a LiveView class, so the handler is not checked`,
              null
            )
          );
          continue;
        }
        if (!allowlist || allowlist.names.has(value)) continue;

        const target = allowlist.complete ? result.errors : result.warnings;
        if (allowlist.members.has(value)) {
          target.push(
            issue(
              pos,
              'LIVETS002',
              `ts-on:${attr}="${value}": ${className}.${value} is not an event handler, so the server refuses the event`,
              `Mark ${value}() with @Event() (import { Event } from '@magnusbag/livets-core')`
            )
          );
        } else {
          const suggestion = closest(value, [...allowlist.names]);
          target.push(
            issue(
              pos,
              'LIVETS001',
              `ts-on:${attr}="${value}": ${className} has no event handler named ${value}` +
                (allowlist.names.size
                  ? ` (handlers: ${[...allowlist.names].sort().join(', ')})`
                  : ''),
              suggestion
                ? `Did you mean "${suggestion}"? Rename the attribute to ts-on:${attr}="${suggestion}"`
                : `Add an @Event() ${value}() method to ${className}`
            )
          );
        }
      }
    };

    const checkRegisterComponent = (node: TS.CallExpression): void => {
      const callee = node.expression;
      if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'registerComponent') {
        return;
      }
      const receiver = checker.getTypeAtLocation(callee.expression);
      if (receiver.getSymbol()?.getName() !== 'LiveTSServer') return;
      const [routeArg, componentArg] = node.arguments;

      if (routeArg && ts.isStringLiteralLike(routeArg)) {
        const route = routeArg.text;
        if (!route.startsWith('/')) {
          result.errors.push(
            issue(
              routeArg.getStart(),
              'LIVETS011',
              `Route "${route}" does not start with '/'`,
              `Use "/${route}"`
            )
          );
        }
        const serverSymbol = checker.getSymbolAtLocation(callee.expression);
        let routes = serverSymbol ? routesByServer.get(serverSymbol) : undefined;
        if (serverSymbol && !routes) routesByServer.set(serverSymbol, (routes = new Map()));
        const previous = routes?.get(route);
        if (previous) {
          result.errors.push(
            issue(
              routeArg.getStart(),
              'LIVETS010',
              `Route "${route}" is already registered at ${previous.file}:${previous.line}; the first registration wins`,
              'Remove one of the two registerComponent() calls or change its path'
            )
          );
        } else {
          routes?.set(route, { file, line: lineOf(routeArg.getStart()) });
        }
      }

      if (componentArg) {
        const type = checker.getTypeAtLocation(componentArg);
        const constructs = type.getConstructSignatures();
        const isLiveView = constructs.some(sig => extendsLiveView(checker, sig.getReturnType()));
        if (!isLiveView) {
          result.warnings.push(
            issue(
              componentArg.getStart(),
              'LIVETS012',
              `registerComponent(): ${componentArg.getText()} is not known to be a LiveView class`,
              'Pass a class that extends LiveView'
            )
          );
        }
      }
    };

    visit(sf);
  }

  return result;

  function getAllowlist(cls: TS.ClassLikeDeclaration): Allowlist | null {
    if (allowlists.has(cls)) return allowlists.get(cls) ?? null;
    allowlists.set(cls, null); // guards against cycles
    const symbol = cls.name ? checker.getSymbolAtLocation(cls.name) : undefined;
    const type = symbol
      ? (checker.getDeclaredTypeOfSymbol(symbol) as TS.InterfaceType)
      : (checker.getTypeAtLocation(cls) as TS.InterfaceType);
    if (!extendsLiveView(checker, type)) return null;

    const own = collectOwnAllowlist(ts, cls);
    const allowlist: Allowlist = {
      names: own.names,
      complete: own.complete,
      members: new Set(checker.getPropertiesOfType(type).map(p => p.getName()))
    };

    // Walk user base classes up to LiveView; a base without source is unknown
    for (const base of checker.getBaseTypes(type)) {
      const baseSymbol = base.getSymbol();
      if (!baseSymbol || baseSymbol.getName() === 'LiveView') continue;
      const decl = baseSymbol
        .getDeclarations()
        ?.find((d): d is TS.ClassLikeDeclaration => ts.isClassLike(d));
      const baseList = decl && !decl.getSourceFile().isDeclarationFile ? getAllowlist(decl) : null;
      if (!baseList) {
        allowlist.complete = false;
        continue;
      }
      for (const name of baseList.names) allowlist.names.add(name);
      if (!baseList.complete) allowlist.complete = false;
    }
    allowlists.set(cls, allowlist);
    return allowlist;
  }
}

function isHtmlTag(ts: typeof TS, tag: TS.Expression): boolean {
  return (
    (ts.isIdentifier(tag) && tag.text === 'html') ||
    (ts.isPropertyAccessExpression(tag) && tag.name.text === 'html')
  );
}

function templateSegments(
  ts: typeof TS,
  template: TS.TemplateLiteral
): Array<{ text: string; pos: number }> {
  const raw = (lit: TS.TemplateLiteralLikeNode) => lit.rawText ?? lit.text;
  if (ts.isNoSubstitutionTemplateLiteral(template)) {
    return [{ text: raw(template), pos: template.getStart() + 1 }];
  }
  return [
    { text: raw(template.head), pos: template.head.getStart() + 1 },
    ...template.templateSpans.map(span => ({
      text: raw(span.literal),
      pos: span.literal.getStart() + 1
    }))
  ];
}

function enclosingClass(ts: typeof TS, node: TS.Node): TS.ClassLikeDeclaration | undefined {
  for (let n = node.parent; n; n = n.parent) {
    if (ts.isClassLike(n)) return n;
  }
  return undefined;
}

function extendsLiveView(checker: TS.TypeChecker, type: TS.Type, depth = 0): boolean {
  if (depth > 20) return false;
  if (type.getSymbol()?.getName() === 'LiveView') return true;
  if (!type.isClassOrInterface()) return false;
  return (checker.getBaseTypes(type) ?? []).some(base => extendsLiveView(checker, base, depth + 1));
}

/** Handler names a class declares itself: @Event, static events, this.on('x'). */
function collectOwnAllowlist(
  ts: typeof TS,
  cls: TS.ClassLikeDeclaration
): { names: Set<string>; complete: boolean } {
  const names = new Set<string>();
  let complete = true;

  for (const member of cls.members) {
    const memberName =
      member.name && (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))
        ? member.name.text
        : undefined;

    for (const decorator of decoratorsOf(ts, member)) {
      const expr = decorator.expression;
      const callee = ts.isCallExpression(expr) ? expr.expression : expr;
      let calleeName = '';
      if (ts.isIdentifier(callee)) calleeName = callee.text;
      else if (ts.isPropertyAccessExpression(callee)) calleeName = callee.name.text;
      if (calleeName !== 'Event') continue;
      const arg = ts.isCallExpression(expr) ? expr.arguments[0] : undefined;
      if (arg === undefined) {
        if (memberName) names.add(memberName);
        else complete = false;
      } else if (ts.isStringLiteralLike(arg)) {
        names.add(arg.text);
      } else {
        complete = false;
      }
    }

    const isStatic = ts.canHaveModifiers(member)
      ? (ts.getModifiers(member) ?? []).some(m => m.kind === ts.SyntaxKind.StaticKeyword)
      : false;
    if (isStatic && memberName === 'events' && ts.isPropertyDeclaration(member)) {
      const init = member.initializer;
      const array =
        init && (ts.isAsExpression(init) || ts.isSatisfiesExpression?.(init))
          ? (init as TS.AsExpression).expression
          : init;
      if (array && ts.isArrayLiteralExpression(array)) {
        for (const element of array.elements) {
          if (ts.isStringLiteralLike(element)) names.add(element.text);
          else complete = false;
        }
      } else {
        complete = false;
      }
    }
  }

  const visit = (node: TS.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'on' &&
      node.expression.expression.kind === ts.SyntaxKind.ThisKeyword
    ) {
      const arg = node.arguments[0];
      if (arg && ts.isStringLiteralLike(arg)) names.add(arg.text);
      else complete = false;
    }
    // Nested classes have their own handlers
    if (!ts.isClassLike(node)) ts.forEachChild(node, visit);
  };
  for (const member of cls.members) ts.forEachChild(member, visit);

  return { names, complete };
}

function decoratorsOf(ts: typeof TS, node: TS.Node): readonly TS.Decorator[] {
  if (typeof ts.getDecorators === 'function') {
    return ts.canHaveDecorators(node) ? (ts.getDecorators(node) ?? []) : [];
  }
  return (node as unknown as { decorators?: TS.Decorator[] }).decorators ?? [];
}

/** The candidate within edit distance 2 (or a third of the length), if any. */
export function closest(word: string, candidates: string[]): string | undefined {
  let best: string | undefined;
  let bestDistance = Infinity;
  const limit = Math.max(2, Math.floor(word.length / 3));
  for (const candidate of candidates) {
    const d = candidate.toLowerCase() === word.toLowerCase() ? 0.5 : editDistance(word, candidate);
    if (d < bestDistance && d <= limit) {
      best = candidate;
      bestDistance = d;
    }
  }
  return best;
}

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(
        (prev[j] as number) + 1,
        (row[j - 1] as number) + 1,
        (prev[j - 1] as number) + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
    prev = row;
  }
  return prev[b.length] as number;
}
