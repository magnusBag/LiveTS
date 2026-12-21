/**
 * Test fixture for the development error overlay: one handler that throws,
 * one `ts-on:` name with no handler (a common mistake), and one that works.
 * The example server runs with the default `dev` (NODE_ENV !== 'production'),
 * so these errors reach the browser as `["x", ...]` frames.
 */

import { LiveView, html, Event } from '@magnusbag/livets-core';

export class FaultyFixture extends LiveView {
  protected state = { count: 0 };

  mount(): void {
    this.setState({ count: 0 });
  }

  render(): string {
    return html`<div id="faulty-fixture">
      <h1>Faulty fixture</h1>
      <button id="faulty-boom" ts-on:click="boom">Throw</button>
      <button id="faulty-missing" ts-on:click="notDeclared">No handler</button>
      <button id="faulty-ok" ts-on:click="increment">OK</button>
      <span id="faulty-count">${this.state.count}</span>
    </div>`;
  }

  @Event()
  boom(): void {
    throw new Error('Faulty fixture handler failed on purpose');
  }

  @Event()
  increment(): void {
    this.setState({ count: this.state.count + 1 });
  }

  notDeclared(): void {
    // Not allowlisted: clicking #faulty-missing must not call this.
    this.setState({ count: -1 });
  }
}
