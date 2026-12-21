/**
 * Test fixtures for the restart / recovery e2e suite (e2e/restart.spec.ts).
 *
 * RestartFixture keeps its count in memory only: after a server restart it is
 * re-mounted from its signed join token and starts again from mount().
 * PersistedRestartFixture opts into the StateStore (`static persist = true`),
 * so its count survives a restart.
 */

import { LiveView, html, Event } from '@magnusbag/livets-core';

interface RestartState {
  count: number;
  label: string;
}

export class RestartFixture extends LiveView<RestartState> {
  protected state: RestartState = { count: 0, label: '' };

  mount(): void {
    this.setState({ count: 0, label: String(this.props.label ?? 'default') });
  }

  render(): string {
    const { count, label } = this.state;
    return html`<div id="restart-fixture">
      <h1>Restart fixture</h1>
      <p id="restart-label">${label}</p>
      <p id="restart-count">${count}</p>
      <button id="restart-increment" ts-on:click=${this.handler('increment')}>+1</button>
    </div>`;
  }

  @Event()
  increment(): void {
    this.setState({ count: this.state.count + 1 });
  }
}

export class PersistedRestartFixture extends RestartFixture {
  static persist = true;
}
