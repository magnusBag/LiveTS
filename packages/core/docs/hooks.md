# Client hooks (JS interop)

Hooks attach small browser-side widgets (charts, maps, date pickers) to
server-rendered elements, and pass events both ways. Use them only for what
the server cannot render; everything else stays in the component.

## Minimal correct example

Server component:

```ts
import { LiveView, Event, html } from '@magnusbag/livets-core';

export class Stats extends LiveView {
  mount() {
    this.setState({ total: 0, unit: 'visits', selected: null as string | null });
  }

  render() {
    return html`<div>
      <h2>Total: ${this.state.total}</h2>
      <div id="chart" ts-hook="Chart" ts-update="ignore" data-unit="${this.state.unit}"></div>
      <button ts-on:click="refresh">Refresh</button>
    </div>`;
  }

  @Event() refresh() {
    this.setState({ total: this.state.total + 1 });
    this.pushEvent('points', { values: [1, 2, 3] }); // to the hook, no re-render of it
  }

  // Called by the hook's this.pushEvent('picked', ...); validate, it is client input
  @Event() picked(payload: unknown) {
    const id = (payload as { id?: unknown } | null)?.id;
    if (typeof id === 'string') this.setState({ selected: id });
  }
}

server.registerComponent('/stats', Stats, { scripts: ['/hooks.js'] });
```

Browser script (`public/hooks.js`, served by your app):

```js
window.LiveTS = window.LiveTS || {};
window.LiveTS.hooks = window.LiveTS.hooks || {};
window.LiveTS.hooks.Chart = {
  mounted() {
    this.chart = drawChart(this.el); // `this` is per element
    this.handleEvent('points', ({ values }) => this.chart.add(values));
    this.el.addEventListener('pick', e => this.pushEvent('picked', { id: e.detail }));
  },
  updated() { this.chart.setUnit(this.el.dataset.unit); },
  destroyed() { this.chart.dispose(); },
  disconnected() { this.chart.setStale(true); },
  reconnected() { this.chart.setStale(false); }
};
```

## Rules

- `ts-hook="Name"` names a key of `window.LiveTS.hooks`. Give the element a
  stable `id` or `ts-key` so it keeps matching the same DOM node.
- `ts-update="ignore"`: the server never patches the element's children (its
  own attributes still are; use `data-*` attributes to pass small values to
  `updated()`). The region is re-created if it gains/loses the attribute, its
  tag changes, or an ancestor is replaced whole: keep it inside a stable,
  keyed parent.
- Register hooks with the pattern above (never replace `window.LiveTS`, it
  also holds the connector's exports). Scripts in `RenderOptions.scripts` run
  after the connector; hooks registered after page load mount immediately.
- Hook `this`: `el`, `componentId`, `pushEvent(name, payload)`,
  `handleEvent(name, cb)` (returns an unsubscribe fn), plus your own methods.
- Lifecycle: `mounted`, `updated`, `destroyed`, `disconnected`, `reconnected`.

## Pushes

- Server → hook: `this.pushEvent(name, payload)` in the component (JSON
  payload). Inside an event handler it is delivered after that event's patch.
  A push while the component is not joined (during `mount()`, before the
  first join, while reconnecting) is **dropped**: render initial data as
  `data-*` attributes instead.
- Hook → server: `this.pushEvent(name, payload)` in the hook calls the
  allowlisted handler `name` (`@Event()` etc.), on the event queue, followed
  by a re-render. Frames over 60 KiB are dropped; while disconnected up to
  100 are queued.

## Common wrong guesses

| Wrong                                          | Right                                       |
| ---------------------------------------------- | ------------------------------------------- |
| `phx-hook="Chart"`, `x-data`, `use:action`     | `ts-hook="Chart"`                           |
| `phx-update="ignore"`                          | `ts-update="ignore"`                        |
| `new LiveSocket(..., { hooks })`               | `window.LiveTS.hooks.Name = {...}`          |
| `window.LiveTS = { hooks: {...} }`             | add to the existing object (pattern above)  |
| `this.pushEventTo`, `this.liveSocket`          | `this.pushEvent`, `this.handleEvent`        |
| pushing initial data from `mount()`            | render it into `data-*` attributes          |
| hook element without `id`/`ts-key`             | stable `id` so the differ keeps the node    |
