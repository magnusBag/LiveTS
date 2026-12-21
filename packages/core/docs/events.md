# Events and modifiers

The browser connector listens for DOM events on elements with a
`ts-on:<event>` attribute and sends them to the component that rendered the
element. The attribute value is the name of an allowlisted handler.

## Minimal correct example

```ts
import { LiveView, Event, html } from '@magnusbag/livets-core';

export class Signup extends LiveView {
  mount() {
    this.setState({ email: '', agree: false, plan: 'free', saved: false });
  }

  render() {
    const { email, agree, plan, saved } = this.state;
    return html`<form ts-on:submit="save">
      <input type="email" value="${email}" ts-on:input="setEmail" />
      <select ts-on:change="setPlan">
        <option value="free" ${plan === 'free' && 'selected'}>Free</option>
        <option value="pro" ${plan === 'pro' && 'selected'}>Pro</option>
      </select>
      <label><input type="checkbox" ${agree && 'checked'} ts-on:change="setAgree" /> I agree</label>
      <button type="submit" ts-disable-with="Saving…">Save</button>
      ${saved && html`<p>Saved.</p>`}
    </form>`;
  }

  @Event() setEmail(payload: { target?: { value?: string } }) {
    this.setState({ email: String(payload.target?.value ?? '') });
  }
  @Event() setPlan(payload: { target?: { value?: string } }) {
    const plan = payload.target?.value === 'pro' ? 'pro' : 'free';
    this.setState({ plan });
  }
  @Event() setAgree(payload: { target?: { checked?: boolean } }) {
    this.setState({ agree: payload.target?.checked === true });
  }
  @Event() async save() {
    // The submit event carries no form fields: use what is already in state.
    if (!this.state.agree) return;
    await saveSignup(this.state.email, this.state.plan);
    this.setState({ saved: true });
  }
}
```

## Binding syntax

`ts-on:<event>[.modifier...]="handlerName"`

- Events delegated in this version: `click`, `input`, `change`, `submit`.
  Any other event name (`keydown`, `keyup`, `blur`, `focus`, `mouseover`, …)
  matches the attribute syntax but is never sent.
- `.prevent` calls `preventDefault()`. `submit` always prevents the default.
- `.stop` calls `stopPropagation()`, but the connector listens on `document`,
  so it has no visible effect in this version: only the nearest element with a
  matching `ts-on:<event>` fires anyway, never its ancestors' bindings.
- `.once` removes the binding after the first event.
- The value is a handler name only: no arguments, no expressions.

## Payload

Handlers receive one argument:

```ts
{ type: 'input', target: { tagName: 'input', value: '…', checked: false, dataset: {} } }
```

- `value` is the element's `.value` (`''` for elements without one, such as
  a `<button>` or a `<form>`). `checked` is the element's `.checked`.
- `dataset` is always empty: `data-*` attributes are not sent. To tell rows
  apart, render a separate handler per action, or keep a selected id in
  state set by an `input`/`change` event.
- A `submit` event sends the form element: no field values. Mirror each
  field into state with `ts-on:input` (or `ts-on:change`) and read state in
  the submit handler.
- Validate everything: payloads are client input.

## Declaring handlers (allowlist)

Only declared handlers can be called. Three equivalent ways; prefer `@Event()`:

```ts
@Event() increment() {}                  // event name = method name
@Event('inc') increment() {}             // event name 'inc' → ts-on:click="inc"
static events = ['increment'];           // list of method names
mount() { this.on('increment', (event, payload) => { /* … */ }); }
```

Names starting with `_`, lifecycle names (`mount`, `render`, `updated`,
`unmount`, `handleUpload`, `constructor`) and anything defined on `LiveView`
itself are always refused. A refused event logs
`Rejected event '<name>' on component <id>: not a declared event handler`
on the server and does nothing in the browser.

Handlers may be `async`. Events for one component run one at a time, in
order; the server re-renders once the handler finishes and sends the patch.

## Common wrong guesses

| Wrong                                             | Right                                    |
| ------------------------------------------------- | ---------------------------------------- |
| `phx-click="inc"`, `@click`, `on:click`, `onClick` | `ts-on:click="inc"`                     |
| `ts-click="inc"`, `ts-on-click`, `ts:click`       | `ts-on:click="inc"`                      |
| `ts-on:click="inc(1)"`, `phx-value-id="1"`        | one handler per action; ids in state     |
| `ts-on:keydown.enter`, `ts-on:blur`               | not supported in this version            |
| `handleEvent(event, payload)` switch              | one `@Event()` method per event          |
| reading `payload.formData` / `payload.text` on submit | mirror fields into state first      |
| forgetting `@Event()`                             | without it the browser call is rejected  |
