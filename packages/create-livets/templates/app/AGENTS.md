{{agentsBlock}}

<!-- Project notes go below. `npx livets agents-md` only rewrites the block above. -->

## This project

- `src/server.ts`: the Hono app and one `server.registerComponent` per page.
- `src/pages/*.ts`: one live component per page. `src/layout.ts`: the shared
  `ts-nav` navigation, called inside each page's `render()`.
- `public/styles.css`: plain CSS.
- Check your work with `npm run typecheck`, then `npm run dev` and open
  http://localhost:3000 (the WebSocket broker uses `PORT + 1`).
