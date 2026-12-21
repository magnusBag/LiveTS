/**
 * State-machine exploration of the example components: random event
 * sequences (payloads drawn from the @Event({ payload }) schemas) against
 * each component's stateSchema and invariants. Each test runs in well under
 * a second; a failure prints the shrunk sequence and a replayable test.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { z } from 'zod';
import { Event, type InferOutput } from '@magnusbag/livets-core';
import { assertExplore, explore } from '@magnusbag/livets-testing';
import { CounterComponent } from '../counter-component';
import { TodoMachineComponent } from '../todo-machine-component';

// Toggle/remove ids drawn from the ones the first few adds create, so the
// explorer hits existing todos instead of random six-digit ids
const smallId = fc.integer({ min: 1, max: 6 }).map(id => ({ target: { value: String(id) } }));

describe('CounterComponent as a state machine', () => {
  it('keeps its invariants under random event sequences', async () => {
    await assertExplore(CounterComponent, { runs: 200, seed: 1 });
  });

  it('finds the bug the payload schema prevents: a step outside the slider range', async () => {
    // The handler as it was before the schema: it trusted the browser's slider
    const Lenient = z.object({ target: z.object({ value: z.string() }) });
    class LenientCounter extends CounterComponent {
      @Event({ payload: Lenient })
      setStep(event: InferOutput<typeof Lenient>): void {
        const step = parseInt(event.target.value, 10);
        if (!isNaN(step) && step > 0) this.setState({ step });
      }
    }
    const result = await explore(LenientCounter, { seed: 1 });
    assert.equal(result.failure?.invariant, 'stepWithinSlider', result.report());
    assert.equal(result.failure?.steps.length, 1);
    assert.equal(result.failure?.steps[0]?.event, 'setStep');
    assert.ok((result.failure?.stateAfter as { step: number }).step > 10);
  });
});

describe('TodoMachineComponent as a state machine', () => {
  it('keeps its invariants under random event sequences', async () => {
    await assertExplore(TodoMachineComponent, {
      runs: 300,
      maxSteps: 30,
      seed: 1,
      payloads: { toggle: smallId, remove: smallId }
    });
  });

  it('finds a planted bug and shrinks it to two events', async () => {
    // Planted bug: add() forgets to trim the draft
    class UntrimmedTodo extends TodoMachineComponent {
      add(): void {
        const { todos, nextId, draft } = this.state;
        if (draft === '') return;
        this.setState({
          todos: [...todos, { id: nextId, text: draft, done: false }],
          nextId: nextId + 1,
          draft: ''
        });
      }
    }
    const started = Date.now();
    const result = await explore(UntrimmedTodo, {
      seed: 1,
      payloads: { toggle: smallId, remove: smallId }
    });
    assert.ok(Date.now() - started < 2000);
    const failure = result.failure;
    assert.equal(failure?.invariant, 'noBlankTodos', result.report());
    assert.deepEqual(
      failure?.steps.map(s => s.event),
      ['updateDraft', 'add']
    );
    // Shrunk to a single whitespace character
    const draft = (failure?.steps[0]?.payload as { target: { value: string } }).target.value;
    assert.equal(draft.trim(), '');
    assert.equal(draft.length, 1);
  });
});
