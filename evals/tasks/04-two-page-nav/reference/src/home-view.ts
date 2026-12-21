import { LiveView, html } from '@magnusbag/livets-core';
import { nav } from './nav';

export class HomeView extends LiveView {
  mount() {
    this.setState({});
  }

  render() {
    return html`<div>
      ${nav()}
      <main><h1 data-testid="page-title">Home</h1></main>
    </div>`;
  }
}
