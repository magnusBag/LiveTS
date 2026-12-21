/**
 * Test fixture: echoes a text field back into the page. Used by the e2e suite
 * to check that values containing wire-format delimiters (`|`, `"`, `&`, `<`)
 * round-trip intact and are rendered as text, not markup.
 *
 * Outputs are addressed by class on purpose; `#echo-mirror` carries an id to
 * cover the separate "elements with an id never get patched" bug.
 *
 * Written only against the public API. Handlers carry @Event(...) so they keep
 * working once the server only dispatches explicitly allowed event methods.
 *
 * Binds its handler with a plain `ts-on:input="echo"` string on purpose: the
 * string form keeps working next to the typed `${this.handler(...)}` form.
 */

import { LiveView, html, Event } from '@magnusbag/livets-core';

interface EchoState {
  text: string;
}

export class EchoFixture extends LiveView {
  protected state: EchoState = { text: '' };

  mount(): void {
    this.setState({ text: '' });
  }

  render(): string {
    const { text } = this.state;
    return html`<div id="echo-fixture">
      <h1>Echo fixture</h1>
      <input id="echo-input" type="text" ts-on:input="echo" />
      <p>You typed: <span class="echo-output">${text}</span></p>
      <p class="echo-length">${text.length}</p>
      <p id="echo-mirror">${text}</p>
    </div>`;
  }

  @Event('echo')
  echo(payload: { target?: { value?: string } }): void {
    this.setState({ text: payload?.target?.value ?? '' });
  }
}
