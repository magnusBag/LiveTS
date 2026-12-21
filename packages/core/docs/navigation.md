# Navigation

Each route registered with `server.registerComponent(path, Component)` is a
full page. Links marked `ts-nav` swap pages over the open WebSocket without a
full reload; handlers can navigate with `this.navigate()` or `this.redirect()`.

## Minimal correct example

```ts
import { LiveView, Event, html, type Html } from '@magnusbag/livets-core';

// A shared layout is a plain function that returns Html, used inside render()
function layout(current: string, body: Html): Html {
  const link = (href: string, label: string) =>
    html`<a href="${href}" ts-nav aria-current="${href === current ? 'page' : 'false'}">${label}</a>`;
  return html`<div class="app">
    <nav>${link('/', 'Home')} ${link('/items', 'Items')}</nav>
    <main>${body}</main>
  </div>`;
}

export class Items extends LiveView {
  mount() {
    this.setState({ items: ['a', 'b'] });
  }
  render() {
    return layout('/items', html`<ul>${this.state.items.map((i: string) => html`<li>${i}</li>`)}</ul>
      <button ts-on:click="done">Done</button>`);
  }
  @Event() done() {
    this.navigate('/'); // live, like a ts-nav link
  }
}

server.registerComponent('/', Home, { title: 'Home' });
server.registerComponent('/items', Items, { title: 'Items' });
```

## `ts-nav` links

```html
<a href="/items" ts-nav>All items</a>
```

On a plain left click the client fetches the route with the header
`X-LiveTS-Nav: 1`, replaces the content of the page's `[data-livets-root]`
element, updates `document.title` and history, and joins the new component
on the same WebSocket. Back/forward work the same way. Modifier clicks,
`target`/`download` links, other origins and same-page `#hash` links are left
to the browser. If the response is not a LiveTS page, or needs stylesheets or
scripts the current page has not loaded, the client does a normal page load.
While the fetch runs, `<html>` has the class `ts-loading`.

## From a handler

```ts
@Event() async save() {
  await db.save(this.state.item);
  this.navigate('/items');                       // live navigation
}
@Event() logout() {
  this.redirect('/login', { replace: true });    // full page load
}
```

- `navigate(to)` takes a same-origin path starting with `/`.
- `redirect(to)` also accepts an absolute `http(s)` URL.
- Both take `{ replace: true }` and throw on any other target.
- They also work from timers and pub/sub handlers. A handler that throws
  does not navigate.

## Pages and layout

- The server wraps each page in its own HTML document (title, meta, styles,
  scripts from `RenderOptions`, the connector script and a
  `<div data-livets-root>`). You do not write `<html>` or load the connector.
- Shared chrome (nav, footer) is a function returning `Html`, called inside
  each component's `render()`. Keep the single root element rule.
- Route parameters: only the query string reaches the component, as
  `this.props` (strings). Use `/items?id=42`, not `/items/:id`.

## Common wrong guesses

| Wrong                                                  | Right                                   |
| ------------------------------------------------------ | --------------------------------------- |
| `live_redirect`, `push_navigate`, `<Link>`, `router.push` | `this.navigate('/x')` or `ts-nav`    |
| `data-phx-link="redirect"`, `hx-boost`                 | `<a href="/x" ts-nav>`                  |
| `registerComponent('/items/:id', …)` + `this.params`   | `/items?id=42` → `this.props.id`        |
| `this.navigate('items')`, `this.navigate('https://…')` | leading `/`; external URLs: `redirect`  |
| rendering `<html>`/`<body>` in `render()`              | the server adds the document            |
| `window.location = …` from a hook                       | `ts-nav` link or server `navigate`      |
