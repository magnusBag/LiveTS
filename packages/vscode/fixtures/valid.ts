// Fixture: a component with no LiveTS problems. Used by src/__tests__.
import { LiveView, Event, html } from '@magnusbag/livets-core';

abstract class Base extends LiveView {
  @Event() reset() {
    this.setState({ count: 0 });
  }
}

export class Counter extends Base {
  static events = ['legacy'];

  mount() {
    this.setState({ count: 0, items: ['a', 'b'] });
    this.on('custom', this.onCustom);
  }

  render() {
    const items: string[] = this.state.items;
    return html`
      <div class="counter">
        <!-- ts-bogus in a comment is ignored -->
        <button ts-on:click="increment" ts-disable-with="Saving…">+</button>
        <button ts-on:click.prevent.stop="decrement">-</button>
        <input ts-on:input="input" ts-debounce="300" value="${this.state.step}" />
        <a href="/items" ts-nav>Items</a>
        <button ts-on:click=${this.handler('increment')}>typed</button>
        <button ts-on:click="legacy">legacy</button>
        <button ts-on:click="custom">custom</button>
        <button ts-on:click="reset">reset</button>
        <div id="chart" ts-hook="Chart" ts-update="ignore"></div>
        <input type="file" ts-upload="avatar" />
        <ul>
          ${items.map(item => html`<li ts-key="${item}" ts-on:click="increment">${item}</li>`)}
        </ul>
      </div>
    `;
  }

  @Event() increment() {}
  @Event() decrement() {}
  @Event('input') setStep(_payload: unknown) {}
  legacy() {}
  onCustom() {}
}
