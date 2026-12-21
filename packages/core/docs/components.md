# Components and templates

A LiveTS component is a class that extends `LiveView`. It lives on the server,
one instance per open page. `render()` returns HTML; the browser never runs
component code.

## Minimal correct example

```ts
import { randomUUID } from 'node:crypto';
import { LiveView, Event, html } from '@magnusbag/livets-core';

interface TodoState {
  todos: { id: string; text: string; done: boolean }[];
  draft: string;
}

export class Todos extends LiveView {
  protected state: TodoState = { todos: [], draft: '' };

  mount() {
    this.setState({ todos: [], draft: '' });
  }

  render() {
    const { todos, draft } = this.state;
    return html`<section class="todos">
      <ul>
        ${todos.map(t => html`<li ts-key="${t.id}">${t.text}</li>`)}
      </ul>
      ${todos.length === 0 && html`<p class="muted">Nothing yet</p>`}
      <input value="${draft}" ts-on:input="setDraft" />
      <button ts-on:click="add">Add</button>
    </section>`;
  }

  @Event() setDraft(payload: { target?: { value?: string } }) {
    this.setState({ draft: String(payload.target?.value ?? '') });
  }

  @Event() add() {
    const text = this.state.draft.trim();
    if (!text) return;
    const todo = { id: randomUUID(), text, done: false };
    this.setState({ todos: [...this.state.todos, todo], draft: '' });
  }
}
```

Register it on a route of your Hono app:

```ts
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { LiveTSServer } from '@magnusbag/livets-core';

const app = new Hono();
const server = new LiveTSServer({ app, port: 3000 });
server.registerComponent('/todos', Todos, { title: 'Todos', styles: ['/app.css'] });
serve({ fetch: app.fetch, port: 3000 });
```

The third argument is `RenderOptions`: `title`, `meta` (name → content),
`styles` (stylesheet URLs) and `scripts` (loaded after the connector).

## Lifecycle

| Method      | Required | When                                                             |
| ----------- | -------- | ---------------------------------------------------------------- |
| `mount()`   | yes      | once, before the first render; may be `async`. Set initial state. |
| `render()`  | yes      | after mount and after every state change. Must be synchronous.   |
| `updated()` | no       | after each `setState` once mounted                               |
| `unmount()` | no       | when the component goes away (page closed, navigated away)       |

`this.props` holds the route's query-string parameters (strings), e.g.
`/chat?room=lobby` gives `{ room: 'lobby' }`. Treat them as user input.
`this.getComponentId()` returns the server-generated id.

Decorators need `"experimentalDecorators": true` in `tsconfig.json`
(TC39 standard decorators also work).

## Templates: `html`, `raw`, `classNames`

`html` is a tagged template. Interpolated values are HTML-escaped:

| Value                                       | Renders as                          |
| ------------------------------------------- | ----------------------------------- |
| string, number (incl. `0`), other objects   | stringified and escaped             |
| nested `html` result or `raw(...)`          | inserted as-is                      |
| array                                       | each item by these rules, joined    |
| `null`, `undefined`, `false`, `true`        | nothing                             |

```ts
import { html, raw, classNames } from '@magnusbag/livets-core';

html`<div class="${classNames('card', { active: isActive })}">${title}</div>`;
html`<article>${raw(trustedMarkdownHtml)}</article>`;
```

- Escaping is safe in text and quoted attributes. It is not safe inside
  `<script>`, `<style>`, unquoted attributes or `href` (no `javascript:` filter).
- `html` returns an `Html` value (a `String` object at runtime). Use
  `String(value)` when you need a primitive for `===` or `typeof`.
- Helper functions that return markup should return `Html` from `html`, and
  are composed by interpolating them.

## Rules

- **One root element.** LiveTS adds `data-livets-id` to the first element of
  the output and patches from there. A second top-level element is outside
  the component and is not updated correctly. Wrap everything in one element.
- Give list items that can be inserted, removed or reordered a stable
  `ts-key` (or `id`), so the differ moves rows instead of rewriting them.
- `render()` must be pure and fast: no I/O, no `await`. Load data in
  `mount()` or an event handler and keep it in state.
- Keep frequently updated components small: diff time grows with HTML size.

## Common wrong guesses

| Wrong                                          | Right                                           |
| ---------------------------------------------- | ----------------------------------------------- |
| JSX, `.tsx`, `React.FC`, `h()`                 | `html` tagged template in `render()`            |
| two top-level elements, e.g. `<h1>` then `<p>` | one wrapping element                            |
| `async render()`                               | synchronous `render()`, load data before       |
| `constructor() { this.state = ... }`           | `mount() { this.setState(...) }` or a field initializer |
| `this.state.count = 1`                         | `this.setState({ count: 1 })`                   |
| `{{ value }}`, `<%= value %>`                  | `${value}` inside the `html` template           |
| `dangerouslySetInnerHTML`, `{@html}`           | `raw(trustedHtml)`                              |
| `class={...}` objects                          | `class="${classNames(...)}"`                    |
| `ts-on:click="increment()"` or arrow functions | `ts-on:click="increment"` (method name only)    |
