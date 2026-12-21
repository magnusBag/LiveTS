/**
 * Type tests for payload schemas and invariants, compiled by `npm run test:types`.
 * Every `@ts-expect-error` line must fail to type-check.
 */

import { z } from 'zod';
import { LiveView, Event, type InferOutput, type Invariants } from '../src';

const State = z.object({ count: z.number(), label: z.string() });
type State = InferOutput<typeof State>;

const By = z.object({ by: z.number() });
const SetLabel = z.object({ target: z.object({ value: z.string() }) });

class Machine extends LiveView<State> {
  static stateSchema = State;
  static invariants: Invariants<State> = {
    nonNegative: s => s.count >= 0,
    // @ts-expect-error: invariants read the declared state
    typo: s => s.cuont >= 0
  };

  mount(): void {
    this.setState({ count: 0, label: '' });
  }
  render(): string {
    return `<div>${this.state.count}</div>`;
  }

  // The handler's payload type comes from the schema
  @Event({ payload: By }) add(payload: InferOutput<typeof By>): void {
    const by: number = payload.by;
    this.setState({ count: this.state.count + by });
  }

  // A narrower parameter type that the schema output satisfies is fine
  @Event('set-label', { payload: SetLabel }) setLabel(e: { target: { value: string } }): void {
    this.setState({ label: e.target.value });
  }

  // Handlers may ignore the payload
  @Event({ payload: By }) ping(): void {}

  // @ts-expect-error: the schema produces { by: number }, not { by: string }
  @Event({ payload: By }) wrong(payload: { by: string }): void {
    void payload;
  }
}
void Machine;
