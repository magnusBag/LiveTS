# {{name}}

A [LiveTS](https://github.com/magnusbag/livets) app with a few pages: each page
is a component rendered on the server and kept up to date over a WebSocket.

```bash
npm install
npm run dev     # http://localhost:3000, restarts on change
```

| Script              | What it does                                  |
| ------------------- | --------------------------------------------- |
| `npm run dev`       | runs `src/server.ts` with tsx, watching files |
| `npm run build`     | compiles to `dist/`                           |
| `npm start`         | runs the compiled server                      |
| `npm run typecheck` | type-checks without emitting                  |
| `npm run check`     | typecheck, tests and LiveTS checks, pass/fail |

What is where:

- `src/server.ts`: the Hono app and the route of each page.
- `src/layout.ts`: the navigation. Its links have `ts-nav`, so switching pages
  swaps the content over the open WebSocket instead of reloading.
- `src/pages/home.ts`: a server timer pushes the time every second.
- `src/pages/shared-counter.ts`: one counter for every visitor. A click
  broadcasts the new value with `this.broadcast()`; every open page has
  `this.subscribe()`d to it and re-renders.
- `src/pages/chat.ts`: a chat room over the same pub/sub.
- `public/styles.css`: plain CSS, served at `/styles.css`.
- `AGENTS.md` (and `CLAUDE.md`, which imports it): LiveTS rules for coding
  agents. After upgrading LiveTS, run `npx livets agents-md` to refresh them.

Open the shared counter or the chat in two windows to see pub/sub at work.

The shared state lives in process memory, and the default pub/sub only reaches
pages on the same process. To run several nodes, keep state in a database and
pass a Redis- or NATS-backed `pubsub` adapter to `LiveTSServer`.

`npm run check` runs `livets check`: the typecheck, the `test` script if you
add one, and LiveTS checks such as `ts-on:click="name"` naming an `@Event()`
method. It exits 0 or 1; `npx livets check --json` gives the errors with file,
line and a suggested fix, for scripts and coding agents.

While `npm run dev` runs, `.livets/dev.json` holds its pid, port and URL. A
second `npm run dev` in this folder prints where the first one runs instead of
starting another server.

The app listens on `PORT` (default 3000) and the WebSocket broker on `PORT + 1`.
In production, set `LIVETS_SECRET` to a long random value, the same on every
node and across restarts, so open pages reconnect after a deploy instead of
reloading.
