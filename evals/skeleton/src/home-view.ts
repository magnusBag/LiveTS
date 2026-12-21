import { LiveView, html } from '@magnusbag/livets-core';

export class HomeView extends LiveView {
  mount() {
    this.setState({});
  }

  render() {
    return html`<main>
      <h1>Hello</h1>
    </main>`;
  }
}
