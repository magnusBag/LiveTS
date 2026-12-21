/**
 * Test fixture: client hooks (JS interop). Used by the e2e suite.
 *
 * `#sparkline` carries ts-hook="Sparkline" (see HOOKS_FIXTURE_SCRIPT below):
 * a tiny vanilla-JS widget that draws its own DOM inside a
 * ts-update="ignore" region, so re-renders of the component never wipe it.
 *
 *  - "Feed" runs `feed`, which pushes data points to the hook with
 *    `this.pushEvent('points', ...)` instead of re-rendering them.
 *  - The widget's own "Send" button calls the hook's `this.pushEvent(
 *    'hookClicked', { count })`, which updates server state (`received`).
 *  - "Toggle" removes / re-adds the hooked element (destroyed / mounted).
 *  - `#late` uses a hook ("Late") that the e2e suite registers after load.
 */

import { LiveView, html, Event } from '@magnusbag/livets-core';

interface HooksState {
  renders: number;
  batch: number;
  received: number;
  show: boolean;
}

export class HooksFixture extends LiveView<HooksState> {
  protected state: HooksState = { renders: 0, batch: 0, received: -1, show: true };

  mount(): void {
    this.setState({ renders: 0, batch: 0, received: -1, show: true });
  }

  render(): string {
    const { renders, received, show } = this.state;
    const widget = show
      ? html`<div
          id="sparkline"
          ts-hook="Sparkline"
          ts-update="ignore"
          data-renders="${renders}"
        ></div>`
      : '';
    return html`<div id="hooks-fixture">
      <h1>Hooks fixture</h1>
      <p class="render-count">${renders}</p>
      <p class="hook-received">${received}</p>
      <button id="rerender" ts-on:click=${this.handler('rerender')}>Re-render</button>
      <button id="feed" ts-on:click=${this.handler('feed')}>Feed</button>
      <button id="toggle" ts-on:click=${this.handler('toggle')}>Toggle</button>
      ${widget}
      <div id="late" ts-hook="Late" ts-update="ignore"></div>
    </div>`;
  }

  @Event()
  rerender(): void {
    this.setState({ renders: this.state.renders + 1 });
  }

  /** Server → hook: sends new points to the widget without re-rendering it. */
  @Event()
  feed(): void {
    const batch = this.state.batch + 1;
    this.setState({ batch });
    this.pushEvent('points', { values: [batch * 10 + 1, batch * 10 + 2, batch * 10 + 3] });
  }

  @Event()
  toggle(): void {
    this.setState({ show: !this.state.show });
  }

  /** Hook → server: the widget's pushEvent('hookClicked', { count }). */
  @Event()
  hookClicked(payload: { count?: unknown }): void {
    const count = Number(payload?.count);
    this.setState({ received: Number.isFinite(count) ? count : -1 });
  }
}

/**
 * The hook, served at /fixtures/hooks.js and loaded with
 * `RenderOptions.scripts` (so it runs after the connector). Records every
 * lifecycle call in `window.__hookLog` for the e2e suite.
 */
export const HOOKS_FIXTURE_SCRIPT = `
window.LiveTS = window.LiveTS || {};
window.LiveTS.hooks = window.LiveTS.hooks || {};
window.__hookLog = window.__hookLog || [];

window.LiveTS.hooks.Sparkline = {
  log(what) { window.__hookLog.push('Sparkline:' + what); },
  mounted() {
    this.log('mounted');
    this.points = [];
    this.el.innerHTML =
      '<ul class="points"></ul><canvas width="120" height="30"></canvas>' +
      '<button type="button" class="widget-send">Send</button>';
    this.el.querySelector('.widget-send').addEventListener('click', () => {
      this.pushEvent('hookClicked', { count: this.points.length });
    });
    this.handleEvent('points', payload => {
      for (const v of payload.values) {
        this.points.push(v);
        const li = document.createElement('li');
        li.textContent = String(v);
        this.el.querySelector('.points').appendChild(li);
      }
      this.draw();
    });
  },
  draw() {
    const ctx = this.el.querySelector('canvas').getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, 120, 30);
    ctx.beginPath();
    this.points.forEach((v, i) => ctx.lineTo(i * 10, 30 - (v % 30)));
    ctx.stroke();
  },
  updated() { this.log('updated'); },
  destroyed() { this.log('destroyed'); },
  disconnected() { this.log('disconnected'); },
  reconnected() { this.log('reconnected'); }
};
`;
