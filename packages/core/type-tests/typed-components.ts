/**
 * Type tests for typed components, compiled by `npm run test:types`.
 *
 * Every `@ts-expect-error` line must fail to type-check; if one starts
 * compiling, tsc reports the unused directive and the test fails.
 */

import { LiveView, Event, html, type LiveEvent, type HandlerRef } from '../src';

interface CounterState {
  count: number;
  step: number;
}

interface CounterProps {
  start?: string;
}

class Counter extends LiveView<CounterState, CounterProps> {
  mount(): void {
    this.setState({ count: Number(this.props.start ?? 0), step: 1 });
  }

  render(): string {
    const count: number = this.state.count;
    return html`
      <div>
        <span>${count}</span>
        <button ts-on:click=${this.handler('increment')}>+</button>
        <input ts-on:input=${this.handler('setStep')} />
        <a ts-on:click.prevent="${this.handler('reset')}">reset</a>
      </div>
    `;
  }

  @Event() increment(): void {
    this.setState({ count: this.state.count + this.state.step });
  }

  @Event() setStep(event: LiveEvent): void {
    const step: number = parseInt(event.target.value, 10);
    const checked: boolean = event.target.checked;
    void checked;
    this.setState({ step });
  }

  @Event('reset-counter') reset(): void {
    this.setState({ count: 0 });
  }

  private secret(): void {}

  wrongStateUpdates(): void {
    // @ts-expect-error: misspelled state key
    this.setState({ cont: 1 });
    // @ts-expect-error: wrong type for a state key
    this.setState({ count: 'one' });
    // @ts-expect-error: state key that does not exist
    void this.state.missing;
    // @ts-expect-error: props key that does not exist
    void this.props.userId;
  }

  wrongHandlers(): HandlerRef[] {
    return [
      // @ts-expect-error: misspelled handler name
      this.handler('incremnt'),
      // @ts-expect-error: private methods are not handlers
      this.handler('secret'),
      // @ts-expect-error: LiveView's own methods are never handlers
      this.handler('render'),
      // @ts-expect-error: LiveView's own methods are never handlers
      this.handler('handleEvent'),
      this.handler('increment')
    ];
  }

  wrongPayloadFields(event: LiveEvent): void {
    // @ts-expect-error: misspelled payload field
    void event.target.valeu;
    // @ts-expect-error: payload field that does not exist
    void event.detail;
    // @ts-expect-error: value is a string, not a number
    const n: number = event.target.value;
    void n;
  }
}

// Subclasses see their own and inherited handlers
class DoubleCounter extends Counter {
  @Event() double(): void {
    this.setState({ count: this.state.count * 2 });
  }

  render(): string {
    return html`<div>
      <button ts-on:click=${this.handler('double')}>x2</button>
      <button ts-on:click=${this.handler('increment')}>+</button>
    </div>`;
  }
}

// Handlers can be referenced from outside the class too
const counter = new DoubleCounter({ start: '3' });
void counter.handler('double');
// @ts-expect-error: misspelled handler name
void counter.handler('dubble');

// Components without type parameters keep the untyped (any) state and props
class Legacy extends LiveView {
  static events = ['bump'];
  mount(): void {
    this.setState({ anything: 1, goes: 'here' });
  }
  render(): string {
    const value: number = this.state.anything + this.props.whatever;
    return html`<button ts-on:click="bump">${value}</button>`;
  }
  bump(payload: { target: { value: string } }): void {
    this.setState({ anything: payload.target.value });
  }
}
void Legacy;
