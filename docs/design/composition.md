# Design: component composition (children and slots)

Status: accepted, implemented in `packages/core/src/live-view.ts`.

## Problem

Every LiveView is mounted on its own: one route, one server-generated id, one
signed join token, one per-component event queue, one diff root. A page that
wants a list of items that each keep a bit of their own state (an "editing"
flag, a draft) has to keep all of it in one big component, keyed by item id.
That is what agents get wrong: the state for 30 rows lives in maps in the
parent, the handlers take an id from `data-*` attributes, and removing a row
leaks its map entries.

We want composition that an agent writes correctly the first time, so it must
look like what it already knows (React props and children, Phoenix
LiveComponents), be typed, and have one obvious way to do each thing.

## Two kinds of component

**Function components** are plain functions that return `html`. They have no
state, no events of their own and no lifecycle. They are the default: use one
whenever a piece of markup does not need to remember anything between
renders.

```ts
const Badge = (p: { label: string; tone?: 'ok' | 'warn' }) =>
  html`<span class="badge ${p.tone ?? 'ok'}">${p.label}</span>`;

render() {
  return html`<h1>${this.state.title} ${Badge({ label: 'beta' })}</h1>`;
}
```

Nothing in the framework is needed for these; they are documented as a
pattern. Events in their markup belong to whichever component renders them.

**Stateful children** (`LiveComponent`) have their own state, `@Event()`
handlers, timers and subscriptions, and a lifecycle. They are rendered by a
parent with `this.child(Class, props, slots?)`.

## API

```ts
interface TodoItemProps {
  todo: Todo;
  onToggle: (id: string) => void; // events flow up through typed callbacks
  onRemove: (id: string) => void;
}

class TodoItem extends LiveComponent<TodoItemProps> {
  mount() {
    // this.props is set; mount() must be synchronous
    this.setState({ editing: false, draft: this.props.todo.text });
  }
  render() {
    const { todo } = this.props;
    return html`<li>
      <input type="checkbox" ${todo.done ? 'checked' : ''} ts-on:change="toggle" />
      ${this.state.editing ? html`<input ts-on:input="draft" value="${this.state.draft}" />`
                           : html`<span ts-on:click="edit">${todo.text}</span>`}
      <button ts-on:click="remove">×</button>
    </li>`;
  }
  @Event() edit() { this.setState({ editing: true }); }        // child-local state
  @Event() toggle() { this.props.onToggle(this.props.todo.id); } // up to the parent
  @Event() remove() { this.props.onRemove(this.props.todo.id); }
}

class TodoList extends LiveView {
  render() {
    return html`<ul>
      ${this.state.todos.map((t: Todo) =>
        this.child(TodoItem, {
          id: t.id,                      // required: identity across renders
          todo: t,                       // props down
          onToggle: id => this.toggle(id),
          onRemove: id => this.remove(id)
        })
      )}
    </ul>`;
  }
}
```

Slots are `html` fragments passed as the third argument. `default` plus any
named slots; the slot names are a type parameter, so a typo is a compile
error:

```ts
class Card extends LiveComponent<{ title: string }, 'default' | 'footer'> {
  render() {
    return html`<section class="card">
      <h2>${this.props.title}</h2>
      ${this.slot()}                                   <!-- default slot -->
      ${this.hasSlot('footer') && html`<footer>${this.slot('footer')}</footer>`}
    </section>`;
  }
}

this.child(Card, { id: 'stats', title: 'Stats' }, {
  default: html`<p>${this.state.count} items</p>`,
  footer: html`<button ts-on:click="refresh">Refresh</button>` // handled by the parent
});
```

### Identity and keys

- `id` is required and must be unique among the direct children of one
  parent (any class). A duplicate `id` in one render throws.
- The child instance is kept in the parent, keyed by `id`. Rendering the same
  `id` again reuses the instance (its state survives), with the new props.
- Rendering an `id` with a different class than last time unmounts the old
  instance and mounts a new one.
- The child's root element gets `ts-key="<path>"` (unless it already has a
  `ts-key`), so the differ matches it by key when a list is reordered or an
  item is removed, and `data-livets-child="<path>"` for debugging.

### Props down

Props are whatever the parent passes, typed by the child's type parameter,
and read as `this.props`. They are replaced on every parent render; there is
no diffing or memoisation of props. A child keeps in `state` only what is its
own; anything the parent owns stays a prop. There is no "props changed" hook:
derive from `this.props` in `render()` instead. `mount()` sees the first
props, which is the place to seed local state from them (a draft from the
text being edited).

### Events up

One way: **typed callback props**. A child event handler calls
`this.props.onSomething(...)`, which is an ordinary function the parent passed
in, usually an arrow function that calls a parent method or `setState`.
Children and parent live in the same process and the same event queue, so a
callback is a plain synchronous (or `async`) call, fully typed, and visible
in "find references". We deliberately do not add a second, string-based
`emit('name')` mechanism.

### Events inside a child's markup

`ts-on:click="remove"` in a child's `render()` calls the child's `remove`
handler. The server rewrites the attribute value when it renders the child to
`@<path>:remove`, where `<path>` is the list of child ids from the root
component (`todo-3`, or `card/stats` for a grandchild; ids are
URI-encoded). The client sends the attribute value unchanged as the event
name, so the client and the wire protocol do not change. On the server, the
root component resolves the path through its children map and runs the
child's handler with the same allowlist rules as any LiveView (`@Event()`,
`static events`, `this.on()`; lifecycle and base-class names refused). An
event for a child that no longer exists is rejected like an unknown handler.

Slot content is scoped _lexically_: markup passed as a slot belongs to the
component that wrote it (the parent), not to the child that places it. The
child's render outputs a placeholder for each slot; scoping runs on the
child's own markup first and the slot content is substituted afterwards, so
`ts-on:` in slot content still reaches the parent. Forwarding a slot to a
grandchild (`{ default: this.slot() }`) works the same way.

### Lifecycle

| moment                                                 | what happens                                                                                                 |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| parent renders a new `id`                              | instance created with the props, `mount()` runs synchronously, then `render()`                               |
| parent renders a known `id`                            | props replaced, `render()`                                                                                   |
| child `setState` (event, timer, pub/sub)               | the root component re-renders (batched, on the root's queue)                                                 |
| parent render no longer includes the `id`              | child (and its children) unmounted after that render: `unmount()` runs, timers and subscriptions are cleared |
| root unmounted (navigated away, reaped, server closed) | all descendants unmounted                                                                                    |

`mount()` of a child must be synchronous (it runs inside the parent's
`render()`); returning a promise throws. Load data in the parent and pass it
down, or start it in `mount()` with `this.setTimeout`/a promise and
`setState` when it arrives.

## How rendering and diffing work: two options

### Option A: children as separate diff roots

Each child is a full LiveView with its own `data-livets-id`, join token,
queue and cached HTML. The parent renders a placeholder for it that the
differ treats as a `ts-update="ignore"` boundary; the client joins each child
separately and applies patches whose paths are relative to the child root.

- \+ A child update diffs only the child's HTML.
- \+ Children could, in principle, be rendered by a different node.
- − Every child needs a join token, a join round trip, a reap timer and a
  queue: a list of 200 rows is 200 joins on page load.
- − Parent and child updates are separate frames, so the DOM can show a new
  parent with an old child (or the reverse) between them. Callbacks from
  child to parent cross queues, which brings ordering and deadlock questions.
- − Needs changes in the Rust differ (nested roots inside a component),
  path computation on the client, the join protocol, recovery (N
  descriptors per page) and navigation (leave N components).
- − A parent re-render that moves or removes a child has to coordinate
  mount/unmount with the client's joins.

### Option B: children render into the parent's diff (chosen)

Children are objects owned by the parent, in the same process and the same
root component. The parent's `render()` inlines each child's HTML; the root
LiveView stays the only diff root, with one join token, one queue and one
cached HTML. Event routing uses the `@path:event` names above.

- \+ No change to the client, the wire protocol or the Rust core. Patches,
  loading states, hooks, `ts-update="ignore"`, navigation, drain and
  recovery work as before.
- \+ One render produces one atomic patch frame for parent and children
  together; callbacks are synchronous calls on one queue, so no ordering
  questions.
- \+ Keyed children (`ts-key`) let the existing keyed differ move or remove
  rows instead of rewriting them.
- − A child `setState` re-renders the whole root and diffs it. The differ
  is fast ([benchmarks](../../bench/RESULTS.md)) and the patch stays small;
  a page with very expensive renders can split into several routes or cache
  fragments. If this becomes a bottleneck, per-child render caching can be
  added later without changing the API.
- − All children of a page live on the node that serves the root, which is
  already true for the root itself.

Phoenix made the same choice for LiveComponents (they live in the parent
LiveView's process and render into its diff), which is also why the API
looks familiar.

## Recovery and navigation

- **Reconnect** (same node): the root is re-sent as a whole; children are
  part of its HTML and keep their state on the server.
- **Recovery** after a restart or on another node: the root is re-mounted
  from its signed token and re-renders, which re-creates children from the
  props it passes. With `static persist = true` on the root, children's
  state (`serializeState()`, by default `this.state`) is saved with the
  root's snapshot, keyed by child path, and restored when the child is
  re-created by the first render. Callbacks are props, so they are never
  persisted. Persistence is all or nothing per root; children have no
  `persist` flag of their own.
- **Live navigation** leaves the root, which unmounts every child.

## Limits (v1)

- `ts-hook` elements inside a child push their events to the root
  component, and `this.pushEvent()` in a child pushes to hooks via the
  root's id (hooks are not scoped to children).
- `allowUpload()` / `ts-upload` are root-component features.
- A `LiveComponent` cannot be registered as a route, and a `LiveView` cannot
  be rendered with `child()`; both throw.
