import { LiveView, Event, html } from '@magnusbag/livets-core';

type Option = 'tabs' | 'spaces';

const TOPIC = 'poll';
const totals: Record<Option, number> = { tabs: 0, spaces: 0 };
const LABEL: Record<Option, string> = { tabs: 'Tabs', spaces: 'Spaces' };

export class HomeView extends LiveView {
  mount() {
    this.setState({ totals: { ...totals }, mine: null as Option | null });
    this.subscribe(TOPIC, () => this.setState({ totals: { ...totals } }));
  }

  render() {
    const { totals: t, mine } = this.state;
    return html`<main>
      <h1>Tabs or spaces?</h1>
      <button data-testid="vote-tabs" ts-on:click="voteTabs">Tabs</button>
      <span data-testid="count-tabs">${t.tabs}</span>
      <button data-testid="vote-spaces" ts-on:click="voteSpaces">Spaces</button>
      <span data-testid="count-spaces">${t.spaces}</span>
      <p>Your vote: <span data-testid="my-vote">${mine ? LABEL[mine as Option] : 'None'}</span></p>
    </main>`;
  }

  @Event() voteTabs() {
    return this.vote('tabs');
  }

  @Event() voteSpaces() {
    return this.vote('spaces');
  }

  private async vote(option: Option) {
    const mine: Option | null = this.state.mine;
    if (mine === option) return;
    if (mine) totals[mine]--;
    totals[option]++;
    this.setState({ mine: option, totals: { ...totals } });
    await this.broadcast(TOPIC, null);
  }

  // Votes from pages that are closed stay counted, like a real poll.
}
