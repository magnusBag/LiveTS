import { LiveView, Event, html } from '@magnusbag/livets-core';

export class HomeView extends LiveView {
  mount() {
    this.setState({ count: 0, step: 1 });
  }

  render() {
    const { count, step } = this.state;
    return html`<main>
      <h1>Counter</h1>
      <p>Count: <strong data-testid="count">${count}</strong></p>
      <label>
        Step
        <input data-testid="step" type="number" min="1" value="${step}" ts-on:input="setStep" />
      </label>
      <button data-testid="decrement" ts-on:click="decrement">−</button>
      <button data-testid="increment" ts-on:click="increment">+</button>
      <button data-testid="reset" ts-on:click="reset">Reset</button>
    </main>`;
  }

  @Event() increment() {
    this.setState({ count: this.state.count + this.state.step });
  }

  @Event() decrement() {
    this.setState({ count: this.state.count - this.state.step });
  }

  @Event() reset() {
    this.setState({ count: 0 });
  }

  @Event() setStep(payload: { target: { value: string } }) {
    const step = Number.parseInt(payload.target.value, 10);
    if (Number.isFinite(step)) this.setState({ step });
  }
}
