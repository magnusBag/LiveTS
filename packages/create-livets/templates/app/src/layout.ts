import { html, type Html } from '@magnusbag/livets-core';

const LINKS = [
  { href: '/', label: 'Home' },
  { href: '/counter', label: 'Shared counter' },
  { href: '/chat', label: 'Chat' }
];

/**
 * The navigation every page renders, around the page's content. `ts-nav` links
 * swap the page over the open WebSocket instead of doing a full page load.
 *
 * A component must render a single root element: LiveTS tracks and patches
 * that element, so everything goes inside the one `<div>`.
 */
export function layout(current: string, body: Html): Html {
  const links = LINKS.map(
    link =>
      html`<a href="${link.href}" ts-nav aria-current="${link.href === current ? 'page' : 'false'}"
        >${link.label}</a
      >`
  );
  return html`<div class="app">
    <nav>${links}</nav>
    <main class="card page">${body}</main>
  </div>`;
}
