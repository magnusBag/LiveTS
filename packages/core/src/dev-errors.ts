/**
 * Finds where a reload failed (file and line) in an error's stack or in a
 * crashed process's stderr, for the one-line `[livets] reload failed` status.
 */

import { isAbsolute, relative, sep } from 'path';
import { fileURLToPath } from 'url';

export interface ReloadErrorLocation {
  /** Path relative to `cwd` (absolute if outside it); undefined if unknown. */
  file?: string;
  line?: number;
  message: string;
}

// esbuild / tsx transform errors: "/abs/file.ts:3:4: ERROR: Expected ..."
const ESBUILD_RE = /^\s*(.+?):(\d+):(\d+): ERROR: (.+)$/m;
// Node's header above a syntax / load error: "/abs/file.ts:2" on its own line
const NODE_HEADER_RE = /^((?:file:\/\/)?\/[^\s:]+|[A-Za-z]:\\[^:]+):(\d+)$/m;
// "TypeError: boom", "Error [TransformError]: Transform failed ..."
const ERROR_LINE_RE =
  /^\s*(?:Uncaught )?((?:[A-Z]\w*)?(?:Error|Exception)\w*)(?: \[\w+\])?: (.+)$/m;
// Stack frames: "at fn (/abs/file.ts:12:5)" or "at /abs/file.ts:12:5"
const FRAME_RE =
  /^\s*at (?:.*?\()?((?:file:\/\/)?(?:\/|[A-Za-z]:\\)[^():]+?)(?:\?[^:()]*)?:(\d+):\d+\)?$/gm;

function toPath(raw: string): string {
  const clean = raw.replace(/\?[^:]*$/, '');
  if (clean.startsWith('file://')) {
    try {
      return fileURLToPath(clean);
    } catch {
      return clean;
    }
  }
  return clean;
}

function display(path: string, cwd: string): string {
  const abs = toPath(path);
  if (!isAbsolute(abs)) return abs;
  const rel = relative(cwd, abs);
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel.split(sep).join('/') : abs;
}

function inProject(path: string, cwd: string): boolean {
  const abs = toPath(path);
  return (
    isAbsolute(abs) &&
    !abs.includes(`${sep}node_modules${sep}`) &&
    !relative(cwd, abs).startsWith('..')
  );
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 300);
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.stack ?? `${error.name}: ${error.message}`;
  return typeof error === 'string' ? error : String(error);
}

/** "TypeError: boom" from the text, else the error's message, else the first line. */
function errorMessage(error: unknown, text: string): string {
  const errorLine = ERROR_LINE_RE.exec(text);
  if (errorLine) return oneLine(`${errorLine[1]}: ${errorLine[2]}`);
  if (error instanceof Error) return oneLine(error.message);
  return oneLine(text.split('\n').find(l => l.trim()) ?? 'unknown error');
}

/** Locates an error given as an Error, a stack string or a process's stderr. */
export function locateReloadError(error: unknown, cwd = process.cwd()): ReloadErrorLocation {
  const text = errorText(error);

  const esbuild = ESBUILD_RE.exec(text);
  if (esbuild) {
    return {
      file: display(esbuild[1]!, cwd),
      line: Number(esbuild[2]),
      message: oneLine(esbuild[4]!)
    };
  }

  const message = errorMessage(error, text);

  const header = NODE_HEADER_RE.exec(text);
  if (header && inProject(header[1]!, cwd)) {
    return { file: display(header[1]!, cwd), line: Number(header[2]), message };
  }

  for (const frame of text.matchAll(FRAME_RE)) {
    if (inProject(frame[1]!, cwd)) {
      return { file: display(frame[1]!, cwd), line: Number(frame[2]), message };
    }
  }
  return { message };
}

/** `file:line` (or `file`, or the fallback) for the status line. */
export function formatLocation(loc: ReloadErrorLocation, fallbackFile?: string): string {
  const file = loc.file ?? fallbackFile ?? '?';
  return loc.line !== undefined && loc.file ? `${file}:${loc.line}` : file;
}
