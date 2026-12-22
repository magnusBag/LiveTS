/**
 * Test fixture: a list with add/remove, used by the e2e suite to exercise
 * structural DOM changes (children added/removed) through the differ.
 *
 * Written only against the public API. Handlers carry @Event(...) so they keep
 * working once the server only dispatches explicitly allowed event methods.
 */

import { LiveView, html, Event } from '@magnusbag/livets-core';

interface ListState {
  items: string[];
  nextId: number;
}

export class ListFixture extends LiveView<ListState> {
  protected state: ListState = { items: [], nextId: 1 };

  mount(): void {
    this.setState({ items: ['Item 1', 'Item 2'], nextId: 3 });
  }

  render(): string {
    const { items } = this.state;
    const rows = items
      .map(
        (item, index) =>
          html`<li class="list-item">
            <span class="label">${item}</span>
            <button class="remove" value="${index}" ts-on:click=${this.handler('remove')}>Remove</button>
          </li>`
      )
      .join('');

    // `rows` is already-escaped HTML built with html``; insert it as-is.
    return `<div id="list-fixture">
      <h1>List fixture</h1>
      <p id="list-count">${items.length}</p>
      <ul id="list">${rows}</ul>
      <button id="add" ts-on:click=${this.handler('add')}>Add</button>
      <button id="clear" ts-on:click=${this.handler('clear')}>Clear</button>
    </div>`;
  }

  @Event('add')
  add(): void {
    const { items, nextId } = this.state;
    this.setState({ items: [...items, `Item ${nextId}`], nextId: nextId + 1 });
  }

  @Event('remove')
  remove(payload: { target?: { value?: string } }): void {
    const index = Number.parseInt(payload?.target?.value ?? '', 10);
    if (Number.isNaN(index)) return;
    this.setState({ items: this.state.items.filter((_, i) => i !== index) });
  }

  @Event('clear')
  clear(): void {
    this.setState({ items: [] });
  }
}
