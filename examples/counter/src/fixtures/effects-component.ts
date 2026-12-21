/**
 * Test fixture for declared effects: the todo list plus a handler that
 * sends "analytics" with the global fetch to a host it never declared. In
 * development that throws LTS0601 and in production it is blocked: either
 * way the request never leaves the server (e2e/effects.spec.ts checks the
 * tracking endpoint's hit counter).
 */

import { Event, html } from '@magnusbag/livets-core';
import { TodoComponent, todoApi } from '../todo-component';

export class UndeclaredEffectFixture extends TodoComponent {
  protected renderExtra(): string {
    return html`<button id="todo-track" ts-on:click=${this.handler('sendAnalytics')}>Track</button>`;
  }

  /** Not declared: net:127.0.0.1 (and it uses the ambient fetch, not this.fx). */
  @Event()
  async sendAnalytics(): Promise<void> {
    await fetch(`${todoApi.base.replace('localhost', '127.0.0.1')}/api/track`, { method: 'POST' });
  }
}
