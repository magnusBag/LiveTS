/**
 * Finds out whether a component's rendered HTML is exactly one top-level
 * element, so the server knows whether it can put `data-livets-id` on that
 * element or has to wrap the output in a framework-owned container.
 *
 * This is a small tag scanner, not a full HTML parser. It skips comments,
 * doctypes, quoted attribute values and the raw text of <script>, <style>,
 * <textarea> and <title>. When the input is not balanced (an unclosed or
 * stray tag), it answers "not a single root": wrapping is always correct,
 * putting the id on the wrong element is not.
 */

const VOID_ELEMENTS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr'
]);

const RAW_TEXT_ELEMENTS = new Set(['script', 'style', 'textarea', 'title']);

export interface RootShape {
  /** Number of top-level elements. */
  elements: number;
  /** Whether there is non-whitespace text at the top level. */
  text: boolean;
  /** Whether every tag was closed in order. */
  balanced: boolean;
  /** Index of the ">" that ends the first top-level element's start tag, or -1. */
  firstTagEnd: number;
}

interface Tag {
  name: string;
  closing: boolean;
  /** Index of the ">" that ends the tag. */
  end: number;
  /** Whether the tag has no content (void element or "/>"). */
  empty: boolean;
}

/** Scans `html` and describes its top level. */
export function scanRootShape(html: string): RootShape {
  const stack: string[] = [];
  const shape: RootShape = { elements: 0, text: false, balanced: true, firstTagEnd: -1 };
  let i = 0;

  while (i < html.length) {
    let lt = html.indexOf('<', i);
    if (lt === -1) lt = html.length;
    noteText(html, i, lt, stack, shape);
    if (lt === html.length) break;

    const skipped = skipDeclaration(html, lt);
    if (skipped !== -1) {
      i = skipped;
      continue;
    }
    const tag = readTag(html, lt);
    if (tag === 'text') {
      // A lone "<" is text.
      noteText(html, lt, lt + 1, stack, shape);
      i = lt + 1;
      continue;
    }
    i = tag === 'unterminated' ? -1 : applyTag(html, tag, stack, shape);
    if (i === -1) {
      shape.balanced = false;
      break;
    }
  }

  if (stack.length > 0) shape.balanced = false;
  return shape;
}

/** Flags non-whitespace text in html[from, to) when it is at the top level. */
function noteText(html: string, from: number, to: number, stack: string[], shape: RootShape) {
  if (stack.length === 0 && html.slice(from, to).trim() !== '') shape.text = true;
}

/**
 * Records `tag` in `stack` and `shape`; returns the index to continue at, or
 * -1 when the rest of the input cannot be scanned.
 */
function applyTag(html: string, tag: Tag, stack: string[], shape: RootShape): number {
  const next = tag.end + 1;
  if (tag.closing) {
    if (stack[stack.length - 1] === tag.name) stack.pop();
    else shape.balanced = false;
    return next;
  }
  if (stack.length === 0) {
    shape.elements += 1;
    if (shape.firstTagEnd === -1) shape.firstTagEnd = tag.end;
  }
  if (tag.empty) return next;
  if (!RAW_TEXT_ELEMENTS.has(tag.name)) {
    stack.push(tag.name);
    return next;
  }
  const after = skipRawText(html, tag.name, next);
  if (after === -1) shape.balanced = false;
  return after;
}

/** Index after a comment, doctype or processing instruction at `lt`, or -1. */
function skipDeclaration(html: string, lt: number): number {
  if (html.startsWith('<!--', lt)) {
    const end = html.indexOf('-->', lt + 4);
    return end === -1 ? html.length : end + 3;
  }
  if (html[lt + 1] === '!' || html[lt + 1] === '?') {
    const end = html.indexOf('>', lt);
    return end === -1 ? html.length : end + 1;
  }
  return -1;
}

/** Reads the start or end tag at `lt`. */
function readTag(html: string, lt: number): Tag | 'text' | 'unterminated' {
  const closing = html[lt + 1] === '/';
  const nameStart = lt + (closing ? 2 : 1);
  const match = /^[a-zA-Z][^\s/>]*/.exec(html.slice(nameStart, nameStart + 64));
  if (!match) return 'text';
  const end = findTagEnd(html, lt + 1);
  if (end === -1) return 'unterminated';
  const name = match[0].toLowerCase();
  return { name, closing, end, empty: VOID_ELEMENTS.has(name) || html[end - 1] === '/' };
}

/** Index after the end tag of raw-text element `name` whose content starts at `from`, or -1. */
function skipRawText(html: string, name: string, from: number): number {
  const close = html.toLowerCase().indexOf(`</${name}`, from);
  if (close === -1) return -1;
  const end = findTagEnd(html, close + 1);
  return end === -1 ? html.length : end + 1;
}

/** Index of the ">" that ends the tag starting before `from`, skipping quoted values. */
function findTagEnd(html: string, from: number): number {
  let quote: string | null = null;
  for (let j = from; j < html.length; j++) {
    const c = html[j];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '>') {
      return j;
    }
  }
  return -1;
}

/**
 * When `html` is exactly one element (with only whitespace and comments
 * around it), the index of the ">" ending its start tag; otherwise -1.
 */
export function singleRootTagEnd(html: string): number {
  const shape = scanRootShape(html);
  return shape.balanced && shape.elements === 1 && !shape.text ? shape.firstTagEnd : -1;
}
