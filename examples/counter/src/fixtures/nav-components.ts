/**
 * Test fixtures for live navigation: two pages that link to each other with
 * `ts-nav`, each with its own counter. Page A can also navigate (live) and
 * redirect (full load) from a server handler.
 *
 * `liveNavComponents` holds the ids of mounted, not yet unmounted instances so
 * the e2e suite can check (via /fixtures/nav-status) that leaving a page
 * unmounts its component on the server right away.
 */

import { LiveView, html, Event } from '@magnusbag/livets-core';

export const liveNavComponents = new Set<string>();

interface NavState {
  count: number;
}

abstract class NavFixture extends LiveView<NavState> {
  protected state: NavState = { count: 0 };

  mount(): void {
    liveNavComponents.add(this.getComponentId());
    this.setState({ count: 0 });
  }

  unmount(): void {
    liveNavComponents.delete(this.getComponentId());
  }

  @Event('increment')
  increment(): void {
    this.setState({ count: this.state.count + 1 });
  }
}

export class NavAFixture extends NavFixture {
  render(): string {
    return html`<div id="nav-a">
      <h1>Nav A</h1>
      <p>Count: <span id="nav-count">${this.state.count}</span></p>
      <button id="nav-increment" ts-on:click=${this.handler('increment')}>+1</button>
      <a id="to-b" href="/fixtures/nav-b" ts-nav>Go to B</a>
      <a id="to-b-plain" href="/fixtures/nav-b">Go to B (plain link)</a>
      <button id="navigate-b" ts-on:click=${this.handler('goToB')}>Navigate to B</button>
      <button id="redirect-b" ts-on:click=${this.handler('redirectToB')}>Redirect to B</button>
    </div>`;
  }

  @Event('goToB')
  goToB(): void {
    this.setState({ count: this.state.count + 1 });
    this.navigate('/fixtures/nav-b');
  }

  @Event('redirectToB')
  redirectToB(): void {
    this.redirect('/fixtures/nav-b');
  }
}

export class NavBFixture extends NavFixture {
  render(): string {
    return html`<div id="nav-b">
      <h1>Nav B</h1>
      <p>Count: <span id="nav-count">${this.state.count}</span></p>
      <button id="nav-increment" ts-on:click=${this.handler('increment')}>+1</button>
      <a id="to-a" href="/fixtures/nav-a" ts-nav>Back to A</a>
    </div>`;
  }
}
