import { LiveView, Event, html } from '@magnusbag/livets-core';

export class HomeView extends LiveView {
  mount() {
    this.setState({ values: [5, 3, 8] });
  }

  render() {
    const values: number[] = this.state.values;
    return html`<main>
      <h1>Numbers</h1>
      <p data-testid="values">${values.join(', ')}</p>
      <div
        id="chart"
        data-testid="chart"
        ts-hook="Chart"
        ts-update="ignore"
        data-values="${values.join(',')}"
      ></div>
      <button data-testid="add" ts-on:click="add">Add</button>
      <button data-testid="clear" ts-on:click="clear">Clear</button>
    </main>`;
  }

  @Event() add() {
    const value = 1 + Math.floor(Math.random() * 100);
    this.setState({ values: [...this.state.values, value] });
  }

  @Event() clear() {
    this.setState({ values: [] });
  }
}
