import { LiveView, Event, html } from '@magnusbag/livets-core';

interface CounterState {
  count: number;
  step: number;
}

/**
 * Each browser tab gets its own instance. Clicks are sent over a WebSocket,
 * the server calls the @Event() method, re-renders, and patches the page.
 */
export class Counter extends LiveView {
  protected state: CounterState = { count: 0, step: 1 };

  mount(): void {
    this.setState({ count: 0, step: 1 });
  }

  render(): string {
    const { count, step } = this.state;
    return html`
      <main class="card">
        <h1>LiveTS counter</h1>
        <p class="count" id="count">${count}</p>
        <div class="row">
          <button ts-on:click="decrement">-${step}</button>
          <button ts-on:click="increment">+${step}</button>
        </div>
        <label>
          Step: ${step}
          <input type="range" min="1" max="10" value="${step}" ts-on:input="setStep" />
        </label>
        <button class="secondary" ts-on:click="reset">Reset</button>
      </main>
    `;
  }

  // Only methods marked with @Event() can be called from the browser.
  @Event()
  increment(): void {
    this.setState({ count: this.state.count + this.state.step });
  }

  @Event()
  decrement(): void {
    this.setState({ count: this.state.count - this.state.step });
  }

  @Event()
  reset(): void {
    this.setState({ count: 0 });
  }

  @Event()
  setStep(payload: { target?: { value?: string } }): void {
    const step = parseInt(payload.target?.value ?? '', 10);
    if (step > 0 && step <= 10) this.setState({ step });
  }
}
