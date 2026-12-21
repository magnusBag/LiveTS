import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import {
  LiveView,
  Event,
  html,
  LiveTSCheckError,
  isLiveTSCheckError,
  type Invariants,
  type InferOutput
} from '../index';

const State = z.object({
  count: z.number().int(),
  items: z.array(z.string())
});
type State = InferOutput<typeof State>;

const Add = z.object({ text: z.string().min(1) });
const SetCount = z.object({ target: z.object({ value: z.coerce.number().int() }) });

class Machine extends LiveView<State> {
  static stateSchema = State;
  static invariants: Invariants<State> = {
    nonNegative: s => s.count >= 0
  };

  mount(): void {
    this.setState({ count: 0, items: [] });
  }
  render(): string {
    return html`<div>${this.state.count} ${this.state.items.join(',')}</div>`;
  }
  @Event() decrement(): void {
    this.setState({ count: this.state.count - 1 });
  }
  @Event({ payload: Add }) add(payload: InferOutput<typeof Add>): void {
    this.setState({ items: [...this.state.items, payload.text] });
  }
  @Event('set-count', { payload: SetCount }) setCount(e: InferOutput<typeof SetCount>): void {
    this.setState({ count: e.target.value });
  }
  @Event() corrupt(): void {
    this.setState({ count: 1.5 });
  }
  @Event() async slowDecrement(): Promise<void> {
    await Promise.resolve();
    this.setState({ count: this.state.count - 1 });
  }
}

async function mounted<T extends LiveView>(component: T): Promise<T> {
  component._setChecks(true);
  await component._mount();
  component._render();
  return component;
}

function checkError(kind: LiveTSCheckError['kind']) {
  return (error: unknown): boolean => {
    assert.ok(isLiveTSCheckError(error), `expected LiveTSCheckError, got ${String(error)}`);
    assert.equal(error.kind, kind, error.message);
    return true;
  };
}

describe('payload schemas', () => {
  test('a valid payload reaches the handler as the schema output', async () => {
    const m = await mounted(new Machine());
    m.handleEvent('set-count', { type: 'input', target: { value: '7', tagName: 'input' } });
    assert.equal((m as any).state.count, 7);
  });

  test('an invalid payload throws before the handler runs, naming component, event, path and fix', async () => {
    const m = await mounted(new Machine());
    let error: LiveTSCheckError | undefined;
    try {
      m.handleEvent('add', { text: '' });
    } catch (e) {
      error = e as LiveTSCheckError;
    }
    assert.ok(error instanceof LiveTSCheckError);
    assert.equal(error.kind, 'payload');
    assert.equal(error.component, 'Machine');
    assert.equal(error.event, 'add');
    assert.equal(error.issues[0]?.path, 'text');
    assert.match(error.message, /Machine: payload of event 'add' does not match its schema/);
    assert.match(error.message, /- text: /);
    assert.match(error.message, /Fix: .*Machine\.add/);
    assert.deepEqual((m as any).state.items, []);
  });

  test('payloads are validated even with development checks off', async () => {
    const m = new Machine();
    m._setChecks(false);
    await m._mount();
    assert.throws(() => m.handleEvent('add', {}), checkError('payload'));
  });

  test('canHandleEvent and _describeEvents list events with their schemas', async () => {
    const m = await mounted(new Machine());
    const events = m._describeEvents();
    assert.deepEqual(
      events.map(e => e.name),
      ['add', 'corrupt', 'decrement', 'set-count', 'slowDecrement']
    );
    assert.equal(events.find(e => e.name === 'add')?.payload, Add);
    assert.equal(events.find(e => e.name === 'decrement')?.payload, undefined);
  });

  test('@Event rejects a non-schema payload and names starting with @', () => {
    assert.throws(() => Event({ payload: {} as any }), /must be a Standard Schema/);
    assert.throws(
      () => Event('@time')({}, 'x', { value: () => {} } as PropertyDescriptor),
      /must be non-empty and not start with '_' or '@'/
    );
  });
});

describe('state schema and invariants', () => {
  test('an invariant broken by a handler throws, naming the invariant and the event', async () => {
    const m = await mounted(new Machine());
    assert.throws(
      () => m.handleEvent('decrement', {}),
      (error: unknown) => {
        assert.ok(error instanceof LiveTSCheckError);
        assert.equal(error.kind, 'invariant');
        assert.equal(error.invariant, 'nonNegative');
        assert.equal(error.event, 'decrement');
        assert.match(
          error.message,
          /Machine: invariant 'nonNegative' failed after event 'decrement' \(state: \{"count":-1/
        );
        return true;
      }
    );
  });

  test('async handlers are checked once they finish', async () => {
    const m = await mounted(new Machine());
    await assert.rejects(
      Promise.resolve(m.handleEvent('slowDecrement', {})),
      checkError('invariant')
    );
  });

  test('a state that does not match stateSchema throws with the path', async () => {
    const m = await mounted(new Machine());
    assert.throws(
      () => m.handleEvent('corrupt', {}),
      (error: unknown) => {
        assert.ok(error instanceof LiveTSCheckError);
        assert.equal(error.kind, 'state');
        assert.equal(error.issues[0]?.path, 'count');
        assert.match(error.message, /state after event 'corrupt' does not match stateSchema/);
        return true;
      }
    );
  });

  test('mount() is checked too', async () => {
    class BadMount extends Machine {
      mount(): void {
        this.setState({ count: -5, items: [] });
      }
    }
    const m = new BadMount();
    m._setChecks(true);
    const originalError = console.error;
    console.error = () => {};
    try {
      await assert.rejects(m._mount(), (error: unknown) => {
        assert.ok(error instanceof LiveTSCheckError);
        assert.match(error.message, /failed after mount\(\)/);
        return true;
      });
    } finally {
      console.error = originalError;
    }
    assert.equal(m.isMounted(), false);
  });

  test('with checks off nothing but payloads is checked', async () => {
    const m = new Machine();
    m._setChecks(false);
    await m._mount();
    m.handleEvent('decrement', {});
    assert.equal((m as any).state.count, -1);
  });
});

describe('pure render', () => {
  const quiet = console.error;
  beforeEach(() => {
    console.error = () => {};
  });
  afterEach(() => {
    console.error = quiet;
  });

  test('a render that differs for the same state throws', async () => {
    let n = 0;
    class Impure extends LiveView<{ x: number }> {
      mount(): void {
        this.setState({ x: 1 });
      }
      render(): string {
        return html`<div>${this.state.x} ${n++}</div>`;
      }
    }
    await assert.rejects(mounted(new Impure()), (error: unknown) => {
      assert.ok(error instanceof LiveTSCheckError);
      assert.equal(error.kind, 'impure-render');
      assert.match(error.message, /render\(\) returned different HTML for the same state/);
      assert.match(error.message, /character \d+/);
      return true;
    });
  });

  test('a render that mutates the state throws', async () => {
    class Sorter extends LiveView<{ items: number[] }> {
      mount(): void {
        this.setState({ items: [3, 1, 2] });
      }
      render(): string {
        return html`<ul>${this.state.items.sort().map(i => html`<li>${i}</li>`)}</ul>`;
      }
    }
    await assert.rejects(mounted(new Sorter()), /render\(\) mutated the state/);
  });

  test('setState inside render throws', async () => {
    class Setter extends LiveView<{ x: number }> {
      mount(): void {
        this.setState({ x: 1 });
      }
      render(): string {
        this.setState({ x: 2 });
        return '<div></div>';
      }
    }
    await assert.rejects(mounted(new Setter()), /render\(\) called setState\(\)/);
  });

  test('a pure component renders normally', async () => {
    const m = await mounted(new Machine());
    assert.match(m._render(), /<div data-livets-id="[^"]+">0 <\/div>/);
  });
});
