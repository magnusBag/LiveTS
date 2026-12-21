import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { z } from 'zod';
import {
  LiveView,
  Event,
  html,
  LiveTSCheckError,
  type InferOutput,
  type Invariants,
  type StandardSchemaV1
} from '@magnusbag/livets-core';
import {
  explore,
  assertExplore,
  mount,
  arbitraryFromJsonSchema,
  standardJsonSchema
} from '../index';

// ----- A wallet with a planted off-by-one that needs a sequence to reach -----

const WalletState = z.object({
  balance: z.number().int(),
  history: z.array(z.number().int())
});
type WalletState = InferOutput<typeof WalletState>;

const Amount = z.object({ amount: z.number().int().min(1).max(100) });

class Wallet extends LiveView<WalletState> {
  static stateSchema = WalletState;
  static invariants: Invariants<WalletState> = {
    nonNegative: s => s.balance >= 0,
    historyAddsUp: s => s.history.reduce((a, b) => a + b, 0) === s.balance
  };

  mount(): void {
    this.setState({ balance: 0, history: [] });
  }
  render(): string {
    return html`<div><span>${this.state.balance}</span></div>`;
  }
  @Event({ payload: Amount }) deposit(p: InferOutput<typeof Amount>): void {
    this.setState({
      balance: this.state.balance + p.amount,
      history: [...this.state.history, p.amount]
    });
  }
  @Event({ payload: Amount }) withdraw(p: InferOutput<typeof Amount>): void {
    if (p.amount > this.state.balance) return;
    this.setState({
      balance: this.state.balance - p.amount,
      history: [...this.state.history, -p.amount]
    });
  }
}

/** Planted bug: allows overdrawing by exactly 1. */
class LeakyWallet extends Wallet {
  withdraw(p: InferOutput<typeof Amount>): void {
    if (p.amount > this.state.balance + 1) return;
    this.setState({
      balance: this.state.balance - p.amount,
      history: [...this.state.history, -p.amount]
    });
  }
}

describe('explore()', () => {
  it('passes a correct component', async () => {
    const result = await explore(Wallet, { runs: 100, maxSteps: 15, seed: 1 });
    assert.equal(result.ok, true, result.report());
    assert.equal(result.failure, undefined);
    assert.match(result.report(), /no failure \(seed 1\)/);
  });

  it('finds a planted bug in under 2 s and shrinks it to the minimal sequence', async () => {
    const started = Date.now();
    const result = await explore(LeakyWallet, { runs: 200, maxSteps: 20, seed: 7 });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2000, `took ${elapsed} ms`);
    assert.equal(result.ok, false);
    const failure = result.failure!;
    assert.equal(failure.kind, 'invariant');
    assert.equal(failure.invariant, 'nonNegative');
    assert.equal(failure.component, 'LeakyWallet');
    assert.equal(failure.seed, 7);
    // Minimal: one withdrawal of 1 from an empty wallet
    assert.deepEqual(failure.steps, [{ event: 'withdraw', payload: { amount: 1 } }]);
    assert.deepEqual(failure.stateBefore, { balance: 0, history: [] });
    assert.deepEqual(failure.stateAfter, { balance: -1, history: [-1] });
    assert.ok(failure.error instanceof LiveTSCheckError);
  });

  it('is reproducible from the seed', async () => {
    const a = await explore(LeakyWallet, { runs: 50, seed: 123 });
    const b = await explore(LeakyWallet, { runs: 50, seed: 123 });
    assert.deepEqual(a.toJSON(), b.toJSON());
  });

  it('reports readably and as JSON', async () => {
    const result = await explore(LeakyWallet, { seed: 7 });
    const report = result.report();
    assert.match(
      report,
      /explore\(LeakyWallet\): invariant 'nonNegative' broken after 1 step \(seed 7/
    );
    assert.match(report, /1\. withdraw \{"amount":1\}/);
    assert.match(report, /State before step 1: \{"balance":0,"history":\[\]\}/);
    assert.match(report, /await view\.event\("withdraw", \{"amount":1\}\);/);
    const json = JSON.parse(JSON.stringify(result)) as {
      ok: boolean;
      failure: { steps: unknown; invariant: string; error?: unknown };
    };
    assert.equal(json.ok, false);
    assert.equal(json.failure.invariant, 'nonNegative');
    assert.deepEqual(json.failure.steps, [{ event: 'withdraw', payload: { amount: 1 } }]);
    assert.equal('error' in json.failure, false);
    const jsonLine = report.split('\n').find(l => l.startsWith('JSON: '))!;
    assert.deepEqual(JSON.parse(jsonLine.slice(6)), json.failure);
  });

  it('assertExplore throws the report', async () => {
    await assert.rejects(assertExplore(LeakyWallet, { seed: 7 }), /invariant 'nonNegative'/);
    const ok = await assertExplore(Wallet, { runs: 20, seed: 1 });
    assert.equal(ok.ok, true);
  });

  it('the replay printed in the report reproduces the failure', async () => {
    const view = await mount(LeakyWallet);
    await assert.rejects(view.event('withdraw', { amount: 1 }), /invariant 'nonNegative'/);
  });

  it('shrinks a failure that needs several events', async () => {
    // Planted bug: the third deposit is double-counted
    class Miscounting extends Wallet {
      deposit(p: InferOutput<typeof Amount>): void {
        const doubled = this.state.history.length === 2 ? p.amount * 2 : p.amount;
        this.setState({
          balance: this.state.balance + doubled,
          history: [...this.state.history, p.amount]
        });
      }
    }
    const result = await explore(Miscounting, { runs: 300, seed: 3 });
    assert.equal(result.failure?.invariant, 'historyAddsUp', result.report());
    assert.equal(result.failure?.steps.length, 3);
    assert.deepEqual(
      result.failure?.steps.map(s => s.event),
      ['deposit', 'deposit', 'deposit']
    );
    // Payloads shrink too
    assert.deepEqual(result.failure?.steps[2]?.payload, { amount: 1 });
  });

  it('reports exceptions from handlers', async () => {
    class Crashy extends Wallet {
      deposit(p: InferOutput<typeof Amount>): void {
        if (p.amount > 50) throw new RangeError('too much');
        super.deposit(p);
      }
    }
    const result = await explore(Crashy, { seed: 5 });
    assert.equal(result.failure?.kind, 'error');
    assert.match(result.failure!.message, /too much/);
    assert.deepEqual(result.failure?.steps, [{ event: 'deposit', payload: { amount: 51 } }]);
  });

  it('finds impure renders and state-schema violations', async () => {
    class Impure extends Wallet {
      private renders = 0;
      render(): string {
        return html`<div>${this.state.balance > 0 ? this.renders++ : 0}</div>`;
      }
    }
    const impure = await explore(Impure, { seed: 2 });
    assert.equal(impure.failure?.kind, 'impure-render');
    assert.deepEqual(impure.failure?.steps, [{ event: 'deposit', payload: { amount: 1 } }]);

    class Fractional extends Wallet {
      deposit(p: InferOutput<typeof Amount>): void {
        this.setState({ balance: this.state.balance + p.amount / 3, history: [] });
      }
    }
    const state = await explore(Fractional, { seed: 2 });
    assert.equal(state.failure?.kind, 'state');
    assert.match(state.failure!.message, /balance/);
  });

  it('reports a failing mount() with no steps', async () => {
    class BrokenMount extends Wallet {
      mount(): void {
        this.setState({ balance: -1, history: [-1] });
      }
    }
    const result = await explore(BrokenMount, { seed: 1 });
    assert.equal(result.failure?.invariant, 'nonNegative');
    assert.deepEqual(result.failure?.steps, []);
    assert.match(result.report(), /after mount\(\)/);
  });

  it('explores timers with @time steps on the fake clock', async () => {
    class Expiring extends LiveView<{ status: 'draft' | 'sent'; editable: boolean }> {
      static invariants: Invariants<{ status: 'draft' | 'sent'; editable: boolean }> = {
        sentIsLocked: s => s.status !== 'sent' || !s.editable
      };
      mount(): void {
        this.setState({ status: 'draft', editable: true });
      }
      render(): string {
        return html`<div>${this.state.status}</div>`;
      }
      @Event() send(): void {
        this.setState({ status: 'sent', editable: false });
      }
      @Event() edit(): void {
        // Planted bug: an edit started before sending re-enables editing
        // 5 s later, even if the form was sent meanwhile
        this.setTimeout(() => this.setState({ editable: true }), 5000);
      }
    }
    const withoutTime = await explore(Expiring, { seed: 4 });
    assert.equal(withoutTime.ok, true, withoutTime.report());
    const result = await explore(Expiring, { seed: 4, time: { maxMs: 10_000 } });
    assert.equal(result.failure?.invariant, 'sentIsLocked', result.report());
    const steps = result.failure!.steps;
    // edit and send in either order, then the timer fires
    assert.deepEqual(
      steps
        .slice(0, 2)
        .map(s => s.event)
        .sort(),
      ['edit', 'send']
    );
    assert.equal(steps[2]?.event, '@time');
    assert.ok((steps[2]!.payload as { ms: number }).ms >= 5000);
    assert.match(result.report(), /await view\.advanceTime\(\d+\);/);
  });

  it('uses payload overrides and names the fix when a schema cannot be generated from', async () => {
    const opaque: StandardSchemaV1<{ amount: number }> = {
      '~standard': {
        version: 1,
        vendor: 'custom',
        validate: v => ({ value: v as { amount: number } })
      }
    };
    class Opaque extends LiveView<{ n: number }> {
      mount(): void {
        this.setState({ n: 0 });
      }
      render(): string {
        return html`<div>${this.state.n}</div>`;
      }
      @Event({ payload: opaque }) add(p: { amount: number }): void {
        this.setState({ n: this.state.n + p.amount });
      }
    }
    await assert.rejects(
      explore(Opaque, { seed: 1 }),
      /cannot generate payloads for event 'add'.*does not expose Standard JSON Schema\. Fix: pass explore\(Opaque, \{ payloads: \{ 'add'/
    );
    const result = await explore(Opaque, {
      seed: 1,
      payloads: { add: fc.record({ amount: fc.integer({ min: 0, max: 3 }) }) }
    });
    assert.equal(result.ok, true);
    await assert.rejects(
      explore(Opaque, { events: ['nope'] }),
      /unknown event\(s\) nope; handlers: add/
    );
  });
});

describe('arbitraryFromJsonSchema()', () => {
  const schemas: Record<string, StandardSchemaV1> = {
    numbers: z.object({
      i: z.number().int().min(-5).max(5),
      f: z.number().gt(0).lt(1),
      m: z.number().int().multipleOf(3).min(0).max(30)
    }),
    strings: z.object({
      s: z.string().min(2).max(5),
      p: z.string().regex(/^[a-c]{1,3}-\d$/),
      e: z.email(),
      u: z.uuid(),
      d: z.iso.datetime()
    }),
    shapes: z.object({
      kind: z.enum(['a', 'b']),
      lit: z.literal('x'),
      opt: z.string().optional(),
      nul: z.number().nullable(),
      list: z.array(z.boolean()).min(1).max(3),
      tuple: z.tuple([z.string(), z.number()]),
      either: z.union([z.object({ a: z.number() }), z.object({ b: z.string() })])
    })
  };

  for (const [name, schema] of Object.entries(schemas)) {
    it(`generates values that ${name} accepts`, () => {
      const json = standardJsonSchema(schema);
      assert.ok(json, 'zod exposes Standard JSON Schema');
      const arbitrary = arbitraryFromJsonSchema(json);
      fc.assert(
        fc.property(arbitrary, value => {
          const result = schema['~standard'].validate(value) as StandardSchemaV1.Result<unknown>;
          assert.equal(
            result.issues,
            undefined,
            `${JSON.stringify(value)}: ${JSON.stringify(result.issues)}`
          );
        }),
        { numRuns: 200, seed: 1 }
      );
    });
  }

  it('names the path of an unsupported schema', () => {
    assert.throws(
      () =>
        arbitraryFromJsonSchema({ type: 'object', properties: { a: { not: { type: 'string' } } } }),
      /a: `not` is not supported/
    );
  });
});
