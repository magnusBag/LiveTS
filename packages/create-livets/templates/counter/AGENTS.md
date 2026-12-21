{{agentsBlock}}

<!-- Project notes go below. `npx livets agents-md` only rewrites the block above. -->

## This project

- `src/counter.ts`: the live component. `src/server.ts`: the Hono app and its
  routes (`server.registerComponent`). `public/styles.css`: plain CSS.
- Check your work with `npm run typecheck`, then `npm run dev` and open
  http://localhost:3000 (the WebSocket broker uses `PORT + 1`).
