import { LiveView, html } from '@magnusbag/livets-core';
import { layout } from '../layout';

interface HomeState {
  now: string;
}

const time = () => new Date().toLocaleTimeString('en-GB');

/** A page that updates itself: a timer on the server pushes the new time. */
export class HomePage extends LiveView {
  protected state: HomeState = { now: time() };

  mount(): void {
    this.setState({ now: time() });
    // Owned by the component: cleared when the page is left or closed.
    this.setInterval(() => this.setState({ now: time() }), 1000);
  }

  render(): string {
    return layout(
      '/',
      html`
        <h1>{{name}}</h1>
        <p>
          Every page here is a LiveTS component, rendered on the server and kept up to date over a
          WebSocket. The links above use <code>ts-nav</code>, so moving between pages does not
          reload the browser.
        </p>
        <p class="muted">Server time: <span id="server-time">${this.state.now}</span></p>
        <p>
          Open <a href="/counter" ts-nav>the shared counter</a> or <a href="/chat" ts-nav>the chat</a>
          in two windows: both use pub/sub, so every window sees every change.
        </p>
      `
    );
  }
}
