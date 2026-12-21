import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LiveView } from '../live-view';
import { html } from '../utils';

class ListView extends LiveView {
  protected state = { items: ['one', '<two>'], showFooter: false };

  async mount(): Promise<void> {}

  render(): string {
    const { items, showFooter } = this.state;
    return html`<ul class="list">${items.map(i => html`<li>${i}</li>`)}</ul>${showFooter && html`<footer></footer>`}`;
  }
}

test('LiveView._render() consumes html`` output unchanged', async () => {
  const view = new ListView();
  await view._mount();
  const out = view._render();
  assert.equal(typeof out, 'string');
  assert.match(out, /^<ul data-ts-sel="[^"]+" class="list" data-livets-id="[^"]+"><li>one<\/li><li>&lt;two&gt;<\/li><\/ul>$/);
});
