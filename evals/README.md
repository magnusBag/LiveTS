# LiveTS agent evals

A small benchmark of how well AI coding agents build apps with LiveTS, modelled
on Vercel's [next-evals](https://nextjs.org/evals). Each task is something a
user might ask for ("a todo list", "a chat room"). An agent gets the prompt and
a minimal LiveTS project, works non-interactively, and a grader then checks the
running app's **behaviour** in a real browser.

The point is to measure whether changes to LiveTS help agents: a bundled
`AGENTS.md`, coded errors, typed components, and so on. Run the suite before and
after a change, with the same agent and model, and compare.

## Tasks

| Task                    | What the agent builds                                   | Main LiveTS features                   |
| ----------------------- | ------------------------------------------------------- | -------------------------------------- |
| `01-counter-step`       | Counter with a step input                               | events, state, inputs                  |
| `02-todo-keyed`         | Todo list whose rows survive inserts and deletes        | forms, lists, `ts-key`                 |
| `03-clock-push`         | Clock that ticks without interaction                    | `setInterval`, server push             |
| `04-two-page-nav`       | Two pages switched without a reload, back/forward       | routes, `ts-nav`                       |
| `05-form-validation`    | Sign-up form, server validation, no double submit       | forms, `ts-disable-with`               |
| `06-live-search`        | Search as you type, debounced                           | `ts-debounce`                          |
| `07-countdown`          | Countdown with start, cancel, done                      | timers, `clearTimer`                   |
| `08-chat-pubsub`        | Shared chat room with history, plain-text messages      | pub/sub, escaping                      |
| `09-shared-poll`        | Live poll, totals shared by all visitors                | pub/sub, shared vs per-visitor state   |
| `10-file-upload`        | Text file upload with progress, size and type limits    | `ts-upload`, client-side progress      |
| `11-chart-hook`         | Bar chart drawn by a vendored browser widget            | client hooks, `ts-update="ignore"`     |
| `12-keyboard-shortcuts` | Inbox driven by `j`/`k`/`x`/Enter/Escape                | client hooks, `pushEvent`              |

Prompts describe what the user wants, never how to do it in LiveTS. They do
fix a test contract (`data-testid` names, and what an element's text must be),
as a real team's QA would.

## Running

Build the repo first (`npm install && npm run build`) and install Chromium
(`npx playwright install chromium`).

### Self-test (free, runs in CI)

```bash
npm run eval:reference     # = node evals/run.mjs --reference
```

For every task this grades two apps:

- the **reference** solution, which must pass every check;
- the unsolved **starting project**, which must fail, so a grader that checks
  nothing is caught.

No agent and no LLM are involved. It takes about two minutes. CI runs it in the
E2E job.

### Agent runs (manual, costs money)

```bash
node evals/run.mjs --agent claude --tasks 01                 # one task
node evals/run.mjs --agent claude --model claude-sonnet-5-5  # all tasks
node evals/run.mjs --agent codex --runs 3 --condition baseline
node evals/run.mjs --agent claude --agents-md ./drafts/AGENTS.md
```

| Option                | Meaning                                                                                                                 |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `--agent <name\|cmd>` | `claude`, `codex`, or a shell command template (below)                                                                  |
| `--model <id>`        | passed as `--model` (claude), `-m` (codex) or `{model}`                                                                 |
| `--tasks a,b`         | task ids or prefixes (`01,03-clock`); default all                                                                       |
| `--condition c`       | `baseline`, `with-agents-md` or `both`. Default: both if an AGENTS.md is found, else baseline                           |
| `--agents-md <path>`  | the AGENTS.md for `with-agents-md`. Default: `AGENTS.md`, then `packages/core/AGENTS.md`, in the repo                   |
| `--runs <n>`          | runs per task and condition, for pass@k. Default 1                                                                      |
| `--timeout <min>`     | agent time limit per run. Default 20. The agent's whole process group is killed at the limit, then the app is graded anyway |
| `--out <dir>`         | results directory. Default `evals/results/<timestamp>/` (git-ignored)                                                   |

Presets:

- `claude`: `claude -p --dangerously-skip-permissions --output-format stream-json --verbose [--model M]`, prompt on stdin.
- `codex`: `codex exec --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check --json [-m M] -`, prompt on stdin.

Any other value is a shell command run in the app directory. The prompt is on
stdin, and `{prompt_file}`, `{dir}` and `{model}` are replaced (shell-quoted):

```bash
node evals/run.mjs --agent 'my-agent --prompt-file {prompt_file} --model {model}' --model foo
```

**Both presets turn off the agent's permission prompts and sandbox.** The agent
can run any command as your user. It is told to work in its temp directory,
but nothing enforces that. Run agent evals in a container or VM you don't mind
losing.

### Cost

Every task × condition × run is a full agent session. One smoke run of
`01-counter-step` with Claude Code's default model (Opus 5.5) took 1.3 minutes
and reported **$0.68**. Harder tasks take longer. A full run of 12 tasks × 2
conditions × 3 runs is 72 sessions, so expect tens of dollars or a large share
of a subscription's usage. Start with `--tasks` and `--runs 1`.

## What a run does

For each task, condition and run:

1. Builds the app in a fresh temp directory: `skeleton/`, then the task's
   `start/` overlay. Dependencies are installed without npm: third-party
   packages are symlinked from the repo's `node_modules`, and the LiveTS
   packages are copied from this checkout with only the files npm publishes
   (`dist`, types, the native binary), so the agent sees what a user would
   get from npm, built from your working tree.
2. `with-agents-md` also copies the AGENTS.md into the app and adds a
   `CLAUDE.md` containing `@AGENTS.md` (Claude Code reads `CLAUDE.md`).
3. Commits the starting state to a throwaway git repo, so the diff can be saved.
4. Runs the agent with `PREAMBLE.md` + the task's `prompt.md` on stdin, with
   the time limit.
5. Grades: `tsc --noEmit`, then `npm start` on a free port, then the task's
   `grader.mjs` in headless Chromium. The run passes if every check passes.

## Results

Each agent run writes to `evals/results/<timestamp>/`:

- `summary.md`: one row per task. **pass@1** is passes / runs. **pass@k** is
  whether any of the k runs passed (the unbiased estimator, with k = `--runs`).
  Also the mean agent time, the total cost the agent reported, and the first
  failing check of every failed run.
- `results.json`: everything, per run: every check with its error, agent time,
  exit code, timeout, cost and tokens if the agent reported them, and paths.
- `transcripts/`: the agent's full output (Claude's stream-json, Codex's JSONL).
- `diffs/`: what the agent changed.
- `prompts/`: the exact prompt sent.

The work directories stay in `$TMPDIR/livets-evals-*` for inspection.

When comparing conditions, compare **pass@1 across several runs**. Agents are
noisy: a single run per task can swing by a few tasks between identical runs.
Use `--runs 3` or more before drawing conclusions, and keep the agent, model
and LiveTS build fixed. A failed check tells you where the agent went wrong;
the transcript tells you why. Read transcripts before trusting a number.

Known biases:

- `package.json` names the LiveTS packages as `file:` paths into this
  checkout, and third-party packages are symlinks into it. An agent that
  follows them can read the repo's sources and README, which a real user
  wouldn't have next to their project.
- The agent's global configuration still applies (for Claude Code, e.g.
  `~/.claude/CLAUDE.md` and installed MCP servers). Use a clean user or
  container for numbers you publish.

## Adding a task

Create `tasks/NN-name/` with:

- `task.json`: `{ "title", "difficulty": 1-5, "features": [...] }`.
- `prompt.md`: what the user asks, in plain product language. No LiveTS API
  hints. End with the `data-testid` table the grader relies on, and say what an
  element's text must be ("just the number").
- `start/` (optional): files laid over `skeleton/` before the agent starts,
  e.g. a data file or a vendored script. Tell the agent in the prompt if it
  must not change them.
- `reference/`: files laid over skeleton + start that solve the task, written
  the way the LiveTS docs recommend.
- `grader.mjs`: `export default async function grade(t)`, calling
  `await t.check(name, async () => { ... })` for each behaviour. The first
  failing check stops the grader.

The grader context `t` has:

| Member                             | Purpose                                                                                       |
| ---------------------------------- | --------------------------------------------------------------------------------------------- |
| `t.open(path)`                     | new browser context (a separate visitor) and page, loaded and given time to connect           |
| `t.html(path)`                     | `{ status, text }` of a plain GET: what the server rendered, without JavaScript               |
| `t.markWindow(page)`, `t.windowKept(page)` | detect full page reloads                                                             |
| `page.netSent()`                   | WebSocket frames plus HTTP requests the page has sent (for debounce-style checks)             |
| `t.expect`                         | Playwright's `expect`, including `expect.poll`                                                |
| `t.url(path)`, `t.baseUrl`         | the app's address                                                                             |

Rules for graders:

- Check **behaviour only**: what a user or a QA script can observe in the
  browser, over HTTP or on the network. Never read the agent's source.
  `tsc` is the only check on the code itself.
- Don't depend on LiveTS internals (wire frames, `data-livets-*`). A correct
  app built another way should pass.
- Prefer `expect(...).toHaveText(...)` and `expect.poll` over fixed sleeps,
  and leave generous timeouts: CI machines are slow.
- Make sure the check fails without the feature: temporarily remove it from the
  reference (say, `ts-key` or `ts-debounce`) and see the check go red.

Then run `node evals/run.mjs --reference --tasks NN` until the reference passes
and the starting project fails.
