/**
 * Component edited by e2e/dev-reload.spec.ts while `livets dev` runs. The
 * test copies this folder to a temp dir and rewrites the copy; this file only
 * exports LiveView classes, so a change is swapped in place (no restart).
 */

import { LiveView, html } from '@magnusbag/livets-core';

interface DevCounterState {
  count: number;
}

export class DevCounter extends LiveView {
  static events = ['increment'];
  protected state: DevCounterState = { count: 0 };

  mount(): void {
    this.setState({ count: 0 });
  }

  render(): string {
    return html`<div id="dev-counter">
      <h1 id="dev-title">Dev counter</h1>
      <p id="dev-count">${this.state.count}</p>
      <button id="dev-increment" ts-on:click="increment">+1</button>
    </div>`;
  }

  increment(): void {
    this.setState({ count: this.state.count + 1 });
  }
}
