# Contributing to LiveTS

Thanks for helping. Build and test from the repo root:

```bash
npm install
npm run build        # rust-core, core, client, create-livets
npm run lint
npm run format:check
npm test             # Rust tests + TypeScript unit tests
npm run test:e2e     # Playwright against examples/counter
npm run test:create  # npm create livets end to end (after npm run build)
```

## Keep the agent docs in step with the code

LiveTS is mostly written with AI coding agents, which have never seen it in
training. They rely on the docs that ship in `@magnusbag/livets-core`:

- `packages/core/docs/*.md`: one file per topic, for the version they ship with.
- `packages/core/docs/agents-block.md`: the compact index that
  `npx livets agents-md` and `npm create livets` write into a project's
  AGENTS.md. It must stay under 8 KB (a test enforces it) and may only link
  docs that exist (also tested). `{{version}}` is replaced with the package
  version.
- `llms.txt` at the repo root links the same files.

A pull request that adds, removes or changes user-facing API (an attribute,
modifier, event, `LiveView` method, server option or error message) updates
the matching doc file, and the index if a rule or wrong-guess entry changes.
Document only what is merged: the docs describe the version they ship with.
For example, keyboard/focus events (#7), key filters and `.capture` (#10), a
testing package (#11) and browser error overlays (#12) are not merged at the
time of writing, so the docs say they are unavailable; whoever merges one of
them updates `events.md`, `testing.md`, `errors.md` and the index.
