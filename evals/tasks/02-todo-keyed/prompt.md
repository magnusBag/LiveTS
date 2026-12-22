Make the home page (`/`) a todo list.

- A text input and an "Add" button add a todo. Pressing Enter in the input adds it too. Blank titles are ignored, and the input is cleared after adding.
- Each todo shows its title, a checkbox to mark it done, and a "Delete" button.
- Show how many todos are not done yet.
- New todos go at the end of the list.
- Adding, checking or deleting a todo must leave the other rows' elements alone: our accessibility tooling attaches to the row elements, so the rows that stay must be the same DOM elements, not re-created copies.
- Every visitor has their own list.

Our QA tests find elements by `data-testid`:

| data-testid | element |
|---|---|
| `new-todo` | the text input |
| `add` | the "Add" button |
| `todo-item` | each todo row (one per todo, in order) |
| `todo-title` | inside a row: the title text |
| `todo-toggle` | inside a row: the checkbox |
| `todo-delete` | inside a row: the "Delete" button |
| `items-left` | element whose text is just the number of todos not done |
