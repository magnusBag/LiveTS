/**
 * LiveTS Core - TypeScript API layer for the LiveTS framework
 *
 * This module provides the main exports for the LiveTS framework,
 * including the LiveView base class, server setup, and utilities.
 */

export { LiveView } from './live-view';
export type { TimerHandle, LiveViewMember, LiveViewHost, LiveViewClock } from './live-view';
export * from './pubsub';
export { LiveTSServer } from './server';
export { ComponentRenderer } from './renderer';
export { ComponentTaskQueue } from './component-queue';
export { buildPatchFrame, createRustEngine } from './native';
export * from './types';
export * from './decorators';
export * from './utils';
export * from './protocol';
export { MemoryStateStore } from './state-store';
export type { StateStore } from './state-store';
export { createJoinToken, decodeJoinToken, verifyJoinToken } from './join-token';
export type { MountDescriptor } from './join-token';
export {
  type UploadConfig,
  type UploadedFile,
  sanitizeFilename,
  DEFAULT_MAX_FILE_SIZE,
  DEFAULT_MAX_ENTRIES
} from './uploads';
export {
  EventContext,
  installNondeterminismGuard,
  isNondeterminismGuardInstalled,
  runInComponentScope,
  realNow,
  realRandom,
  _setNondeterminismWarningSink
} from './event-context';
export type { InputTap, NondeterministicKind } from './event-context';
export {
  TRACE_VERSION,
  LIVETS_VERSION,
  DEFAULT_REDACT_KEYS,
  REDACTED,
  parseTrace,
  stringifyTrace,
  isTraceInput,
  stableStringify,
  checksumState,
  checksumHtml,
  normalizeHtml,
  createRedactor
} from './trace';
export type {
  TraceRecord,
  TraceInput,
  TraceHeader,
  TraceSnapshots,
  MountRecord,
  EventRecord,
  TimerRecord,
  MessageRecord,
  UploadRecord,
  UnmountRecord,
  NondeterministicRecord,
  CheckRecord,
  ErrorRecord,
  MarkRecord,
  TruncatedRecord,
  TraceRedactor,
  RecordOptions
} from './trace';
