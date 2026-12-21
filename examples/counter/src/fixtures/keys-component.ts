/**
 * Test fixture for keyboard and focus bindings: `ts-on:keydown`/`ts-on:keyup`
 * report the key and modifier state the client sends, `ts-on:focus`/
 * `ts-on:blur` count focus changes. `#keys-wrapper` binds focus too, but focus
 * bindings only match their own element, so focusing the input inside it must
 * not fire it.
 */

import { LiveView, html, Event } from '@magnusbag/livets-core';

interface KeyPayload {
  key?: string;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  target?: { value?: string };
}

const describe = (p: KeyPayload) =>
  [p.ctrlKey && 'Ctrl', p.altKey && 'Alt', p.shiftKey && 'Shift', p.metaKey && 'Meta', p.key]
    .filter(Boolean)
    .join('+');

export class KeysFixture extends LiveView {
  mount(): void {
    this.setState({ down: '', up: '', value: '', log: [] as string[], wrapperFocus: 0 });
  }

  render(): string {
    const { down, up, value, log, wrapperFocus } = this.state;
    return html`<div id="keys-fixture">
      <h1>Keys fixture</h1>
      <input id="keys-input" type="text" ts-on:keydown="down" ts-on:keyup="up" />
      <p>Down: <span id="keys-down">${down}</span></p>
      <p>Up: <span id="keys-up">${up}</span></p>
      <p>Value at keydown: <span id="keys-value">${value}</span></p>
      <div id="keys-wrapper" tabindex="-1" ts-on:focus="wrapperFocused">
        <input id="focus-input" type="text" ts-on:focus="focused" ts-on:blur="blurred" />
      </div>
      <button id="focus-other">Other</button>
      <p id="focus-log">${log.join(',')}</p>
      <p id="wrapper-focus">${wrapperFocus}</p>
    </div>`;
  }

  @Event() down(p: KeyPayload): void {
    this.setState({ down: describe(p), value: p.target?.value ?? '' });
  }

  @Event() up(p: KeyPayload): void {
    this.setState({ up: describe(p) });
  }

  @Event() focused(): void {
    this.setState({ log: [...this.state.log, 'focus'] });
  }

  @Event() blurred(): void {
    this.setState({ log: [...this.state.log, 'blur'] });
  }

  @Event() wrapperFocused(): void {
    this.setState({ wrapperFocus: this.state.wrapperFocus + 1 });
  }
}
