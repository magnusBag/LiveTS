/**
 * Todo list - a component written as a checkable state machine.
 *
 * The state schema, the payload schemas and the invariants below are checked
 * after every event in dev and in tests, and `explore(TodoMachineComponent)` from
 * @magnusbag/livets-testing sends random event sequences against them (see
 * src/__tests__/explore.test.ts and docs/design/state-machines.md).
 */

import {
  LiveView,
  Event,
  html,
  classNames,
  type InferOutput,
  type Invariants
} from '@magnusbag/livets-core';
import { z } from 'zod';

export const MAX_TODOS = 50;
export const MAX_TEXT = 120;

const Todo = z.object({
  id: z.number().int().positive(),
  text: z.string().min(1).max(MAX_TEXT),
  done: z.boolean()
});

const Filter = z.enum(['all', 'active', 'done']);

const TodoState = z.object({
  todos: z.array(Todo).max(MAX_TODOS),
  nextId: z.number().int().positive(),
  draft: z.string().max(MAX_TEXT),
  filter: Filter
});
export type TodoState = InferOutput<typeof TodoState>;

// Payloads, as the browser sends them for the bindings in render()
const DraftInput = z.object({ target: z.object({ value: z.string().max(MAX_TEXT) }) });
const TodoTarget = z.object({
  target: z.object({
    value: z
      .string()
      .regex(/^[1-9][0-9]{0,5}$/)
      .transform(Number)
  })
});
const FilterTarget = z.object({ target: z.object({ value: Filter }) });

export class TodoMachineComponent extends LiveView<TodoState> {
  static stateSchema = TodoState;
  static invariants: Invariants<TodoState> = {
    uniqueIds: s => new Set(s.todos.map(t => t.id)).size === s.todos.length,
    idsBelowNextId: s => s.todos.every(t => t.id < s.nextId),
    noBlankTodos: s => s.todos.every(t => t.text.trim() === t.text && t.text !== '')
  };

  mount(): void {
    this.setState({ todos: [], nextId: 1, draft: '', filter: 'all' });
  }

  render(): string {
    const { todos, draft, filter } = this.state;
    const visible = filter === 'all' ? todos : todos.filter(t => t.done === (filter === 'done'));
    const remaining = todos.filter(t => !t.done).length;
    const filterButton = (value: TodoState['filter'], label: string) =>
      html`<button
        class="${classNames('filter', { active: filter === value })}"
        value="${value}"
        ts-on:click=${this.handler('setFilter')}
      >
        ${label}
      </button>`;

    return html`
      <div id="todos">
        <h1>Todos</h1>
        <div class="new-todo">
          <input
            id="draft"
            maxlength="${MAX_TEXT}"
            placeholder="What needs doing?"
            value="${draft}"
            ts-on:input=${this.handler('updateDraft')}
          />
          <button id="add" ts-on:click=${this.handler('add')}>Add</button>
        </div>
        <ul id="todo-list">
          ${visible.map(
            t =>
              html`<li class="${classNames('todo', { done: t.done })}" ts-key="${t.id}">
                <input
                  type="checkbox"
                  value="${t.id}"
                  ${t.done ? 'checked' : ''}
                  ts-on:change=${this.handler('toggle')}
                />
                <span class="text">${t.text}</span>
                <button class="remove" value="${t.id}" ts-on:click=${this.handler('remove')}>
                  ×
                </button>
              </li>`
          )}
        </ul>
        <p id="remaining">${remaining} left</p>
        <div class="filters">
          ${filterButton('all', 'All')} ${filterButton('active', 'Active')}
          ${filterButton('done', 'Done')}
        </div>
        <button id="clear-done" ts-on:click=${this.handler('clearDone')}>Clear done</button>
      </div>
    `;
  }

  @Event({ payload: DraftInput })
  updateDraft(e: InferOutput<typeof DraftInput>): void {
    this.setState({ draft: e.target.value });
  }

  @Event()
  add(): void {
    const text = this.state.draft.trim();
    if (text === '' || this.state.todos.length >= MAX_TODOS) return;
    const { todos, nextId } = this.state;
    this.setState({
      todos: [...todos, { id: nextId, text, done: false }],
      nextId: nextId + 1,
      draft: ''
    });
  }

  @Event({ payload: TodoTarget })
  toggle(e: InferOutput<typeof TodoTarget>): void {
    const id = e.target.value;
    this.setState({
      todos: this.state.todos.map(t => (t.id === id ? { ...t, done: !t.done } : t))
    });
  }

  @Event({ payload: TodoTarget })
  remove(e: InferOutput<typeof TodoTarget>): void {
    this.setState({ todos: this.state.todos.filter(t => t.id !== e.target.value) });
  }

  @Event()
  clearDone(): void {
    this.setState({ todos: this.state.todos.filter(t => !t.done) });
  }

  @Event({ payload: FilterTarget })
  setFilter(e: InferOutput<typeof FilterTarget>): void {
    this.setState({ filter: e.target.value });
  }
}
