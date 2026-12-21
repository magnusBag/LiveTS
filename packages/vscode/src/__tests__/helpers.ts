import { readFileSync } from 'fs';
import { join } from 'path';
import * as ts from 'typescript';

export const FIXTURES = join(__dirname, '..', '..', 'fixtures');

export function fixture(name: string): ts.SourceFile {
  const fileName = join(FIXTURES, name);
  return ts.createSourceFile(
    fileName,
    readFileSync(fileName, 'utf8'),
    ts.ScriptTarget.Latest,
    true
  );
}

/** A source file from inline text. */
export function source(text: string, fileName = '/inline.ts'): ts.SourceFile {
  return ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
}

/**
 * Position of the `|` in `marker`, where `marker` (without the `|`) occurs
 * exactly once in the file, e.g. at(sf, 'ts-on:click="incr|ement"').
 */
export function at(sf: ts.SourceFile, marker: string, occurrence = 0): number {
  const bar = marker.indexOf('|');
  if (bar === -1) throw new Error(`marker needs a |: ${marker}`);
  const needle = marker.slice(0, bar) + marker.slice(bar + 1);
  let index = -1;
  for (let i = 0; i <= occurrence; i++) {
    index = sf.text.indexOf(needle, index + 1);
    if (index === -1) throw new Error(`marker not found: ${needle}`);
  }
  return index + bar;
}

/** Text a span covers. */
export function textOf(sf: ts.SourceFile, span: { start: number; length: number }): string {
  return sf.text.slice(span.start, span.start + span.length);
}
