/**
 * Optional Rust core (@magnusbag/livets-rust-core): the HTML differ and the
 * WebSocket broker. Loaded with require so a missing binary is not fatal.
 */

import type { LiveTsEngine, LiveTsWebSocketBroker } from '@magnusbag/livets-rust-core';
import { encodePatchFrame } from './protocol';
import { defaultErrorReporter } from './errors';

export let RustEngine: typeof LiveTsEngine | null = null;
export let RustBroker: typeof LiveTsWebSocketBroker | null = null;

try {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const rustCore = require('@magnusbag/livets-rust-core');
  RustEngine = rustCore.LiveTsEngine; // Note: lowercase 's' in generated binding
  RustBroker = rustCore.LiveTsWebSocketBroker;
} catch (error) {
  defaultErrorReporter.report({
    code: 'LTS0301',
    message:
      'The Rust core (@magnusbag/livets-rust-core) could not be loaded; using the JavaScript fallback.',
    error
  });
}

/** A new Rust engine, or undefined when the native module is unavailable. */
export function createRustEngine(): LiveTsEngine | undefined {
  return RustEngine ? new RustEngine() : undefined;
}

/**
 * Builds the wire-protocol v2 patch frame (`["p", componentId, patches]`) that
 * turns `oldHtml` into `newHtml`, or null if nothing changed. Uses the Rust
 * differ when `engine` is given; otherwise (or if it fails) replaces the
 * whole component root. A differ failure goes to `onDiffError` (default: a
 * console warning).
 */
export function buildPatchFrame(
  engine: LiveTsEngine | undefined,
  componentId: string,
  oldHtml: string,
  newHtml: string,
  onDiffError: (error: unknown) => void = e =>
    console.warn('Rust diff failed, falling back to full replace:', e)
): string | null {
  if (engine) {
    try {
      return engine.renderComponentMessage(componentId, oldHtml, newHtml);
    } catch (e) {
      onDiffError(e);
    }
  }
  if (oldHtml === newHtml) return null;
  // Full replace of the component root ("" target); newHtml includes the root element.
  return encodePatchFrame(componentId, [['e', '', newHtml]]);
}
