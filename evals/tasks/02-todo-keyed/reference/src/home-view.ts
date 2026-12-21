import { LiveView, Event, html } from '@magnusbag/livets-core';

interface Todo {
  id: number;
  title: string;
  done: boolean;
}

export class HomeView extends LiveView {
  private nextId = 1;

  mount() {
    this.setState({ todos: [] as Todo[], draft: '' });
  }

  render() {
    const todos: Todo[] = this.state.todos;
    const left = todos.filter(t => !t.done).length;
    return html`<main>
      <h1>Todos</h1>
      <form ts-on:submit="add">
        <input data-testid="new-todo" name="title" value="${this.state.draft}" ts-on:input="draft" autocomplete="off" />
        <button data-testid="add" type="submit">Add</button>
      </form>
      <ul>
        ${todos.map(
          t => html`<li data-testid="todo-item" ts-key="${t.id}">
            <input data-testid="todo-toggle" type="checkbox" ${t.done ? 'checked' : ''} ts-on:change="toggle" data-id="${t.id}" value="${t.id}" />
            <span data-testid="todo-title">${t.title}</span>
            <button data-testid="todo-delete" ts-on:click="remove" value="${t.id}">Delete</button>
          </li>`
        )}
      </ul>
      <p><span data-testid="items-left">${left}</span> left</p>
    </main>`;
  }

  @Event() draft(payload: { target: { value: string } }) {
    this.setState({ draft: payload.target.value });
  }

  @Event() add() {
    const title = String(this.state.draft ?? '').trim();
    if (!title) return;
    this.setState({
      todos: [...this.state.todos, { id: this.nextId++, title, done: false }],
      draft: ''
    });
  }

  @Event() toggle(payload: { target: { value: string } }) {
    const id = Number(payload.target.value);
    this.setState({
      todos: this.state.todos.map((t: Todo) => (t.id === id ? { ...t, done: !t.done } : t))
    });
  }

  @Event() remove(payload: { target: { value: string } }) {
    const id = Number(payload.target.value);
    this.setState({ todos: this.state.todos.filter((t: Todo) => t.id !== id) });
  }
}
