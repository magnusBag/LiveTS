/**
 * Counter Component - A simple LiveView example
 */

import {
  LiveView,
  Event,
  html,
  classNames,
  type InferOutput,
  type Invariants
} from '@magnusbag/livets-core';
import { z } from 'zod';

// The state schema: checked after every handler in dev and in tests
const CounterState = z.object({
  count: z.number().int(),
  step: z.number().int().positive()
});
type CounterState = InferOutput<typeof CounterState>;

// What the step slider sends. The browser enforces min/max only on the
// slider itself; the schema enforces them at the server boundary.
const SetStep = z.object({
  target: z.object({
    value: z
      .string()
      .regex(/^(10|[1-9])$/)
      .transform(Number)
  })
});

export class CounterComponent extends LiveView<CounterState> {
  static stateSchema = CounterState;
  // Rules that hold after every event, whatever the order
  static invariants: Invariants<CounterState> = {
    stepWithinSlider: s => s.step <= 10
  };

  protected state: CounterState = {
    count: 0,
    step: 1
  };

  async mount(): Promise<void> {
    // Initialize component state
    this.setState({
      count: 0,
      step: 1
    });

    console.log('Counter component mounted');
  }

  render(): string {
    const { count, step } = this.state;
    const isPositive = count > 0;

    const counterClasses = classNames({
      'text-green-600': isPositive,
      'text-red-600': !isPositive,
      'font-bold': true
    });

    return html`
      <div class="max-w-md mx-auto p-8 bg-white rounded-lg shadow-lg">
        <h1 class="text-2xl font-bold text-center mb-6">LiveTS Counter</h1>

        <div class="text-center mb-6">
          <div class="${counterClasses}">${count}</div>
          <p class="text-gray-600 mt-2">Current count</p>
        </div>

        <div class="flex gap-3 justify-center mb-6">
          <button
            ts-on:click=${this.handler('decrement')}
            class="px-4 py-2 bg-red-500 text-white rounded hover:bg-red-600 transition-colors"
          >
            -${step}
          </button>

          <button
            ts-on:click=${this.handler('increment')}
            class="px-4 py-2 bg-blue-500 text-white rounded hover:bg-blue-600 transition-colors"
          >
            +${step}
          </button>
        </div>

        <div class="mb-6">
          <label id="step-label" class="block text-sm font-medium text-gray-700 mb-2">
            Step size: ${step}
          </label>
          <input
            type="range"
            min="1"
            max="10"
            value="${step}"
            ts-on:input=${this.handler('setStep')}
            class="w-full h-2 bg-gray-200 rounded-lg appearance-none cursor-pointer"
          />
        </div>

        <div class="flex gap-3 justify-center">
          <button
            ts-on:click=${this.handler('reset')}
            class="px-4 py-2 bg-gray-500 text-white rounded hover:bg-gray-600 transition-colors"
          >
            Reset
          </button>

          <button
            ts-on:click=${this.handler('random')}
            class="px-4 py-2 bg-purple-500 text-white rounded hover:bg-purple-600 transition-colors"
          >
            Random
          </button>
        </div>

        <div id="status-message" class="mt-6 text-center text-sm text-gray-500">
          Count is ${isPositive ? 'positive' : 'negative or zero'}
        </div>
      </div>
    `;
  }

  // Event handlers: only @Event()-decorated methods are callable from the client.
  // Templates bind them with ${this.handler('name')}, so a typo fails to compile.
  @Event()
  increment(): void {
    this.setState({
      count: this.state.count + this.state.step
    });
  }

  @Event()
  decrement(): void {
    this.setState({
      count: this.state.count - this.state.step
    });
  }

  @Event()
  reset(): void {
    this.setState({
      count: 0
    });
  }

  @Event()
  random(): void {
    // this.ctx.random() instead of Math.random(): recorded in the session trace,
    // so replaying a session reproduces the same "random" count
    const newCount = this.ctx.randomInt(-100, 100);
    this.setState({
      count: newCount
    });
  }

  // The payload is validated against SetStep before this runs; `value` is
  // already a number between 1 and 10
  @Event({ payload: SetStep })
  setStep(event: InferOutput<typeof SetStep>): void {
    this.setState({ step: event.target.value });
  }

  updated(): void {
    console.log('Counter updated. New state:', this.getState());
  }

  unmount(): void {
    console.log('Counter component unmounted');
  }
}
