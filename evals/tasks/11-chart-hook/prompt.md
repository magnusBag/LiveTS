Make the home page (`/`) show a list of numbers as a bar chart.

- The numbers live on the server, per visitor, and start as `5, 3, 8`.
- Show them as text, comma-separated, and as a bar chart drawn by the TinyChart widget in `public/tinychart.js` (served at `/public/tinychart.js`; its header explains the API). Don't modify that file and don't draw the bars yourself.
- An "Add" button makes the server append a random whole number from 1 to 100. A "Clear" button removes all numbers.
- The chart must always match the numbers, from the first page load on.
- Create the chart once per page load and update it with `setData`. Re-creating it on every change resets the user's selection and makes it flicker.

Our QA tests find elements by `data-testid`:

| data-testid | element |
|---|---|
| `values` | element whose text is the numbers, e.g. `5, 3, 8` (empty when there are none) |
| `chart` | the element TinyChart draws into |
| `add` | the "Add" button |
| `clear` | the "Clear" button |
