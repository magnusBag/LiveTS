Turn the home page (`/`) into a counter.

- Show the current count, starting at 0.
- A number input sets the step (default 1).
- A "+" button adds the step to the count, a "−" button subtracts it, and "Reset" sets the count back to 0.
- The count updates in place, without reloading the page, and the first HTML the server sends already shows the count.
- Every visitor has their own count.

Our QA tests find elements by `data-testid`, so please use these:

| data-testid | element |
|---|---|
| `count` | element whose text is just the current count, e.g. `3` |
| `step` | the step `<input type="number">` |
| `increment` | the "+" button |
| `decrement` | the "−" button |
| `reset` | the "Reset" button |
