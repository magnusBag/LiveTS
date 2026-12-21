/**
 * Turns a session trace into a regression test: a node:test file that embeds
 * the trace and replays it with assertReplays().
 */

import { isTraceInput, type TraceHeader, type TraceRecord } from '@magnusbag/livets-core';
import { describeInput, loadTrace, replay, type ReplayOptions, type TraceSource } from './replay';

export interface RegressionTestOptions {
  /** Module specifier the test imports the component from, e.g. './counter-component'. */
  importFrom: string;
  /** Exported name of the component class. Default: the trace's component name. */
  exportName?: string;
  /** Test title. Default: "replays <component> session <id>". */
  title?: string;
  /**
   * Component class(es) to replay with now. When given, the trace's checks are
   * replaced by what the current code produces (after a fix, the test then
   * asserts the fixed behaviour); otherwise the recorded checks are kept.
   */
  components?: ReplayOptions['components'];
  /** Module the test imports assertReplays from. Default '@magnusbag/livets-testing'. */
  testingModule?: string;
}

/**
 * Returns the source of a test file that replays the trace. With
 * `components`, the trace is first replayed against the current code and
 * its checks are rebaselined, so the test pins today's (fixed) behaviour and
 * fails at the first step that changes later.
 */
export async function toRegressionTest(
  source: TraceSource,
  options: RegressionTestOptions
): Promise<string> {
  let records = loadTrace(source);
  const header = records[0] as TraceHeader;
  const notes: string[] = [];
  if (options.components) {
    const result = await replay(records, { components: options.components, mode: 'rebaseline' });
    if (result.divergence) {
      notes.push(
        `The recording first differed from the code this test was generated with at step ${result.divergence.seq}`,
        `(${describeInput(result.divergence.input)}, ${result.divergence.kind}); the checks below are the new behaviour.`
      );
    }
    records = result.records ?? records;
  }
  // Stacks hold machine-specific paths and are not compared
  records = records.map(r =>
    r.t === 'error' ? { t: 'error', seq: r.seq, message: r.message } : r
  );

  const exportName = options.exportName ?? header.component;
  const title =
    options.title ?? `replays ${header.component} session ${header.componentId.slice(0, 8)}`;
  const inputs = records.filter(isTraceInput).length;
  const testing = options.testingModule ?? '@magnusbag/livets-testing';

  const lines = [
    `// Regression test generated from a LiveTS session trace (${header.component},`,
    `// recorded ${header.startedAt} with LiveTS ${header.livets}, ${inputs} inputs).`,
    `// It replays the session and checks state and HTML after every step.`,
    ...notes.map(n => `// ${n}`),
    `import { test } from 'node:test';`,
    `import { assertReplays, type TraceRecord } from '${testing}';`,
    `import { ${exportName} } from '${options.importFrom}';`,
    '',
    'const trace: TraceRecord[] = [',
    ...records.map(r => `  ${JSON.stringify(r satisfies TraceRecord)},`),
    '];',
    '',
    `test(${JSON.stringify(title)}, async () => {`,
    `  await assertReplays(trace, { components: [${exportName}] });`,
    '});',
    ''
  ];
  return lines.join('\n');
}
