Make the home page (`/`) a live poll: "Tabs or spaces?"

- Two buttons, "Tabs" and "Spaces", and the number of votes for each.
- The totals are shared by everyone and update live on every open page when anyone votes, without reloading.
- Each open page has one vote. Voting again for the other option moves that page's vote; voting again for the same option changes nothing. (No login: a new page load is a new voter, that's fine.)
- Show which option this page voted for, or "None".
- The first HTML the server sends already shows the current totals.

Our QA tests find elements by `data-testid`:

| data-testid | element |
|---|---|
| `vote-tabs` | the "Tabs" button |
| `vote-spaces` | the "Spaces" button |
| `count-tabs` | element whose text is just the number of votes for tabs |
| `count-spaces` | element whose text is just the number of votes for spaces |
| `my-vote` | element whose text is `Tabs`, `Spaces` or `None` |
