import { LiveView, Event, html } from '@magnusbag/livets-core';
import { nav } from './nav';

export class AboutView extends LiveView {
  mount() {
    this.setState({ likes: 0 });
  }

  render() {
    return html`<div>
      ${nav()}
      <main>
        <h1 data-testid="page-title">About</h1>
        <button data-testid="like" ts-on:click="like">Like</button>
        <span data-testid="likes">${this.state.likes}</span>
      </main>
    </div>`;
  }

  @Event() like() {
    this.setState({ likes: this.state.likes + 1 });
  }
}
