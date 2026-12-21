/**
 * Test fixture: a handler limited to 2 calls a minute per component, so the
 * e2e suite can check that extra clicks are dropped, their loading state
 * clears, and the client is told (console + dev notice).
 */

import { LiveView, html, Event } from '@magnusbag/livets-core';

export class RateLimitFixture extends LiveView {
  protected state = { saves: 0, other: 0 };

  mount(): void {
    this.setState({ saves: 0, other: 0 });
  }

  render(): string {
    const { saves, other } = this.state;
    return html`<div id="ratelimit-fixture">
      <h1>Rate limit fixture</h1>
      <p>Saves: <span id="rl-saves">${saves}</span></p>
      <button id="rl-save" ts-on:click="save">Save (max 2 a minute)</button>
      <p>Other: <span id="rl-other">${other}</span></p>
      <button id="rl-other-btn" ts-on:click="bump">Unlimited</button>
    </div>`;
  }

  @Event({ rateLimit: { max: 2, per: '1m' } })
  save(): void {
    this.setState({ saves: this.state.saves + 1 });
  }

  @Event()
  bump(): void {
    this.setState({ other: this.state.other + 1 });
  }
}
