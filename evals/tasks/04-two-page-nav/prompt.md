Turn the app into a small two-page site.

- `/` is the home page with the heading "Home" and the browser tab title "Home".
- `/about` is a second page with the heading "About", the tab title "About", and a "Like" button with a like count (starting at 0) that goes up by one per click.
- Both pages have a navigation bar with links to both pages.
- Clicking those links must switch pages without a full page reload (we will put an audio player in the layout later, and it must keep playing). The URL in the address bar changes, and the browser's back and forward buttons work.
- Loading `/about` directly works too, and its first HTML already shows the About page.

Our QA tests find elements by `data-testid`:

| data-testid | element |
|---|---|
| `nav-home` | the link to `/` |
| `nav-about` | the link to `/about` |
| `page-title` | the page heading (`Home` or `About`) |
| `like` | the "Like" button on `/about` |
| `likes` | element whose text is just the like count |
