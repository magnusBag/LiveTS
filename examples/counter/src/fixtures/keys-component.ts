/**
 * Test fixture for keyboard and focus bindings: `ts-on:keydown`/`ts-on:keyup`
 * report the key and modifier state the client sends, `ts-on:focus`/
 * `ts-on:blur` count focus changes. `#keys-wrapper` binds focus too, but focus
 * bindings only match their own element, so focusing the input inside it must
 * not fire it.
 *
 * The second half covers binding modifiers: key filters (`#filter-input`),
 * `.capture` order (`#cap-*`) and `.stop` (`#stop-*`); each handler appends
 * its name to `#mod-log`.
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
    this.setState({
      down: '',
      up: '',
      value: '',
      log: [] as string[],
      wrapperFocus: 0,
      modLog: [] as string[]
    });
  }

  render(): string {
    const { down, up, value, log, wrapperFocus, modLog } = this.state;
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

      <input
        id="filter-input"
        type="text"
        ts-on:keydown.enter="enter"
        ts-on:keydown.escape="escape"
        ts-on:keydown.ctrl.enter="ctrlEnter"
        ts-on:keydown.shift.s.exact="shiftS"
      />
      <div id="cap-outer" ts-on:click.capture="outerCapture">
        <div id="cap-inner" ts-on:click.capture="innerCapture">
          <button id="cap-button" ts-on:click="buttonClick">Capture</button>
        </div>
      </div>
      <div id="stop-outer" ts-on:click.capture="stopOuter">
        <div id="stop-panel" ts-on:click.capture.stop="stopPanel">
          <button id="stop-button" ts-on:click="stopButton">Stop</button>
        </div>
      </div>
      <p id="mod-log">${modLog.join(',')}</p>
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

  private logMod(name: string): void {
    this.setState({ modLog: [...this.state.modLog, name] });
  }

  @Event() enter(): void {
    this.logMod('enter');
  }

  @Event() escape(): void {
    this.logMod('escape');
  }

  @Event() ctrlEnter(): void {
    this.logMod('ctrlEnter');
  }

  @Event() shiftS(): void {
    this.logMod('shiftS');
  }

  @Event() outerCapture(): void {
    this.logMod('outerCapture');
  }

  @Event() innerCapture(): void {
    this.logMod('innerCapture');
  }

  @Event() buttonClick(): void {
    this.logMod('buttonClick');
  }

  @Event() stopOuter(): void {
    this.logMod('stopOuter');
  }

  @Event() stopPanel(): void {
    this.logMod('stopPanel');
  }

  @Event() stopButton(): void {
    this.logMod('stopButton');
  }
}
