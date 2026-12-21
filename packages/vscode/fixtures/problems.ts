// Fixture: every LiveTS diagnostic at least once. Used by src/__tests__.
import { LiveView, Event, html } from '@magnusbag/livets-core';

export class Broken extends LiveView {
  render() {
    return html`
      <div>
        <button ts-on:click="incremnt">typo</button>
        <button ts-on:click="helper">not allowlisted</button>
        <button ts-on:click="nothingLikeIt">unknown</button>
        <button ts-on:click="">empty</button>
        <button ts-on:click="_secret">underscore</button>
        <button ts-on:clik="increment">bad event</button>
        <button ts-on:click.prevnt="increment">bad modifier</button>
        <button ts-onclick="increment">bad attribute</button>
        <div ts-update="always" ts-debounce="soon"></div>
        <button ts-on:click=${this.handler('incremnt')}>typed typo</button>
        <button ts-on:click=${this.handler('helper')}>typed not allowlisted</button>
        <input ts-on:input="setValue" />
      </div>
    `;
  }

  @Event() increment() {}
  @Event('input') setValue() {}
  helper() {}
}

// A base class from another file may add handlers: unknown names are not reported
import { SomeBase } from './elsewhere';
export class Unknown extends SomeBase {
  render() {
    return html`<button ts-on:click="fromBase">ok</button>`;
  }
}

// Not a component: attributes are still checked, handlers are not
export const fragment = html`<span ts-on:click="anything" ts-kye="1"></span>`;
