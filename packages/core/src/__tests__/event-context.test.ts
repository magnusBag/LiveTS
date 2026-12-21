/**
 * this.ctx (deterministic handler context) and the dev guard that reports
 * direct Date.now() / new Date() / Math.random() in component code.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { LiveView } from '../live-view';
import {
  installNondeterminismGuard,
  runInComponentScope,
  _setNondeterminismWarningSink,
  type InputTap
} from '../event-context';
import { createRedactor, checksumState, checksumHtml, stableStringify } from '../trace';

class Clocky extends LiveView<{ at: number; r: number; id: string }> {
  mount(): void {
    this.setState({ at: this.ctx.now(), r: this.ctx.random(), id: this.ctx.id() });
  }
  render(): string {
    return `<div>${this.state.at}</div>`;
  }
  sloppy(): number {
    return Date.now() + new Date().getTime() + Math.random();
  }
}

after(() => _setNondeterminismWarningSink());

test('ctx returns real values without a tap, and tapped values with one', async () => {
  const plain = new Clocky();
  await plain._mount();
  const s = plain._getStateForTrace() as { at: number; r: number; id: string };
  assert.ok(Math.abs(s.at - Date.now()) < 1000);
  assert.ok(s.r >= 0 && s.r < 1);
  assert.match(s.id, /^[0-9a-f-]{36}$/);

  const seen: string[] = [];
  const tap: InputTap = {
    value<T>(kind: string): T {
      seen.push(kind);
      return ({ now: 42, random: 0.5, id: 'fixed' } as Record<string, unknown>)[kind] as T;
    }
  };
  const tapped = new Clocky();
  tapped._setInputTap(tap);
  await tapped._mount();
  assert.deepEqual(tapped._getStateForTrace(), { at: 42, r: 0.5, id: 'fixed' });
  assert.deepEqual(seen, ['now', 'random', 'id']);
});

test('the guard warns once per component and call, only inside component code', () => {
  const warnings: string[] = [];
  installNondeterminismGuard();
  _setNondeterminismWarningSink(m => warnings.push(m));

  const c = new Clocky();
  // Outside component scope: silent
  c.sloppy();
  assert.equal(warnings.length, 0);

  runInComponentScope(c, 'event', 'tick', () => c.sloppy());
  runInComponentScope(c, 'event', 'tick', () => c.sloppy());
  assert.equal(warnings.length, 3, warnings.join('\n'));
  assert.match(warnings[0]!, /Clocky called Date\.now\(\) in event 'tick'.*this\.ctx\.now\(\)/);
  assert.match(warnings[1]!, /new Date\(\)/);
  assert.match(warnings[2]!, /Math\.random\(\)/);

  // new Date(x) is deterministic and allowed
  runInComponentScope(c, 'render', undefined, () => new Date(0));
  assert.equal(warnings.length, 3);
});

test('the guarded Date behaves like Date', () => {
  installNondeterminismGuard();
  const d = new Date(2020, 0, 2);
  assert.ok(d instanceof Date);
  assert.equal(d.getFullYear(), 2020);
  assert.equal(Date.UTC(1970, 0, 1), 0);
  assert.equal(typeof Date(), 'string');
  assert.equal(Object.prototype.toString.call(new Date()), '[object Date]');
  class MyDate extends Date {
    year(): number {
      return this.getFullYear();
    }
  }
  const m = new MyDate(2021, 5, 1);
  assert.ok(m instanceof MyDate && m instanceof Date);
  assert.equal(m.year(), 2021);
  assert.ok(Math.abs(Date.now() - new Date().getTime()) < 1000);
});

test('trace helpers: stable checksums and redaction', () => {
  assert.equal(stableStringify({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}');
  assert.equal(checksumState({ a: 1, b: 2 }), checksumState({ b: 2, a: 1 }));
  assert.equal(
    checksumHtml('<div data-livets-id="x" data-livets-token="aaa">1</div>'),
    checksumHtml('<div data-livets-id="x" data-livets-token="bbb">1</div>')
  );

  const redact = createRedactor(undefined);
  const event = {
    t: 'event' as const,
    seq: 2,
    ts: 0,
    name: 'save',
    payload: { user: 'ada', password: 'pw', nested: [{ apiKey: 'k' }] }
  };
  assert.deepEqual(redact(event), {
    ...event,
    payload: { user: 'ada', password: '[REDACTED]', nested: [{ apiKey: '[REDACTED]' }] },
    redacted: true
  });
  const clean = { t: 'event' as const, seq: 3, ts: 0, name: 'inc', payload: { by: 1 } };
  assert.equal(redact(clean), clean, 'unchanged records are not copied');
  assert.equal(redact({ ...clean, name: 'setPassword' }).payload, '[REDACTED]');
});
