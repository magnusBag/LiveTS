import { html } from '@magnusbag/livets-core';

export const nav = () => html`<nav>
  <a data-testid="nav-home" href="/" ts-nav>Home</a>
  <a data-testid="nav-about" href="/about" ts-nav>About</a>
</nav>`;
