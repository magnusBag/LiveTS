/**
 * Utility functions for LiveTS
 */

// ---------------------------------------------------------------------------
// HTML templating
// ---------------------------------------------------------------------------

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#039;'
};

/**
 * Escapes HTML to prevent XSS attacks. Safe in both text and quoted-attribute
 * context (escapes `&`, `<`, `>`, `"` and `'`).
 *
 * Accepts any value: `null`/`undefined` become `''`, everything else is
 * converted with `String(value)` before escaping.
 */
export function escapeHtml(unsafe: unknown): string {
  if (unsafe === null || unsafe === undefined) return '';
  return String(unsafe).replace(/[&<>"']/g, ch => HTML_ESCAPES[ch] as string);
}

/**
 * Marker for HTML that must not be escaped again. `Symbol.for` so that two
 * copies of this package in one process still recognise each other's output.
 */
const SAFE_HTML_MARKER = Symbol.for('livets.safeHtml');

/**
 * The type of trusted HTML produced by `html``` and `raw()`.
 *
 * It is typed as a `string` (plus a brand) so it can be returned from
 * `LiveView.render(): string` and passed anywhere a string is expected. At
 * runtime it is a `SafeHtml` (a `String` object), so every string method,
 * template-literal interpolation, `+` concatenation and `JSON.stringify` work
 * as for a primitive string. Differences: `typeof` is `'object'`, `===`
 * against a primitive is `false`, and an empty result is truthy. Call
 * `String(value)` to get a primitive.
 */
export type Html = string & { readonly __livetsSafeHtml: true };

/**
 * Runtime representation of trusted HTML. Prefer `html``` or `raw()` over
 * constructing this directly.
 */
export class SafeHtml extends String {
  readonly [SAFE_HTML_MARKER] = true;
}

/**
 * Returns true if `value` is trusted HTML produced by `html``` or `raw()`.
 */
export function isSafeHtml(value: unknown): value is Html {
  return (
    value instanceof SafeHtml ||
    (typeof value === 'object' && value !== null && (value as any)[SAFE_HTML_MARKER] === true)
  );
}

/**
 * Renders one interpolated value:
 * - `html``` results and `raw()` values are inserted as-is
 * - arrays are flattened recursively, each item rendered by these rules, joined with `''`
 * - `null`, `undefined`, `false` and `true` render as `''` (so `${cond && html`...`}` works)
 * - everything else (strings, numbers incl. `0`, objects) is converted to a string and escaped
 */
function renderValue(value: unknown): string {
  if (value === null || value === undefined || value === false || value === true) {
    return '';
  }
  if (isSafeHtml(value)) {
    return String(value);
  }
  if (Array.isArray(value)) {
    let out = '';
    for (const item of value) out += renderValue(item);
    return out;
  }
  return escapeHtml(value);
}

/**
 * Tagged template for rendering HTML. Interpolated values are escaped unless
 * they are themselves `html``` results or `raw()` values, so templates nest
 * and lists of templates render correctly:
 *
 * ```ts
 * html`<ul>${items.map(i => html`<li>${i.name}</li>`)}</ul>`
 * html`${isAdmin && html`<button>Delete</button>`}`
 * ```
 *
 * Interpolation rules: `html``` results and `raw()` values are inserted
 * as-is; arrays are flattened recursively and joined with `''`; `null`,
 * `undefined`, `false` and `true` render as `''`; everything else (strings,
 * numbers including `0`, objects) is stringified and escaped. Note that escaping covers text
 * and quoted attribute values; it does not make values safe inside
 * `<script>`, `style`, unquoted attributes, or URL attributes such as `href`
 * (`javascript:` URLs are not filtered).
 */
export function html(strings: TemplateStringsArray, ...values: unknown[]): Html {
  let result = strings[0] ?? '';
  for (let i = 0; i < values.length; i++) {
    result += renderValue(values[i]) + (strings[i + 1] ?? '');
  }
  return new SafeHtml(result) as unknown as Html;
}

/**
 * Marks a string as trusted HTML so `html``` inserts it without escaping.
 * Only use this for HTML you control — never for user input.
 */
export function raw(html: unknown): Html {
  if (isSafeHtml(html)) return html;
  return new SafeHtml(html === null || html === undefined ? '' : String(html)) as unknown as Html;
}

/**
 * Values accepted by `classNames`.
 */
export type ClassValue =
  | string
  | number
  | bigint
  | boolean
  | null
  | undefined
  | Record<string, unknown>
  | readonly ClassValue[];

/**
 * Builds a CSS class string (clsx-like). Accepts strings, objects of
 * `{ className: condition }`, and (nested) arrays of these; falsy values are
 * skipped.
 *
 * ```ts
 * classNames('btn', { active: isActive }, [isLarge && 'btn-lg'])
 * ```
 */
export function classNames(...classes: ClassValue[]): string {
  const out: string[] = [];
  const add = (value: ClassValue): void => {
    if (!value) return;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') {
      out.push(String(value));
    } else if (Array.isArray(value)) {
      for (const item of value) add(item);
    } else if (typeof value === 'object') {
      for (const [className, condition] of Object.entries(value)) {
        if (condition) out.push(className);
      }
    }
  };
  for (const value of classes) add(value);
  return out.join(' ');
}

/**
 * Debounces a function call
 */
export function debounce<T extends (...args: any[]) => any>(
  func: T,
  wait: number
): (...args: Parameters<T>) => void {
  let timeout: NodeJS.Timeout;

  return (...args: Parameters<T>) => {
    clearTimeout(timeout);
    timeout = setTimeout(() => func(...args), wait);
  };
}

/**
 * Throttles a function call
 */
export function throttle<T extends (...args: any[]) => any>(
  func: T,
  limit: number
): (...args: Parameters<T>) => void {
  let inThrottle: boolean;

  return (...args: Parameters<T>) => {
    if (!inThrottle) {
      func(...args);
      inThrottle = true;
      setTimeout(() => (inThrottle = false), limit);
    }
  };
}

/**
 * Deep merges two objects
 */
export function deepMerge<T extends Record<string, any>>(target: T, source: Partial<T>): T {
  const result = { ...target };

  for (const key in source) {
    if (Object.prototype.hasOwnProperty.call(source, key)) {
      const sourceValue = source[key];
      const targetValue = result[key];

      if (
        sourceValue &&
        typeof sourceValue === 'object' &&
        !Array.isArray(sourceValue) &&
        targetValue &&
        typeof targetValue === 'object' &&
        !Array.isArray(targetValue)
      ) {
        result[key] = deepMerge(targetValue, sourceValue);
      } else {
        result[key] = sourceValue as T[Extract<keyof T, string>];
      }
    }
  }

  return result;
}

/**
 * Validates that a string is a valid CSS selector
 */
export function isValidSelector(selector: string): boolean {
  if (typeof document === 'undefined') {
    // Server-side: basic validation
    return selector.length > 0 && !selector.includes('<');
  }

  try {
    document.querySelector(selector);
    return true;
  } catch {
    return false;
  }
}

/**
 * Extracts data attributes from an element
 */
export function extractDataAttributes(attributes: Record<string, string>): Record<string, any> {
  const data: Record<string, any> = {};

  for (const [key, value] of Object.entries(attributes)) {
    if (key.startsWith('data-')) {
      const dataKey = key.slice(5); // Remove 'data-' prefix

      // Try to parse as JSON, fallback to string
      try {
        data[dataKey] = JSON.parse(value);
      } catch {
        data[dataKey] = value;
      }
    }
  }

  return data;
}

/**
 * Generates a unique ID
 */
export function generateId(prefix = 'livets'): string {
  return `${prefix}-${Math.random().toString(36).substr(2, 9)}`;
}

/**
 * Checks if code is running in the browser
 */
export function isBrowser(): boolean {
  return (
    typeof globalThis !== 'undefined' &&
    typeof (globalThis as any).window !== 'undefined' &&
    typeof (globalThis as any).document !== 'undefined'
  );
}

/**
 * Checks if code is running on the server
 */
export function isServer(): boolean {
  return !isBrowser();
}

/**
 * Calculates size savings from using compact format
 */
export function calculateSavings(
  verbose: any[],
  compact: string[]
): {
  verboseSize: number;
  compactSize: number;
  savings: number;
  percentage: number;
} {
  const verboseSize = JSON.stringify(verbose).length;
  const compactSize = compact.length;
  const savings = verboseSize - compactSize;
  const percentage = Math.round((savings / verboseSize) * 100);

  return { verboseSize, compactSize, savings, percentage };
}
