/**
 * Test fixture: a clock driven by a managed server-side interval. Used by the
 * e2e suite to check that the server pushes updates without any user input,
 * and that a closed page leaves no interval running.
 *
 * `liveClocks` records the last tick of every clock whose interval is still
 * running. `unmount` removes the entry and the fixture never clears its own
 * interval: if LiveTS leaked it, the next tick would put the entry back, and
 * the `/fixtures/clock/status` endpoint would report it.
 */

import { LiveView, html, Event } from '@magnusbag/livets-core';

export const liveClocks = new Map<string, number>();

interface ClockState {
  ticks: number;
  time: string;
  running: boolean;
}

const TICK_MS = 200;

export class ClockFixture extends LiveView<ClockState> {
  protected state: ClockState = { ticks: 0, time: '', running: true };
  private interval?: ReturnType<typeof setTimeout>;

  mount(): void {
    this.setState({ ticks: 0, time: new Date().toISOString(), running: true });
    this.start();
  }

  unmount(): void {
    liveClocks.delete(this.componentId);
  }

  render(): string {
    const { ticks, time, running } = this.state;
    return html`<div id="clock-fixture">
      <h1>Clock fixture</h1>
      <p>Ticks: <span id="clock-ticks">${ticks}</span></p>
      <p>Server time: <time id="clock-time">${time}</time></p>
      <button id="clock-toggle" ts-on:click=${this.handler('toggle')}>${running ? 'Pause' : 'Resume'}</button>
    </div>`;
  }

  @Event('toggle')
  toggle(): void {
    if (this.state.running) {
      this.clearTimer(this.interval);
      this.interval = undefined;
      liveClocks.delete(this.componentId);
      this.setState({ running: false });
    } else {
      this.start();
      this.setState({ running: true });
    }
  }

  private start(): void {
    this.interval = this.setInterval(() => {
      liveClocks.set(this.componentId, Date.now());
      this.setState({ ticks: this.state.ticks + 1, time: new Date().toISOString() });
    }, TICK_MS);
  }
}
