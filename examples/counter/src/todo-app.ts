/**
 * Composition example (route /todo-app): a todo list whose rows are stateful
 * `TodoItem` children, inside a `Layout` component with named slots, plus a
 * stateless function component (`Badge`). See docs/design/composition.md.
 *
 * - Props down: each TodoItem gets its `todo` and callbacks.
 * - Events up: TodoItem calls `onToggle` / `onRename` / `onRemove`.
 * - Child state: a row's "editing" flag and draft live in the row, and
 *   survive the parent re-rendering (adding a todo, toggling another).
 * - Unmount: a removed todo's TodoItem is unmounted; `liveTodoItems` lets
 *   the e2e suite check that through /todo-app/status.
 */

import { LiveView, LiveComponent, Event, html, classNames } from '@magnusbag/livets-core';

export interface Todo {
  id: string;
  text: string;
  done: boolean;
}

/** TodoItem children currently mounted, on any page (for the e2e suite). */
export const liveTodoItems = new Set<TodoItem>();

// ----- function component: no state, just markup -----

const Badge = (p: { count: number; label: string }) =>
  html`<span class="badge" data-count="${p.count}">${p.count} ${p.label}</span>`;

// ----- layout with named slots -----

/**
 * Page chrome. The parent fills `header`, `default` and `footer`. The
 * sidebar toggle is the layout's own state; the slot content (and the
 * handlers in it) belong to the parent.
 */
export class Layout extends LiveComponent<{ title: string }, 'default' | 'header' | 'footer'> {
  mount(): void {
    this.setState({ showHelp: false });
  }

  render(): string {
    return html`<div class="layout">
      <header class="layout-header">
        <h1>${this.props.title}</h1>
        ${this.slot('header')}
        <button class="help-toggle" ts-on:click="toggleHelp">
          ${this.state.showHelp ? 'Hide help' : 'Help'}
        </button>
      </header>
      ${
        this.state.showHelp &&
        html`<aside class="help">Click a todo's text to edit it. Rows keep their own state.</aside>`
      }
      <main>${this.slot()}</main>
      ${this.hasSlot('footer') && html`<footer class="layout-footer">${this.slot('footer')}</footer>`}
    </div>`;
  }

  @Event() toggleHelp(): void {
    this.setState({ showHelp: !this.state.showHelp });
  }
}

// ----- stateful child -----

interface TodoItemProps {
  todo: Todo;
  onToggle: (id: string) => void;
  onRename: (id: string, text: string) => void;
  onRemove: (id: string) => void;
}

export class TodoItem extends LiveComponent<TodoItemProps> {
  mount(): void {
    liveTodoItems.add(this);
    this.setState({ editing: false, draft: this.props.todo.text });
  }

  unmount(): void {
    liveTodoItems.delete(this);
  }

  /** The todo's text (read by /todo-app/status). */
  get text(): string {
    return this.props.todo.text;
  }

  render(): string {
    const { todo } = this.props;
    const { editing, draft } = this.state;
    return html`<li class="${classNames('todo', { done: todo.done, editing })}" data-id="${todo.id}">
      <input class="toggle" type="checkbox" ${todo.done ? 'checked' : ''} ts-on:change="toggle" />
      ${
        editing
          ? html`<input class="draft" value="${draft}" ts-on:input="setDraft" />
            <button class="save" ts-on:click="save">Save</button>
            <button class="cancel" ts-on:click="cancel">Cancel</button>`
          : html`<span class="text" ts-on:click="edit">${todo.text}</span>`
      }
      <button class="remove" ts-on:click="remove">×</button>
    </li>`;
  }

  // Child-local state
  @Event() edit(): void {
    this.setState({ editing: true, draft: this.props.todo.text });
  }

  @Event() setDraft(payload: { target?: { value?: string } }): void {
    this.setState({ draft: String(payload?.target?.value ?? '') });
  }

  @Event() cancel(): void {
    this.setState({ editing: false });
  }

  // Events up: plain calls to the parent's typed callbacks
  @Event() save(): void {
    const text = String(this.state.draft).trim();
    if (text) this.props.onRename(this.props.todo.id, text);
    this.setState({ editing: false });
  }

  @Event() toggle(): void {
    this.props.onToggle(this.props.todo.id);
  }

  @Event() remove(): void {
    this.props.onRemove(this.props.todo.id);
  }
}

// ----- the page (root LiveView) -----

interface TodoAppState {
  todos: Todo[];
  draft: string;
  nextId: number;
}

export class TodoApp extends LiveView {
  protected state: TodoAppState = { todos: [], draft: '', nextId: 1 };

  mount(): void {
    this.setState({
      todos: [
        { id: 't1', text: 'Write the design note', done: true },
        { id: 't2', text: 'Ship composition', done: false }
      ],
      nextId: 3
    });
  }

  render(): string {
    const { todos, draft } = this.state;
    const open = todos.filter(t => !t.done).length;
    return html`<div id="todo-app">
      ${this.child(
        Layout,
        { id: 'layout', title: 'Todos' },
        {
          header: Badge({ count: open, label: 'open' }),
          default: html`<form class="new-todo" ts-on:submit="add">
              <input class="new-text" value="${draft}" placeholder="What needs doing?" ts-on:input="setDraft" />
              <button type="submit" class="add">Add</button>
            </form>
            <ul class="todos">
              ${todos.map(todo =>
                this.child(TodoItem, {
                  id: todo.id,
                  todo,
                  onToggle: id => this.toggle(id),
                  onRename: (id, text) => this.rename(id, text),
                  onRemove: id => this.remove(id)
                })
              )}
            </ul>`,
          footer: html`<span class="total">${todos.length} total</span>
            <button class="clear-done" ts-on:click="clearDone">Clear done</button>`
        }
      )}
    </div>`;
  }

  // Handlers of the parent's own markup (also inside the Layout's slots)
  @Event() setDraft(payload: { target?: { value?: string } }): void {
    this.setState({ draft: String(payload?.target?.value ?? '') });
  }

  @Event() add(): void {
    const text = this.state.draft.trim();
    if (!text) return;
    const id = `t${this.state.nextId}`;
    this.setState({
      todos: [...this.state.todos, { id, text, done: false }],
      draft: '',
      nextId: this.state.nextId + 1
    });
  }

  @Event() clearDone(): void {
    this.setState({ todos: this.state.todos.filter(t => !t.done) });
  }

  // Callbacks the children call
  private toggle(id: string): void {
    this.setState({
      todos: this.state.todos.map(t => (t.id === id ? { ...t, done: !t.done } : t))
    });
  }

  private rename(id: string, text: string): void {
    this.setState({ todos: this.state.todos.map(t => (t.id === id ? { ...t, text } : t)) });
  }

  private remove(id: string): void {
    this.setState({ todos: this.state.todos.filter(t => t.id !== id) });
  }
}
