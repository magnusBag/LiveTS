/**
 * Test fixture: handlers that take ~500 ms, so the e2e suite can observe the
 * client's loading states (`ts-loading`, `aria-busy`, `ts-disable-with`),
 * form submits, the "no patch" ack path and `ts-debounce`.
 */

import { LiveView, html, Event } from '@magnusbag/livets-core';

const SLOW_MS = 500;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

interface SlowState {
  saves: number;
  submits: number;
  echoes: number;
  text: string;
}

export class SlowFixture extends LiveView<SlowState> {
  protected state: SlowState = { saves: 0, submits: 0, echoes: 0, text: '' };

  mount(): void {
    this.setState({ saves: 0, submits: 0, echoes: 0, text: '' });
  }

  render(): string {
    const { saves, submits, echoes, text } = this.state;
    return html`<div id="slow-fixture">
      <h1>Slow fixture</h1>
      <p>Saves: <span id="save-count">${saves}</span></p>
      <button id="slow-plain" ts-on:click=${this.handler('save')}>Save (no disable)</button>
      <button id="slow-save" ts-on:click=${this.handler('save')} ts-disable-with="Saving…">Save</button>
      <button id="slow-noop" ts-on:click=${this.handler('wait')} ts-disable-with="">Wait</button>

      <form id="slow-form" ts-on:submit=${this.handler('submit')}>
        <input id="slow-form-field" name="title" />
        <button id="slow-submit" type="submit" ts-disable-with="Submitting…">Submit</button>
      </form>
      <p>Submits: <span id="submit-count">${submits}</span></p>

      <input id="debounce-input" ts-on:input=${this.handler('echo')} ts-debounce="200" />
      <p>Echo: <span id="debounce-output">${text}</span></p>
      <p>Echo events: <span id="echo-count">${echoes}</span></p>
    </div>`;
  }

  @Event('save')
  async save(): Promise<void> {
    await sleep(SLOW_MS);
    this.setState({ saves: this.state.saves + 1 });
  }

  /** Slow handler that changes nothing: acknowledged with an "a" frame. */
  @Event('wait')
  async wait(): Promise<void> {
    await sleep(SLOW_MS);
  }

  @Event('submit')
  async submit(): Promise<void> {
    await sleep(SLOW_MS);
    this.setState({ submits: this.state.submits + 1 });
  }

  @Event('echo')
  echo(payload: { target?: { value?: string } }): void {
    this.setState({ text: payload?.target?.value ?? '', echoes: this.state.echoes + 1 });
  }
}
