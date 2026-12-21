/**
 * Reading `html` tagged templates as HTML.
 *
 * A template's literal parts are joined into one string with every `${...}`
 * replaced by PLACEHOLDER, so offsets in that string map back to file
 * positions (see `toPos` / `toOffset`). `scanTags` then finds the start tags
 * and their attributes in that string. Only what the rules need is parsed:
 * no tree, no end tags, no entities.
 */

import type * as TS from 'typescript';

/** Stands in for one `${...}` substitution in the joined template text. */
export const PLACEHOLDER = '\u0000';

export interface Segment {
  /** File position of the segment's first character. */
  pos: number;
  /** Raw source text of the literal part. */
  text: string;
}

export interface HtmlTemplate {
  node: TS.TaggedTemplateExpression;
  /** Literal parts joined by PLACEHOLDER. */
  text: string;
  segments: Segment[];
  /** Expression of the n-th PLACEHOLDER. */
  expressions: TS.Expression[];
}

export interface AttrValue {
  /** Offsets of the value without its quotes. `end` is exclusive. */
  start: number;
  end: number;
  text: string;
  quote: '"' | "'" | '';
}

export interface Attr {
  name: string;
  /** Offsets of the name. `nameEnd` is exclusive. */
  start: number;
  nameEnd: number;
  value?: AttrValue;
}

export interface Tag {
  name: string;
  start: number;
  /** Offset just after the tag name. */
  nameEnd: number;
  /** Offset after `>`, or where the tag was cut off. */
  end: number;
  /** False when the tag has no `>` (yet), e.g. while typing. */
  closed: boolean;
  attrs: Attr[];
}

/** `html` or `something.html` as a template tag. */
export function isHtmlTag(ts: typeof TS, tag: TS.Expression): boolean {
  if (ts.isIdentifier(tag)) return tag.text === 'html';
  if (ts.isPropertyAccessExpression(tag)) return tag.name.text === 'html';
  return false;
}

/** All `html` tagged templates in a file, nested ones included. */
export function findHtmlTemplates(ts: typeof TS, sf: TS.SourceFile): HtmlTemplate[] {
  const found: HtmlTemplate[] = [];
  const visit = (node: TS.Node): void => {
    if (ts.isTaggedTemplateExpression(node) && isHtmlTag(ts, node.tag)) {
      found.push(readTemplate(ts, sf, node));
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function literalEnd(literal: TS.TemplateLiteralLikeNode & TS.Node, closer: number): number {
  return literal.isUnterminated ? literal.end : literal.end - closer;
}

export function readTemplate(
  ts: typeof TS,
  sf: TS.SourceFile,
  node: TS.TaggedTemplateExpression
): HtmlTemplate {
  const tpl = node.template;
  const segments: Segment[] = [];
  const expressions: TS.Expression[] = [];
  const add = (start: number, end: number) =>
    segments.push({ pos: start, text: sf.text.slice(start, Math.max(start, end)) });

  if (ts.isNoSubstitutionTemplateLiteral(tpl)) {
    add(tpl.getStart(sf) + 1, literalEnd(tpl, 1));
  } else {
    add(tpl.head.getStart(sf) + 1, literalEnd(tpl.head, 2));
    for (const span of tpl.templateSpans) {
      expressions.push(span.expression);
      const closer = ts.isTemplateTail(span.literal) ? 1 : 2;
      add(span.literal.getStart(sf) + 1, literalEnd(span.literal, closer));
    }
  }
  return { node, segments, expressions, text: segments.map(s => s.text).join(PLACEHOLDER) };
}

/** File position of a joined-text offset. */
export function toPos(tpl: HtmlTemplate, offset: number): number {
  let start = 0;
  for (const segment of tpl.segments) {
    if (offset <= start + segment.text.length) return segment.pos + (offset - start);
    start += segment.text.length + 1;
  }
  return tpl.node.end;
}

/** Joined-text offset of a file position, if it lies in a literal part. */
export function toOffset(tpl: HtmlTemplate, pos: number): number | undefined {
  let start = 0;
  for (const segment of tpl.segments) {
    if (pos >= segment.pos && pos <= segment.pos + segment.text.length) {
      return start + (pos - segment.pos);
    }
    start += segment.text.length + 1;
  }
  return undefined;
}

/** The expression of the PLACEHOLDER at `offset`. */
export function expressionAt(tpl: HtmlTemplate, offset: number): TS.Expression | undefined {
  let index = 0;
  for (let i = 0; i < offset; i++) if (tpl.text[i] === PLACEHOLDER) index++;
  return tpl.expressions[index];
}

const WS = /\s/;
const NAME_STOP = /[\s=>/"'<]/;

function skipWs(text: string, i: number): number {
  while (i < text.length && WS.test(text[i] as string)) i++;
  return i;
}

function readValue(text: string, i: number): AttrValue {
  const quote = text[i];
  if (quote === '"' || quote === "'") {
    const close = text.indexOf(quote, i + 1);
    const end = close === -1 ? text.length : close;
    return { start: i + 1, end, text: text.slice(i + 1, end), quote };
  }
  if (quote === PLACEHOLDER) return { start: i, end: i + 1, text: PLACEHOLDER, quote: '' };
  let end = i;
  while (end < text.length && !/[\s>]/.test(text[end] as string)) end++;
  return { start: i, end, text: text.slice(i, end), quote: '' };
}

/** After a value, the offset to continue scanning attributes from. */
function valueEnd(value: AttrValue): number {
  return value.quote ? value.end + 1 : value.end;
}

function readAttr(text: string, i: number): Attr {
  let j = i;
  // A PLACEHOLDER can be part of a name (`ts-on:${type}`), but not start one
  while (j < text.length && !NAME_STOP.test(text[j] as string)) j++;
  const attr: Attr = { name: text.slice(i, j), start: i, nameEnd: j };
  const k = skipWs(text, j);
  if (text[k] === '=') attr.value = readValue(text, skipWs(text, k + 1));
  return attr;
}

function scanTag(text: string, start: number): Tag {
  let i = start + 1;
  while (i < text.length && /[A-Za-z0-9:-]/.test(text[i] as string)) i++;
  const tag: Tag = {
    name: text.slice(start + 1, i),
    start,
    nameEnd: i,
    end: text.length,
    closed: false,
    attrs: []
  };
  while (i < text.length) {
    i = skipWs(text, i);
    const ch = text[i];
    if (ch === undefined) break;
    if (ch === '>') {
      tag.end = i + 1;
      tag.closed = true;
      return tag;
    }
    if (ch === '<') {
      tag.end = i;
      return tag;
    }
    if (ch === '/' || ch === PLACEHOLDER || ch === '"' || ch === "'" || ch === '=') {
      i++; // self-closing slash, attribute spread `${attrs}`, or stray characters
      continue;
    }
    const attr = readAttr(text, i);
    tag.attrs.push(attr);
    i = attr.value ? valueEnd(attr.value) : attr.nameEnd;
  }
  tag.end = text.length;
  return tag;
}

/** Start tags in template text, in order. Comments, scripts and styles are skipped. */
export function scanTags(text: string): Tag[] {
  const tags: Tag[] = [];
  let i = 0;
  while (i < text.length) {
    if (text.startsWith('<!--', i)) {
      const close = text.indexOf('-->', i + 4);
      i = close === -1 ? text.length : close + 3;
      continue;
    }
    if (text[i] === '<' && /[A-Za-z]/.test(text[i + 1] ?? '')) {
      const tag = scanTag(text, i);
      tags.push(tag);
      i = Math.max(tag.end, i + 1);
      const raw = tag.name.toLowerCase();
      if (tag.closed && (raw === 'script' || raw === 'style')) {
        const close = text.toLowerCase().indexOf(`</${raw}`, i);
        i = close === -1 ? text.length : close;
      }
      continue;
    }
    i++;
  }
  return tags;
}
