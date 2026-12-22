Make the home page (`/`) a live clock.

- Show the server's current local time as `HH:MM:SS` (24-hour clock).
- The time updates every second on its own, without the user doing anything and without reloading the page.
- Also show how many seconds this page has been open, counting up by one every second from 0.
- The first HTML the server sends already contains the time.

Our QA tests find elements by `data-testid`:

| data-testid | element |
|---|---|
| `clock` | element whose text is just the time, e.g. `14:03:59` |
| `seconds-open` | element whose text is just the number of seconds the page has been open |
