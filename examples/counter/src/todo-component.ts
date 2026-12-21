/**
 * A todo list with declared effects (see the README's "Effects" section).
 *
 * - `static effects` lets every handler (and mount) read the todos table.
 * - Writing needs `db:todos.write`, declared only on the handlers that write.
 * - `suggest` calls an external API through `this.fx.fetch`, declared as
 *   `net:localhost` (the example serves the "external" API itself).
 *
 * The database is whatever `db` adapter the server (or a test) was given:
 * `new LiveTSServer({ effects: { db: new MemoryDb() } })`.
 */

import { LiveView, Event, html, type LiveEvent, type MemoryTable } from '@magnusbag/livets-core';

export interface Todo {
  id: string;
  title: string;
  done: boolean;
}

interface TodoState {
  todos: Todo[];
  draft: string;
}

/** Base URL of the suggestion API (set by index.ts; tests stub fetch instead). */
export const todoApi = { base: 'http://localhost:3000' };

export class TodoComponent extends LiveView<TodoState> {
  static effects = ['db:todos.read'];

  protected get todos(): MemoryTable<Todo> {
    return this.fx.db<MemoryTable<Todo>>('todos');
  }

  async mount(): Promise<void> {
    this.setState({ todos: await this.todos.list(), draft: '' });
  }

  render(): string {
    const { todos, draft } = this.state;
    const open = todos.filter(t => !t.done).length;
    return html`<div id="todos">
      <h1>Todos</h1>
      <form ts-on:submit=${this.handler('add')}>
        <input id="todo-draft" name="title" value="${draft}" ts-on:input=${this.handler('draft')} />
        <button id="todo-add" type="submit">Add</button>
        <button id="todo-suggest" type="button" ts-on:click=${this.handler('suggest')}>
          Suggest
        </button>
      </form>
      <p id="todo-open">${open} open</p>
      <ul id="todo-list">
        ${todos.map(
          t =>
            html`<li class="${t.done ? 'todo done' : 'todo'}">
              <button class="todo-toggle" value="${t.id}" ts-on:click=${this.handler('toggle')}>
                ${t.done ? 'Undo' : 'Done'}
              </button>
              <span class="todo-title">${t.title}</span>
            </li>`
        )}
      </ul>
      ${this.renderExtra()}
    </div>`;
  }

  /** Extra markup for subclasses (the e2e fixture adds a button). */
  protected renderExtra(): string {
    return '';
  }

  @Event()
  draft(e: LiveEvent): void {
    this.setState({ draft: e.target.value ?? '' });
  }

  @Event({ effects: ['db:todos.write'] })
  async add(): Promise<void> {
    const title = this.state.draft.trim();
    if (!title) return;
    await this.todos.insert({ title, done: false });
    this.setState({ todos: await this.todos.list(), draft: '' });
  }

  @Event({ effects: ['db:todos.write'] })
  async toggle(e: LiveEvent): Promise<void> {
    const todo = await this.todos.get(e.target.value ?? '');
    if (!todo) return;
    await this.todos.update(todo.id, { done: !todo.done });
    this.setState({ todos: await this.todos.list() });
  }

  @Event({ effects: ['net:localhost'] })
  async suggest(): Promise<void> {
    const res = await this.fx.fetch(`${todoApi.base}/api/todo-suggestion`);
    const { title } = (await res.json()) as { title: string };
    this.setState({ draft: title });
  }
}
