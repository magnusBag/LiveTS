# Loading states, debounce and throttle

Every event the browser sends carries a ref, and the server acknowledges it
when the handler is done (patched, nothing changed, failed or rejected).
While it is in flight the client shows a loading state.

## Minimal correct example

```ts
render() {
  return html`<div class="search">
    <input value="${this.state.q}" ts-on:input="search" ts-debounce="300" />
    <ul>${this.state.results.map((r: string) => html`<li>${r}</li>`)}</ul>
    <form ts-on:submit="create">
      <input name="title" value="${this.state.title}" ts-on:input="setTitle" />
      <button type="submit" ts-disable-with="Creating…">Create</button>
    </form>
  </div>`;
}
```

```css
.ts-loading { opacity: 0.6; cursor: progress; }
```

## What happens automatically

- The element that triggered the event and its component root get the class
  `ts-loading` and `aria-busy="true"` until the ack arrives. No opt-in.
- Everything in flight is cleared if the WebSocket drops.
- During `ts-nav` navigation `<html>` has the class `ts-loading`.

## Opt-in attributes

| Attribute               | Effect                                                                                      |
| ----------------------- | ------------------------------------------------------------------------------------------- |
| `ts-disable-with="…"`   | disables the element and swaps its text until the ack. On a form, put it on the submit button. Empty value: disable without changing text. |
| `ts-debounce="300"`     | on `ts-on:input`: one event after typing stops for 300 ms                                   |
| `ts-throttle="300"`     | on `ts-on:input`: at most one event per 300 ms (first and last are sent)                    |

Use `ts-disable-with` wherever a double click or double submit must not run
the handler twice. It is opt-in so rapid clicks on, say, a counter still work.
The server's render always wins: the ack's patches are applied after the
element is restored.

## Common wrong guesses

| Wrong                                            | Right                                    |
| ------------------------------------------------ | ---------------------------------------- |
| `phx-disable-with`, `hx-indicator`, `wire:loading` | `ts-disable-with`, `.ts-loading` CSS   |
| `phx-debounce="300"`, `hx-trigger="keyup delay:300ms"` | `ts-debounce="300"` on `ts-on:input` |
| `.phx-click-loading` / `.htmx-request` classes   | `.ts-loading`                            |
| `loading: true` in state to show a spinner during one event | `.ts-loading` CSS (the state render arrives only after the handler) |
| `ts-debounce` on `ts-on:click`                   | debounce/throttle apply to `input` only  |
