# {{name}}

A [LiveTS](https://github.com/magnusbag/livets) app: one live component,
rendered on the server and updated over a WebSocket.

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

- `src/counter.ts`: the component. `render()` returns HTML; methods marked
  `@Event()` run when the browser sends that event (`ts-on:click="increment"`).
- `src/server.ts`: a Hono app with the component mounted at `/`.
- `public/styles.css`: plain CSS, served at `/styles.css`.
- `AGENTS.md` (and `CLAUDE.md`, which imports it): LiveTS rules for coding
  agents. After upgrading LiveTS, run `npx livets agents-md` to refresh them.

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

See the [LiveTS README](https://github.com/magnusbag/livets#readme) for
pub/sub, live navigation, hooks, uploads and deployment.
