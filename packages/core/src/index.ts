/**
 * LiveTS Core - TypeScript API layer for the LiveTS framework
 *
 * This module provides the main exports for the LiveTS framework,
 * including the LiveView base class, server setup, and utilities.
 */

export { LiveView } from './live-view';
export { LiveTSServer } from './server';
export { ComponentRenderer } from './renderer';
export * from './types';
export * from './decorators';
export * from './utils';
export * from './protocol';
export {
  type UploadConfig,
  type UploadedFile,
  sanitizeFilename,
  DEFAULT_MAX_FILE_SIZE,
  DEFAULT_MAX_ENTRIES
} from './uploads';
