Make the home page (`/`) a single chat room that everyone who opens the app shares.

- A name input and a message input with a "Send" button (pressing Enter in the message input sends too).
- Sent messages appear immediately for everyone who has the page open, without reloading, in the order they were sent. Each message shows the sender's name and the text. A blank name shows as "Anonymous".
- Blank messages are ignored, and the message input is cleared after sending (the name stays).
- Someone who opens the page later sees the messages sent so far (keep the last 50 in memory).
- Messages are shown as plain text: if someone sends `<b>hi</b>`, everyone sees exactly that text, not bold.

Our QA tests find elements by `data-testid`:

| data-testid | element |
|---|---|
| `name` | the name input |
| `message` | the message input |
| `send` | the "Send" button |
| `chat-message` | each message in the list, oldest first |
