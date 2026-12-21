import { LiveView, Event, html } from '@magnusbag/livets-core';
import { COUNTRIES } from './countries';

export class HomeView extends LiveView {
  mount() {
    this.setState({ query: '', matches: [] as string[] });
  }

  render() {
    const { query, matches } = this.state;
    return html`<main>
      <h1>Countries</h1>
      <input data-testid="search" type="search" value="${query}" ts-on:input="search" ts-debounce="300" />
      <p><span data-testid="result-count">${matches.length}</span> matches</p>
      <ul>
        ${(matches as string[]).slice(0, 10).map(name => html`<li data-testid="result" ts-key="${name}">${name}</li>`)}
      </ul>
    </main>`;
  }

  @Event() search(payload: { target: { value: string } }) {
    const query = payload.target.value;
    const q = query.trim().toLowerCase();
    const matches = q ? COUNTRIES.filter(c => c.toLowerCase().includes(q)) : [];
    this.setState({ query, matches });
  }
}
