/**
 * File uploads over HTTP (the WebSocket broker caps messages at 64 KiB).
 *
 * Flow: a component declares an upload with `this.allowUpload(name, config)`;
 * `<input type="file" ts-upload="name">` makes the client POST the selected
 * files as multipart/form-data to `/livets/upload/:componentId/:name`, sending
 * the component's join token in the `X-LiveTS-Token` header. The server
 * streams each file to a fresh temp directory while enforcing the limits,
 * then runs `handleUpload(name, files)` on the per-component event queue,
 * re-renders and pushes the patch over the WebSocket. Temp files are deleted
 * when the handler returns (move/copy them inside the handler to keep them).
 *
 * This module holds the transport-independent parts: config validation,
 * filename sanitizing, accept matching and the streaming multipart receiver.
 */

import Busboy from 'busboy';
import { createWriteStream } from 'fs';
import { join } from 'path';
import { Readable, Transform, type TransformCallback } from 'stream';
import { pipeline } from 'stream/promises';
import { LiveTSError } from './errors';

export interface UploadConfig {
  /**
   * Allowed file types: extensions (`.png`), exact MIME types (`image/png`)
   * or MIME wildcards (`image/*`). A file is accepted if it matches any entry.
   * Required: there is no "accept everything" default.
   */
  accept: string[];
  /** Max bytes per file (default 8 MB). Enforced while streaming. */
  maxFileSize?: number;
  /** Max files per upload request (default 1). */
  maxEntries?: number;
}

export interface ResolvedUploadConfig {
  accept: string[];
  maxFileSize: number;
  maxEntries: number;
}

/** A received file, passed to `LiveView.handleUpload`. */
export interface UploadedFile {
  /** Sanitized client filename, for display only. Never use it as a path. */
  name: string;
  /** Size in bytes. */
  size: number;
  /** Client-declared MIME type (lowercased). Not verified against the content. */
  type: string;
  /** Server-chosen temp file path; deleted after the handler returns. */
  path: string;
}

export class UploadError extends Error {
  constructor(
    readonly status: 400 | 403 | 413 | 415 | 500,
    message: string
  ) {
    super(message);
    this.name = 'UploadError';
  }
}

export const DEFAULT_MAX_FILE_SIZE = 8_000_000;
export const DEFAULT_MAX_ENTRIES = 1;
/** Multipart framing allowance on top of the file bytes (boundaries, part headers). */
const MULTIPART_OVERHEAD = 16 * 1024;
const PER_ENTRY_OVERHEAD = 2 * 1024;
/** After a rejection, read and discard at most this much so the client gets the response. */
const DRAIN_LIMIT = 16 * 1024 * 1024;
const MAX_FILENAME_LENGTH = 200;

const UPLOAD_NAME = /^[A-Za-z0-9_-]{1,64}$/;

export function isValidUploadName(name: unknown): name is string {
  return typeof name === 'string' && UPLOAD_NAME.test(name);
}

export function resolveUploadConfig(name: string, config: UploadConfig): ResolvedUploadConfig {
  if (!isValidUploadName(name)) {
    throw new LiveTSError({
      code: 'LTS0019',
      message: `allowUpload: invalid upload name '${String(name)}' (use [A-Za-z0-9_-]).`
    });
  }
  if (!config || !Array.isArray(config.accept) || config.accept.length === 0) {
    throw new LiveTSError({
      code: 'LTS0019',
      message: `allowUpload('${name}'): 'accept' must be a non-empty array.`
    });
  }
  const accept = config.accept.map(entry => {
    const a = String(entry).trim().toLowerCase();
    if (!/^\.[a-z0-9][a-z0-9._+-]*$/.test(a) && !/^[a-z0-9.+-]+\/(\*|[a-z0-9.+-]+)$/.test(a)) {
      throw new LiveTSError({
        code: 'LTS0019',
        message: `allowUpload('${name}'): invalid accept entry '${String(entry)}'.`
      });
    }
    return a;
  });
  const maxFileSize = config.maxFileSize ?? DEFAULT_MAX_FILE_SIZE;
  const maxEntries = config.maxEntries ?? DEFAULT_MAX_ENTRIES;
  if (!Number.isSafeInteger(maxFileSize) || maxFileSize <= 0) {
    throw new LiveTSError({
      code: 'LTS0019',
      message: `allowUpload('${name}'): maxFileSize must be a positive integer.`
    });
  }
  if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0 || maxEntries > 100) {
    throw new LiveTSError({
      code: 'LTS0019',
      message: `allowUpload('${name}'): maxEntries must be an integer in 1..100.`
    });
  }
  return { accept, maxFileSize, maxEntries };
}

/**
 * Reduces a client-supplied filename to a safe display name: drops any
 * directory part (both separators), control and bidi-override characters,
 * leading dots, and caps the length. The result is never used as a path.
 */
export function sanitizeFilename(raw: unknown): string {
  let name = typeof raw === 'string' ? raw : '';
  name = name.split(/[/\\]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  name = name.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '');
  name = name.replace(/^[.\s]+/, '').trim();
  if (name.length > MAX_FILENAME_LENGTH) {
    const ext = extensionOf(name);
    name = name.slice(0, MAX_FILENAME_LENGTH - ext.length) + ext;
  }
  return name || 'upload';
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot).toLowerCase() : '';
}

/** True if the (sanitized) filename or the MIME type matches an accept entry. */
export function isAccepted(config: ResolvedUploadConfig, filename: string, mime: string): boolean {
  const ext = extensionOf(filename);
  const type = mime.toLowerCase();
  return config.accept.some(entry => {
    if (entry.startsWith('.')) return ext === entry;
    if (entry.endsWith('/*')) return type.startsWith(entry.slice(0, -1));
    return type === entry;
  });
}

/** Upper bound for the whole request body under a config. */
export function maxBodySize(config: ResolvedUploadConfig): number {
  return config.maxEntries * (config.maxFileSize + PER_ENTRY_OVERHEAD) + MULTIPART_OVERHEAD;
}

/** Counts bytes flowing through and fails once `limit` is exceeded. */
class ByteLimit extends Transform {
  total = 0;
  constructor(private readonly limit: number) {
    super();
  }
  _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    this.total += chunk.length;
    if (this.total > this.limit) {
      cb(new UploadError(413, 'Upload too large'));
      return;
    }
    cb(null, chunk);
  }
}

/** Reads and discards the rest of a body (bounded) so the response can be delivered. */
function drain(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  let drained = 0;
  const step = (): void => {
    reader.read().then(
      ({ done, value }) => {
        if (done) return;
        drained += value?.length ?? 0;
        if (drained > DRAIN_LIMIT) {
          reader.cancel().catch(() => {});
          return;
        }
        step();
      },
      () => {}
    );
  };
  step();
}

/**
 * Streams a multipart/form-data request into `dir`, enforcing the config.
 * Files are written to `dir/<index>`; the client filename is never part of a
 * path. Rejects with an UploadError (413 too large, 415 type not accepted,
 * 400 malformed / too many files / no file). The caller owns `dir`.
 */
export async function receiveUpload(
  request: Request,
  config: ResolvedUploadConfig,
  dir: string
): Promise<UploadedFile[]> {
  const contentType = request.headers.get('content-type') ?? '';
  if (!/^multipart\/form-data\s*;/i.test(contentType)) {
    throw new UploadError(400, 'Expected multipart/form-data');
  }
  const limit = maxBodySize(config);
  const declared = request.headers.get('content-length');
  if (declared !== null && Number(declared) > limit) {
    if (request.body) drain(request.body.getReader());
    throw new UploadError(413, 'Upload too large');
  }
  if (!request.body) {
    throw new UploadError(400, 'Empty body');
  }

  let busboy: Busboy.Busboy;
  try {
    busboy = Busboy({
      headers: { 'content-type': contentType },
      limits: {
        // busboy reports 'limit' on *reaching* fileSize; +1 so exactly maxFileSize is allowed
        fileSize: config.maxFileSize + 1,
        files: config.maxEntries,
        fields: 8,
        fieldSize: 1024,
        parts: config.maxEntries + 8,
        headerPairs: 16
      }
    });
  } catch {
    throw new UploadError(400, 'Malformed multipart request');
  }

  const reader = request.body.getReader();
  const source = new Readable({
    read() {
      reader.read().then(
        ({ done, value }) => this.push(done ? null : Buffer.from(value)),
        err => this.destroy(err)
      );
    }
  });
  const counter = new ByteLimit(limit);

  return new Promise<UploadedFile[]>((resolve, reject) => {
    const files: UploadedFile[] = [];
    const writes: Promise<void>[] = [];
    let settled = false;

    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      source.unpipe(counter);
      counter.unpipe(busboy);
      source.destroy();
      busboy.removeAllListeners();
      busboy.on('error', () => {});
      drain(reader);
      reject(
        error instanceof UploadError ? error : new UploadError(400, 'Malformed multipart request')
      );
    };

    busboy.on('file', (_field, stream, info) => {
      if (settled) {
        stream.resume();
        return;
      }
      const rawName = info.filename;
      if (rawName === undefined || rawName === '') {
        // An empty <input type=file> still sends a part with no filename.
        stream.resume();
        return;
      }
      const name = sanitizeFilename(rawName);
      const type = String(info.mimeType || 'application/octet-stream').toLowerCase();
      if (!isAccepted(config, name, type)) {
        stream.resume();
        fail(new UploadError(415, `File type not accepted: ${name}`));
        return;
      }
      const path = join(dir, String(files.length));
      const entry: UploadedFile = { name, size: 0, type, path };
      files.push(entry);
      stream.on('data', (chunk: Buffer) => {
        entry.size += chunk.length;
      });
      stream.on('limit', () => {
        fail(new UploadError(413, `File too large: ${name}`));
      });
      writes.push(
        pipeline(stream, createWriteStream(path, { flags: 'wx', mode: 0o600 })).catch(err => {
          fail(err);
        })
      );
    });
    busboy.on('filesLimit', () => fail(new UploadError(400, 'Too many files')));
    busboy.on('partsLimit', () => fail(new UploadError(400, 'Too many parts')));
    busboy.on('fieldsLimit', () => fail(new UploadError(400, 'Too many fields')));
    busboy.on('error', fail);
    counter.on('error', fail);
    source.on('error', fail);
    busboy.on('close', () => {
      Promise.all(writes).then(() => {
        if (settled) return;
        if (files.length === 0) {
          fail(new UploadError(400, 'No file received'));
          return;
        }
        settled = true;
        resolve(files);
      }, fail);
    });

    source.pipe(counter).pipe(busboy);
  });
}
