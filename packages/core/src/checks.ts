/**
 * Components as checkable state machines: schemas, invariants and the
 * pure-render check. See docs/design/state-machines.md.
 *
 * Schemas are anything that implements Standard Schema v1
 * (https://standardschema.dev): zod 4, valibot 1, arktype 2, ... The
 * interface is inlined below so core depends on no schema library.
 */

// ===== Standard Schema v1 (inlined from @standard-schema/spec) =====

/** A schema that implements Standard Schema v1 (zod, valibot, arktype, ...). */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly '~standard': StandardSchemaV1.Props<Input, Output>;
}

// eslint-disable-next-line @typescript-eslint/no-namespace
export declare namespace StandardSchemaV1 {
  export interface Props<Input = unknown, Output = Input> {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (value: unknown) => Result<Output> | Promise<Result<Output>>;
    readonly types?: Types<Input, Output> | undefined;
  }
  export type Result<Output> = SuccessResult<Output> | FailureResult;
  export interface SuccessResult<Output> {
    readonly value: Output;
    readonly issues?: undefined;
  }
  export interface FailureResult {
    readonly issues: ReadonlyArray<Issue>;
  }
  export interface Issue {
    readonly message: string;
    readonly path?: ReadonlyArray<PropertyKey | PathSegment> | undefined;
  }
  export interface PathSegment {
    readonly key: PropertyKey;
  }
  export interface Types<Input = unknown, Output = Input> {
    readonly input: Input;
    readonly output: Output;
  }
}

/** The type a schema accepts: `InferInput<typeof Schema>`. */
export type InferInput<S extends StandardSchemaV1> = NonNullable<S['~standard']['types']>['input'];

/** The type a schema produces (what handlers receive): `InferOutput<typeof Schema>`. */
export type InferOutput<S extends StandardSchemaV1> = NonNullable<
  S['~standard']['types']
>['output'];

/**
 * Rules that must hold for a component's state after every handler, by name:
 *
 * ```ts
 * static invariants: Invariants<State> = { nonNegative: s => s.count >= 0 };
 * ```
 */
export type Invariants<State> = Record<string, (state: Readonly<State>) => boolean>;

export function isStandardSchema(value: unknown): value is StandardSchemaV1 {
  return (
    !!value &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as Partial<StandardSchemaV1>)['~standard']?.validate === 'function'
  );
}

// ===== Errors =====

/**
 * What a check found:
 *  - `payload`: an event payload did not match its `@Event({ payload })` schema
 *  - `state`: the state did not match `static stateSchema`
 *  - `invariant`: one of `static invariants` returned false (or threw)
 *  - `impure-render`: `render()` was not a pure function of the state
 */
export type CheckKind = 'payload' | 'state' | 'invariant' | 'impure-render';

export interface CheckIssue {
  /** Dotted path into the payload or state, e.g. `target.value`, `items[2].done`; '' for the root. */
  path: string;
  message: string;
}

export interface LiveTSCheckErrorDetails {
  kind: CheckKind;
  /** Component class name. */
  component: string;
  /** What ran before the check, e.g. `event 'decrement'`, `mount()`. */
  trigger: string;
  /** Event name, when the check followed (or guarded) a client event. */
  event?: string;
  /** Name of the failed invariant (kind `invariant`). */
  invariant?: string;
  issues: CheckIssue[];
  /** One-line fix. */
  fix: string;
}

/**
 * Thrown by LiveTS's development checks (payload/state schemas, invariants,
 * pure render). The message names the component, the event, the failing path
 * and a fix; the same facts are fields for tools.
 */
export class LiveTSCheckError extends Error implements LiveTSCheckErrorDetails {
  readonly kind: CheckKind;
  readonly component: string;
  readonly trigger: string;
  readonly event?: string;
  readonly invariant?: string;
  readonly issues: CheckIssue[];
  readonly fix: string;

  constructor(details: LiveTSCheckErrorDetails, headline: string) {
    const issueLines = details.issues.map(
      i => `  - ${i.path === '' ? '(root)' : i.path}: ${i.message}`
    );
    super([headline, ...issueLines, `  Fix: ${details.fix}`].join('\n'));
    this.name = 'LiveTSCheckError';
    this.kind = details.kind;
    this.component = details.component;
    this.trigger = details.trigger;
    this.event = details.event;
    this.invariant = details.invariant;
    this.issues = details.issues;
    this.fix = details.fix;
  }
}

export function isLiveTSCheckError(error: unknown): error is LiveTSCheckError {
  return error instanceof LiveTSCheckError;
}

// ===== Helpers used by LiveView =====

/**
 * Whether development checks (state schema, invariants, pure render) run by
 * default: `LIVETS_CHECKS=1|0` if set, else on unless NODE_ENV=production.
 * Payload validation always runs. @magnusbag/livets-testing turns checks on.
 */
export function defaultChecksEnabled(): boolean {
  const flag = typeof process !== 'undefined' ? process.env?.LIVETS_CHECKS : undefined;
  if (flag === '1' || flag === 'true') return true;
  if (flag === '0' || flag === 'false') return false;
  return typeof process === 'undefined' || process.env?.NODE_ENV !== 'production';
}

/** `['target', 'value']` → `target.value`; numbers as `[2]`. */
export function formatIssuePath(path: StandardSchemaV1.Issue['path']): string {
  if (!path || path.length === 0) return '';
  let out = '';
  for (const segment of path) {
    const key =
      typeof segment === 'object' && segment !== null
        ? (segment as StandardSchemaV1.PathSegment).key
        : segment;
    if (typeof key === 'number') out += `[${key}]`;
    else if (typeof key === 'string' && /^[A-Za-z_$][\w$]*$/.test(key))
      out += out === '' ? key : `.${key}`;
    else out += `[${JSON.stringify(String(key))}]`;
  }
  return out;
}

export function toCheckIssues(issues: ReadonlyArray<StandardSchemaV1.Issue>): CheckIssue[] {
  return issues.map(issue => ({ path: formatIssuePath(issue.path), message: issue.message }));
}

/** JSON of `value` for before/after comparison, or undefined if it cannot be serialised. */
export function stateSnapshot(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

/** Short, readable JSON for error messages. */
export function previewJson(value: unknown, max = 300): string {
  const json = stateSnapshot(value) ?? String(value);
  return json.length > max ? `${json.slice(0, max)}…` : json;
}

/** Where two strings first differ, with some context, for impure-render messages. */
export function describeFirstDifference(a: string, b: string): string {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const from = Math.max(0, i - 30);
  const clip = (s: string): string => JSON.stringify(s.slice(from, i + 30));
  return `first render …${clip(a)}…, second render …${clip(b)}… (character ${i})`;
}
