# LiveTS benchmark suite

Reproducible benchmarks for the LiveTS server: diffing, WebSocket event
round trips, throughput under concurrency, bytes on the wire, initial render
and memory use of components that never join. Plain Node `.mjs` scripts. They
use nothing beyond what the workspace already installs (`ws`, `hono`,
`@hono/node-server`).

Measured numbers and analysis: [RESULTS.md](RESULTS.md). Raw JSON: `results/`.

## Quick start

```bash
export PATH=$HOME/.cargo/bin:$PATH   # cargo is needed for the native module
npm ci && npm run build              # release build of packages/rust-core
npm run bench                        # full suite, current checkout (~1.5 min)
npm run bench:quick                  # shorter runs, for smoke-testing the scripts
node bench/report.mjs bench/results/v2-<rev>            # markdown tables
```

`npm run bench` writes `bench/results/<version>-<git rev>/{machine,differ,roundtrip,throughput,render}.json`.

## Comparing against another checkout (e.g. the pre-rewrite code)

Every script takes `--root <path>` (or `LIVETS_ROOT=<path>`) to point at any
LiveTS checkout that has been built. The scripts themselves stay in this
directory. The checkout's wire protocol is detected at runtime: an engine with
`parseClientFrame` is treated as protocol v2, anything else as the original
pipe-delimited protocol.

```bash
git worktree add ../livets-old ba12999
(cd ../livets-old && npm ci && npm run build)
node bench/run-all.mjs --root ../livets-old              # → bench/results/original-ba12999/
node bench/report.mjs bench/results/v2-<rev> bench/results/original-ba12999
git worktree remove ../livets-old
```

## What each script measures

Each benchmark runs in its own Node process (`run-all.mjs` spawns them one
after another). For the network benchmarks the LiveTS server runs in a second,
forked process (`lib/server-proc.mjs`) and the script itself is the load
generator, so client and server do not share an event loop.

| Script           | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Main knobs                                                                                      |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| `differ.mjs`     | Calls `engine.renderComponentMessage(id, oldHtml, newHtml)` directly. Cases: counter (one number changes), `<li>` lists of 10/100/1000 rows (change one row's text, append a row, remove the first row), and a ~50 KB page with one changed cell. The inputs come from each version's own `LiveView._render()`, so the original version gets its injected `data-ts-sel` attributes as it would in production. Reports mean/p50/p99 µs, frame size, the patch op codes, whether the frame is valid JSON, and whether the changed text appears in the frame.                                                                                                               | `--budget-ms` (timing window per case)                                                          |
| `roundtrip.mjs`  | A single client: GET `/`, read the component id (and the join token on v2) from the HTML, open the WebSocket, join (v2), warm up, then send N sequential `increment` events. Each event is timed from `ws.send` until its patch frame arrives. Also records the bytes of every client and server frame.                                                                                                                                                                                                                                                                                                                                                                  | `--n` (5000), `--warmup`                                                                        |
| `throughput.mjs` | C = 1, 10, 100 clients, each with its own component and socket, in a closed loop (each client sends its next event as soon as the previous patch arrives). Reports aggregate events/s, p50/p99 latency, server and load-generator CPU, and server RSS. Starts a fresh server for each level.                                                                                                                                                                                                                                                                                                                                                                             | `--clients 1,10,100`, `--duration` (10 s), `--warmup`                                           |
| `render.mjs`     | (a) p50/p99 time of GET `/` (full server-side render) over 1000 sequential keep-alive requests. (b) 10,000 GETs that never open a socket, then `activeComponents`, RSS and heapUsed (after a forced GC) right away and again after the join timeout. The server runs with `joinTimeoutMs = 2000` (v2). The original version has no reaper.                                                                                                                                                                                                                                                                                                                               | `--requests`, `--gets`, `--join-timeout-ms`                                                     |
| `async-diff.mjs` | Sync vs async (worker-thread) diffs. **cost** (in-process): render time, sync diff time, JS-thread time and latency of `renderComponentMessageAsync` for components from 400 B to 290 KB. **crossover**: C clients on one component size, every diff sync (threshold ∞) vs every diff async (threshold 0). **load**: H clients updating large components (1000/5000-row list, 50 KB page) plus a counter probe client and an HTTP `GET /` probe, sync vs all-async vs the default threshold. Reports updates/s, probe latency, and the server's event-loop delay (`monitorEventLoopDelay`) and utilization. Opt-in: `node bench/run-all.mjs --only async-diff` (~8 min). | `--part`, `--sizes`, `--crossover-clients`, `--heavy`, `--clients`, `--duration`, `--threshold` |
| `run-all.mjs`    | Runs all of the above for one checkout and records machine info.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `--root`, `--out-dir`, `--quick`, `--only differ,render`                                        |
| `report.mjs`     | Builds markdown tables from one or two result directories.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `report.mjs <dir> [<baseline dir>]`                                                             |

Ports: the scripts pick the first free pair P/P+1 (HTTP + broker) starting at
`BENCH_PORT` (default 3500). They never touch 3000/3001.

Profiling: set `BENCH_SERVER_NODE_ARGS="--cpu-prof --cpu-prof-dir=/tmp/prof"`
to pass extra Node flags to the server process, e.g.
`BENCH_SERVER_NODE_ARGS="--cpu-prof --cpu-prof-dir=/tmp/prof" node bench/throughput.mjs --clients 10 --duration 5`.

## Components used

`lib/components.mjs` defines them in plain JS, so they run on both the current
core (static `events` allow-list) and the original core (any method can be
called by name):

- `BenchCounter`: the same markup as `examples/counter`'s `CounterComponent`,
  without its `console.log` calls and pub/sub subscription. The scripts measure
  the framework, not the example's debug output. Framework-internal logging
  still happens; the server's stdout goes to `/dev/null`.
- `BenchList`: `<ul>` with N `<li class="row">` rows.
- `BenchPage`: about 50 KB of sections, headings, paragraphs and tables.

## Reproducibility notes

- Use release builds only (`npm run build` → `napi build --release`).
- Set the CPU governor to `performance` and close other workloads if you can.
  `machine.json` records the governor in use.
- Expect run-to-run variation of roughly ±10–20% on the latency and
  throughput numbers on a laptop. The large differences in RESULTS.md are far
  outside that range.
