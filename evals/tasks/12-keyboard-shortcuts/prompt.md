Make the home page (`/`) an inbox for the messages in `src/messages.ts` (don't change that file), driven by keyboard shortcuts like Gmail's.

- List the messages (sender and subject), in file order. One message is selected at a time; the first one is selected when the page opens.
- Keyboard shortcuts, anywhere on the page:
  - `j` selects the next message, `k` the previous one (stop at the ends, no wrapping).
  - `x` stars or unstars the selected message.
  - `Enter` opens the selected message: show its subject and body in a detail pane.
  - `Escape` closes the detail pane.
- A search box above the list filters messages whose subject contains the text (ignoring case); the first match becomes selected. While the user is typing in the search box, the letter shortcuts must not fire (typing "jk" just types "jk").
- Selection, stars and the open message are kept on the server, per visitor.

Our QA tests find elements by `data-testid`:

| data-testid | element |
|---|---|
| `search` | the search input |
| `message` | each message row in the list; the selected row has `aria-selected="true"` (others `"false"`), and a starred row has `data-starred="true"` |
| `detail` | the detail pane, only present (or visible) while a message is open; it contains the subject and body |
