import { LiveView, Event, html } from '@magnusbag/livets-core';
import { MESSAGES, type Message } from './messages';

/** Browser side: forwards shortcut keys to the server, except while typing. */
export const SHORTCUTS_HOOK = `
window.LiveTS = window.LiveTS || {};
window.LiveTS.hooks = window.LiveTS.hooks || {};
window.LiveTS.hooks.Shortcuts = {
  mounted() {
    this.onKey = e => {
      const t = e.target;
      const typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (typing && e.key !== 'Escape') return;
      if (!['j', 'k', 'x', 'Enter', 'Escape'].includes(e.key)) return;
      e.preventDefault();
      this.pushEvent('shortcut', { key: e.key });
    };
    document.addEventListener('keydown', this.onKey);
  },
  destroyed() {
    document.removeEventListener('keydown', this.onKey);
  }
};
`;

export class HomeView extends LiveView {
  mount() {
    this.setState({
      query: '',
      selected: MESSAGES[0]?.id ?? null,
      starred: [] as number[],
      open: null
    });
  }

  private visible(): Message[] {
    const q = String(this.state.query).trim().toLowerCase();
    return q ? MESSAGES.filter(m => m.subject.toLowerCase().includes(q)) : MESSAGES;
  }

  render() {
    const { query, selected, starred, open } = this.state;
    const opened = MESSAGES.find(m => m.id === open);
    return html`<main ts-hook="Shortcuts" id="inbox">
      <h1>Inbox</h1>
      <input data-testid="search" type="search" placeholder="Search" value="${query}" ts-on:input="search" />
      <ul>
        ${this.visible().map(
          m => html`<li
            data-testid="message"
            ts-key="${m.id}"
            aria-selected="${m.id === selected ? 'true' : 'false'}"
            data-starred="${starred.includes(m.id) ? 'true' : 'false'}"
          >
            ${starred.includes(m.id) ? '★' : '☆'} <b>${m.from}</b> ${m.subject}
          </li>`
        )}
      </ul>
      ${
        opened &&
        html`<article data-testid="detail">
        <h2>${opened.subject}</h2>
        <p>${opened.body}</p>
      </article>`
      }
    </main>`;
  }

  @Event() search(payload: { target: { value: string } }) {
    this.setState({ query: payload.target.value });
    this.setState({ selected: this.visible()[0]?.id ?? null });
  }

  @Event() shortcut(payload: unknown) {
    const key = (payload as { key?: unknown })?.key;
    const list = this.visible();
    const index = list.findIndex(m => m.id === this.state.selected);
    const selected = this.state.selected;
    switch (key) {
      case 'j':
        if (index < list.length - 1) this.setState({ selected: list[index + 1]!.id });
        break;
      case 'k':
        if (index > 0) this.setState({ selected: list[index - 1]!.id });
        break;
      case 'x': {
        if (selected == null) break;
        const starred: number[] = this.state.starred;
        this.setState({
          starred: starred.includes(selected)
            ? starred.filter(id => id !== selected)
            : [...starred, selected]
        });
        break;
      }
      case 'Enter':
        if (selected != null) this.setState({ open: selected });
        break;
      case 'Escape':
        this.setState({ open: null });
        break;
    }
  }
}
