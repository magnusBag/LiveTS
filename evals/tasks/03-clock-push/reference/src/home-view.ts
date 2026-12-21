import { LiveView, html } from '@magnusbag/livets-core';

const pad = (n: number) => String(n).padStart(2, '0');
const now = () => {
  const d = new Date();
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

export class HomeView extends LiveView {
  mount() {
    this.setState({ time: now(), open: 0 });
    // Owned by the component: cleared when the page goes away.
    this.setInterval(() => this.setState({ time: now(), open: this.state.open + 1 }), 1000);
  }

  render() {
    return html`<main>
      <h1>Server time</h1>
      <p><time data-testid="clock">${this.state.time}</time></p>
      <p>Open for <span data-testid="seconds-open">${this.state.open}</span> s</p>
    </main>`;
  }
}
