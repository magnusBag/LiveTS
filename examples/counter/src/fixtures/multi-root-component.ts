/**
 * Test fixture: a component whose render() returns several top-level
 * elements (<nav> + <main>, plus an optional <footer>), or, in "solo" mode,
 * a single <main>. The server wraps multi-root output in a
 * `display:contents` container so every root is patched; switching between
 * one root and several replaces the component root.
 */

import { LiveView, html, Event } from '@magnusbag/livets-core';

interface MultiRootState {
  count: number;
  footer: boolean;
  solo: boolean;
}

export class MultiRootFixture extends LiveView {
  protected state: MultiRootState = { count: 0, footer: false, solo: false };

  mount(): void {
    this.setState({ count: 0, footer: false, solo: false });
  }

  render(): string {
    const { count, footer, solo } = this.state;
    const main = html`<main id="mr-main">
      <p class="mr-count">${count}</p>
      <button id="mr-inc" ts-on:click="increment">+1</button>
      <button id="mr-footer" ts-on:click="toggleFooter">footer</button>
      <button id="mr-solo" ts-on:click="toggleSolo">solo</button>
    </main>`;
    if (solo) return main;
    return html`<nav id="mr-nav"><span class="mr-label">Clicked ${count} times</span></nav>
      ${main}
      ${footer ? html`<footer id="mr-foot">Footer at ${count}</footer>` : ''}`;
  }

  @Event()
  increment(): void {
    this.setState({ count: this.state.count + 1 });
  }

  @Event()
  toggleFooter(): void {
    this.setState({ footer: !this.state.footer });
  }

  @Event()
  toggleSolo(): void {
    this.setState({ solo: !this.state.solo });
  }
}
