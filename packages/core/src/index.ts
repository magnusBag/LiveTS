/**
 * LiveTS Core - TypeScript API layer for the LiveTS framework
 *
 * This module provides the main exports for the LiveTS framework,
 * including the LiveView base class, server setup, and utilities.
 */

export { LiveView, LiveComponent } from './live-view';
export type {
  TimerHandle,
  LiveViewMember,
  LiveViewHost,
  LiveViewClock,
  EffectCallbackOptions,
  ChildKey,
  SlotContent,
  Slots,
  LiveComponentClass
} from './live-view';
export {
  EffectRuntime,
  EffectViolationError,
  EffectConfigError,
  MemoryDb,
  validateEffect,
  validateEffects,
  describeViolation,
  currentEffectScope,
  type EffectsOptions,
  type EffectsMode,
  type EffectPhase,
  type EffectSource,
  type EffectUse,
  type EffectViolation,
  type EffectErrorCode,
  type EffectCall,
  type EffectInterceptor,
  type EffectCapabilities,
  type EffectFs,
  type EffectScope,
  type ResourceAdapter,
  type ResourceClient,
  type MemoryTable,
  type MemoryRow,
  type FetchLike
} from './effects';
export { installAmbientInterception, isAmbientInterceptionInstalled } from './effects-ambient';
export * from './pubsub';
export {
  Presence,
  PresenceError,
  type PresenceOptions,
  type PresenceEntry,
  type PresenceMeta,
  type PresenceMetaInfo,
  type PresenceDiff,
  type PresenceListener
} from './presence';
export { LiveTSServer, DEFAULT_ASYNC_DIFF_THRESHOLD } from './server';
export { ComponentRenderer } from './renderer';
export { ComponentTaskQueue } from './component-queue';
export { buildPatchFrame, createRustEngine } from './native';
export * from './types';
export * from './decorators';
export * from './utils';
export * from './protocol';
export {
  ERROR_CODES,
  ERRORS_DOC_URL,
  DEFAULT_ERROR_LOG,
  LiveTSError,
  createErrorReporter,
  didYouMean,
  editDistance,
  errorDocsUrl,
  formatErrorRecord,
  toErrorRecord,
  type ErrorCode,
  type ErrorCodeInfo,
  type ErrorLevel,
  type ErrorRecord,
  type ErrorReport,
  type ErrorReporter,
  type ErrorReporterOptions
} from './errors';
export {
  checkTemplate,
  TS_ON_EVENTS,
  TS_ON_MODIFIERS,
  type TemplateFinding
} from './template-check';
export { MemoryStateStore } from './state-store';
export {
  defineStore,
  // Internal: @magnusbag/livets-testing gives each TestView its own hub
  StoreHub,
  type StoreDefinition,
  type StoreHandle,
  type StoreValue,
  type StoreOptions,
  type StoreScope,
  type StoreAction,
  type StoreActions,
  type BoundStoreActions
} from './store';
export * from './rate-limit';
export * from './metrics';
export * from './metrics-prometheus';
export * from './metrics-otel';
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
  ErrorRecord as TraceErrorRecord,
  MarkRecord,
  TruncatedRecord,
  TraceRedactor,
  RecordOptions
} from './trace';
export {
  LiveTSCheckError,
  isLiveTSCheckError,
  isStandardSchema,
  defaultChecksEnabled,
  type StandardSchemaV1,
  type InferInput,
  type InferOutput,
  type Invariants,
  type CheckKind,
  type CheckIssue
} from './checks';
export {
  DevServerRunningError,
  readDevLock,
  devLockPath,
  findProjectRoot,
  type DevLockInfo
} from './dev-lock';
export { DevFileStateStore, defaultDevStateFile, stateShapeMismatch } from './dev-state';
export { DEV_STATUS_PATH, type DevStatus } from './dev';
export { DevRunner, type DevRunnerOptions } from './dev-runner';
