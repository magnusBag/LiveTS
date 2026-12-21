Make the home page (`/`) a live country search over the list in `src/countries.ts` (don't change that file).

- A search box. As the user types, show the countries whose name contains the text, ignoring case, in the order they appear in the list.
- Show at most 10 results, plus the total number of matches.
- With an empty search box, show no results and a total of 0.
- Searching is expensive on our side, so don't search on every keystroke: search once the user has paused typing for about 300 ms. Results should appear within a second of the user stopping.

Our QA tests find elements by `data-testid`:

| data-testid | element |
|---|---|
| `search` | the search input |
| `result` | each result (its text is the country name) |
| `result-count` | element whose text is just the total number of matches |
