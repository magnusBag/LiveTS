# LiveTS benchmark results

The **current** branch (`refactor/livets-improvements` @ `79a7e6e`, wire
protocol v2) compared with the **original** code at `ba12999`, before the
rewrite. Both use release builds of the native module, on the same machine, on
2026-12-21, with `npm run bench` / `node bench/run-all.mjs --root <old checkout>`.
Raw JSON is in [`results/`](results/). For how to re-run, see [README.md](README.md).

> **Async diffs.** [Section 6](#6-sync-vs-async-diffs-benchasync-diffmjs-v2--8403f9b)
> and findings 12–15 measure sync against worker-thread diffs and event-loop
> lag under load. They explain the default `asyncDiffThreshold` of 4096
> characters.

> **Re-run on the PR head (`e24e9aa`, after the dead-code pass).** The dead-code
> pass removed the `console.log` in `scheduleRerender` (finding 7), which gave
> about 7% more throughput. Numbers from that run (raw JSON in
> `results/v2-e24e9aa/`):
>
> | Metric                           | v2 @ 79a7e6e                 | v2 @ e24e9aa                 |
> | -------------------------------- | ---------------------------- | ---------------------------- |
> | Round trip p50 / p99 (1 client)  | 0.165 / 0.24 ms              | 0.147 / 0.238 ms             |
> | Round-trip events/s (sequential) | 5,810                        | 6,269                        |
> | Throughput, C = 1 / 10 / 100     | 6,435 / 12,807 / 12,932 ev/s | 6,863 / 13,789 / 13,686 ev/s |
> | p99 latency at C = 100           | 9.3 ms                       | 8.7 ms                       |
> | Diff, ~50 KB page, one cell      | 3.45 ms                      | 2.99 ms                      |
>
> The tables below are from the `79a7e6e` run.

## Render skipping and push coalescing (2026-12-21)

Before: `main` @ `7f89730`. After: this branch (render skipping, coalescing of
server-initiated renders per event-loop turn or `renderBatchMs` window). Same
machine as below, `performance` governor, but the machine was shared with
other heavy jobs (load average 10–18 on 16 threads) during the runs, so
absolute numbers are noisier and slower than in the tables further down. To
make the comparison fair, before / after / variant runs were interleaved,
three rounds each; the numbers are medians of the three. Raw JSON:
[`results/render-skip/`](results/render-skip/) (`before-N`, `after-N`,
`with-write-batching-N`).

**Client events** (`roundtrip.mjs`, `throughput.mjs`):

| Metric                                           | before                    | after                     |
| ------------------------------------------------ | ------------------------- | ------------------------- |
| Increment round trip p50 / p99                   | 0.184 / 0.337 ms          | 0.178 / 0.277 ms          |
| No-op event round trip p50 / p99 (ack, no patch) | 0.093 / 0.167 ms          | 0.084 / 0.151 ms          |
| No-op events/s, sequential                       | 9,511                     | 10,487                    |
| Throughput C = 1 / 10 / 100                      | 5,506 / 10,904 / 11,835/s | 5,617 / 11,073 / 12,067/s |
| p99 latency at C = 100                           | 13.1 ms                   | 11.6 ms                   |

Increments change state on every event, so nothing is skipped there: the
increment rows are the same within run-to-run noise. A no-op event (handler
sets state to the value it already has) no longer calls `render()` or the
differ: about 10% lower latency and 10% more events/s for this small counter.
The saving grows with the component's render + diff cost (the differ table
below: ~2 ms for a 1000-row list).

**Server pushes** (`push.mjs`, new): 20 clients, one `BenchChat` component
each (a 50-message list with `ts-key` rows), 5 s. `steady`: 100 messages/s,
one per timer callback. `burst`: once a second, 100 messages, each delivered
from its own `setImmediate` callback (as a broker adapter delivers one
message per I/O callback). `multi`: 4 sockets × 5 components each, steady.

| Scenario                | Version                    | frames | frames per component per message | p50 / p99 latency | server CPU |
| ----------------------- | -------------------------- | ------ | -------------------------------- | ----------------- | ---------- |
| burst, 100 msgs at once | before                     | 10,000 | 1                                | 2.28 / 29.9 ms    | 43%        |
| burst, 100 msgs at once | after                      | 100    | 0.01                             | 3.02 / 5.4 ms     | 1%         |
| steady, 100 msg/s       | before                     | 10,020 | 1                                | 2.49 / 5.7 ms     | 50%        |
| steady, 100 msg/s       | after                      | 10,020 | 1                                | 2.82 / 7.2 ms     | 57%        |
| steady, 100 msg/s       | after, `renderBatchMs: 16` | 4,620  | 0.46                             | 15.0 / 22.8 ms    | 27%        |
| multi, 100 msg/s        | before                     | 10,020 | 1                                | 2.93 / 20.5 ms    | 57%        |
| multi, 100 msg/s        | after                      | 10,020 | 1                                | 2.56 / 21.7 ms    | 51%        |
| multi, 100 msg/s        | after, `renderBatchMs: 16` | 4,489  | 0.45                             | 15.7 / 23.9 ms    | 29%        |

Every component received the last message in every run. A burst now costs
one render and one patch per component instead of one per message: 100× fewer
frames and the server goes from 43% to 1% CPU, and p99 latency drops from
30 ms to 5 ms because the server no longer works through a backlog of
renders. Messages that arrive one per timer tick (`steady`) cannot be
coalesced within a turn; there `renderBatchMs` trades latency for work:
16 ms halves frames and server CPU and adds about 12 ms at p50. The steady
before/after differences (±7 points of CPU) are within the noise of this
shared machine.

**Write batching in the Rust broker: not shipped.** A variant that wrote all
frames queued for a connection with `feed()` and one `flush()` (up to 64 per
socket write, wire format unchanged) was measured in the same rounds
(`with-write-batching-N`): `multi` 52% CPU, p50 2.61 / p99 21.2 ms, versus 51%,
2.56 / 21.7 ms without it; round trip and throughput were also the same. The
broker's writer task usually wakes and sends the first frame before the next
`sendToConnection` call arrives, and loopback writes are cheap, so there was
nothing to gain. It was left out.

## Summary

| Metric                                  | original @ ba12999        | v2 @ 79a7e6e                 | Change                       |
| --------------------------------------- | ------------------------- | ---------------------------- | ---------------------------- |
| Diff, counter (one number changes)      | 3,077 µs                  | 54 µs                        | **~57× faster**              |
| Diff, 1000-row list, one row changes    | 193.8 ms                  | 1.60 ms                      | **~120× faster**             |
| Diff, ~50 KB page, one cell changes     | 307 ms, **wrong output**  | 3.45 ms, correct             | correct now, ~89× faster     |
| Diff, insert/remove a row               | invalid JSON / no removal | correct `i`/`x` ops          | correct now                  |
| Event round trip p50 / p99 (1 client)   | 3.30 / 4.04 ms            | 0.165 / 0.24 ms              | **~20× lower**               |
| Max throughput (C = 10–100)             | ~310 events/s             | ~12,900 events/s             | **~41×**                     |
| p99 latency at C = 100                  | 328 ms                    | 9.3 ms                       | ~35× lower                   |
| Bytes per increment (client + server)   | 82 B                      | 139 B                        | +57 B (full UUIDs in frames) |
| GET `/` p50 / p99                       | 0.149 / 0.42 ms           | 0.135 / 0.39 ms              | about the same               |
| Components left after 10k unjoined GETs | 11,200, never freed       | 0 after the 2 s join timeout | leak fixed                   |

Repeat runs of the round-trip benchmark gave p50 0.165–0.196 ms and 4.7k–5.8k
events/s for v2 (3 runs), and p50 3.27–3.39 ms and 286–299 events/s for the
original (3 runs).

### Machine

| CPU                                    | Logical cores | RAM     | OS                        | Node     | rustc                                | Governor  |
| -------------------------------------- | ------------- | ------- | ------------------------- | -------- | ------------------------------------ | --------- |
| AMD Ryzen 7 5800H with Radeon Graphics | 16            | 62.6 GB | Linux 7.3.8-1-cachyos x64 | v26.14.0 | rustc 1.100.1 (20ddd0171 2026-11-25) | powersave |

### 1. Differ / message generation (`engine.renderComponentMessage`, µs per call)

| Case                         | v2 @ 79a7e6e mean | p50      | p99      | frame B | ops       | original @ ba12999 mean | p50        | p99        | frame B | ops                      |
| ---------------------------- | ----------------- | -------- | -------- | ------- | --------- | ----------------------- | ---------- | ---------- | ------- | ------------------------ |
| counter: count 0→1           | 53.67             | 52.59    | 72.08    | 161     | a×1 t×2   | 3,077.26                | 3,062.98   | 3,539.51   | 126     | a×1 t×2                  |
| list 10: change 1 row text   | 25.1              | 24.72    | 35.55    | 72      | t×1       | 3,248.98                | 3,235.63   | 3,662.08   | 57      | t×1                      |
| list 10: append 1 row        | 26.25             | 25.77    | 37.16    | 97      | i×1       | 3,334.82                | 3,323.21   | 3,689.67   | 829     | h×1 **invalid JSON**     |
| list 10: remove first row    | 26.35             | 25.84    | 36.6     | 238     | x×1 t×9   | 3,158.98                | 3,134.64   | 3,612.22   | 240     | t×10                     |
| list 100: change 1 row text  | 170.9             | 169.79   | 218.19   | 73      | t×1       | 20,376.71               | 20,189.16  | 22,810.11  | 58      | t×1                      |
| list 100: append 1 row       | 175.4             | 173.42   | 228.1    | 98      | i×1       | 20,364.67               | 20,274.64  | 21,847.9   | 5,577   | h×1 **invalid JSON**     |
| list 100: remove first row   | 203.7             | 201.28   | 280.76   | 2,218   | x×1 t×99  | 20,470.88               | 20,255.23  | 25,091.77  | 2,288   | t×100                    |
| list 1000: change 1 row text | 1,597.08          | 1,592.6  | 1,988.05 | 74      | t×1       | 193,804.35              | 192,821.14 | 203,185.38 | 58      | t×1                      |
| list 1000: append 1 row      | 1,609.9           | 1,606.85 | 1,941.11 | 99      | i×1       | 194,238.71              | 193,121.39 | 205,171.82 | 54,177  | h×1 **invalid JSON**     |
| list 1000: remove first row  | 1,852.95          | 1,842.5  | 2,158.67 | 23,818  | x×1 t×999 | 194,141.9               | 193,282.23 | 206,024.37 | 23,889  | t×1000                   |
| page ~50KB: change 1 cell    | 3,453.88          | 3,441.45 | 3,858.62 | 80      | t×1       | 307,470.69              | 306,876.07 | 318,480.06 | 26,687  | t×863 **change missing** |

### 2. Event round-trip over WebSocket (N=5000 sequential increments, ms)

| Version            | mean  | p50   | p95   | p99   | max   | events/s |
| ------------------ | ----- | ----- | ----- | ----- | ----- | -------- |
| v2 @ 79a7e6e       | 0.163 | 0.165 | 0.199 | 0.24  | 0.497 | 5,810    |
| original @ ba12999 | 3.375 | 3.304 | 3.767 | 4.036 | 6.178 | 295      |

### 4. Bytes on the wire per counter increment (WS payload, excluding WS framing)

| Version            | client→server B | server→client B (avg) | total B | example server frame                                                |
| ------------------ | --------------- | --------------------- | ------- | ------------------------------------------------------------------- |
| v2 @ 79a7e6e       | 74              | 65                    | 139     | `["p","d62ae77a-279b-4c6b-92fd-d0120dfbb4fe",[["t","1.0","1001"]]]` |
| original @ ba12999 | 32              | 50                    | 82      | `{"t":"p","c":"9221cf9b","d":["t\|001d8xwy.3\|1001"]}`              |

### 3. Throughput, closed loop (10s per level)

| Version            | C   | events/s | p50 ms  | p99 ms | errors | server CPU | loadgen CPU | server RSS MB (idle → load → after+GC) |
| ------------------ | --- | -------- | ------- | ------ | ------ | ---------- | ----------- | -------------------------------------- |
| v2 @ 79a7e6e       | 1   | 6,435    | 0.146   | 0.244  | 0      | 97%        | 22%         | 72.6 → 100 → 100                       |
| v2 @ 79a7e6e       | 10  | 12,807   | 0.763   | 0.995  | 0      | 167%       | 39%         | 72.6 → 112.3 → 112.3                   |
| v2 @ 79a7e6e       | 100 | 12,932   | 7.634   | 9.309  | 0      | 168%       | 40%         | 73 → 106.2 → 106.2                     |
| original @ ba12999 | 1   | 297      | 3.285   | 3.938  | 0      | 97%        | 2%          | 72.3 → 83.2 → 83.2                     |
| original @ ba12999 | 10  | 311      | 31.94   | 36.181 | 0      | 131%       | 3%          | 73.1 → 86.7 → 86.7                     |
| original @ ba12999 | 100 | 313      | 319.271 | 327.6  | 0      | 131%       | 3%          | 72.9 → 96.3 → 96.6                     |

### 5a. Initial page render (GET /, 1000 sequential keep-alive requests, ms)

| Version            | page B | mean  | p50   | p95   | p99  | req/s (sequential) |
| ------------------ | ------ | ----- | ----- | ----- | ---- | ------------------ |
| v2 @ 79a7e6e       | 2189   | 0.165 | 0.135 | 0.262 | 0.39 | 6,049              |
| original @ ba12999 | 2417   | 0.169 | 0.149 | 0.259 | 0.42 | 5,916              |

### 5b. Unjoined components: 10,000 GETs without a WebSocket (server after forced GC)

| Version            | Point                                            | activeComponents | RSS MB | heapUsed MB |
| ------------------ | ------------------------------------------------ | ---------------- | ------ | ----------- |
| v2 @ 79a7e6e       | baseline (after render phase + one join timeout) | 0                | 97     | 9.5         |
| v2 @ 79a7e6e       | after 10000 GETs (no join)                       | 10,000           | 128.2  | 21.3        |
| v2 @ 79a7e6e       | +3500 ms (past join timeout)                     | 0                | 127.5  | 9.6         |
| v2 @ 79a7e6e       | +8500 ms                                         | 0                | 116.6  | 9.6         |
| original @ ba12999 | baseline (after render phase + one join timeout) | 1,200            | 103.5  | 13          |
| original @ ba12999 | after 10000 GETs (no join)                       | 11,200           | 171.8  | 41.1        |
| original @ ba12999 | +3500 ms (past join timeout)                     | 11,200           | 171.8  | 41.1        |
| original @ ba12999 | +8500 ms                                         | 11,200           | 122.4  | 41          |

### 6. Declared effects: scope cost per event

`node bench/effects.mjs` (in-process, no network; see the script header).
One iteration is LiveView's own per-event work: `handleEvent()` then
`_render()` of a one-number counter. Measured on `feat/declared-effects`, same
machine, Node v26.14.0, while other jobs were running (load average 7–19 on 16
cores), so the table uses the fastest of 30 interleaved 50 ms rounds; median
rounds were about 2× slower across the board. Raw JSON:
`results/effects/effects.json`.

| Case                                                     | ns per event | Over its baseline |
| -------------------------------------------------------- | ------------ | ----------------- |
| unchecked (no declarations, no scope)                    | 1,042        | baseline          |
| checked (handler scope + render purity check)            | 1,650        | **+608**          |
| unchecked, handler makes one `this.fx` resource call     | 1,442        | baseline          |
| checked, same `this.fx` call (checked against the scope) | 2,330        | +887              |
| unchecked, async handler (one `await`)                   | 1,324        | baseline          |
| checked, async handler                                   | 2,025        | +701              |
| checked class, `effects: { mode: 'off' }`                | 1,012        | ±0 (noise)        |
| checked + ambient interception, one `process.env` read   | 2,726        | +1,076 vs checked |

What it means:

- The scope costs about **0.6–0.7 µs per event** of a checked component: one
  `AsyncLocalStorage.run` for the handler (`render()` uses a plain variable,
  since it is synchronous) and a cached, immutable scope object. Against the
  measured event round trip of ~150 µs p50 (section 2) that is about 0.4%.
  Unchecked components and `mode: 'off'` pay nothing measurable.
- A checked `this.fx` call adds about 0.3 µs on top (the check, plus a
  trusted `AsyncLocalStorage.run` around the adapter call).
- An ambient `process.env` read inside a scope costs about 1 µs (Proxy,
  scope lookup and check). Read configuration at start-up, not per event.
- An earlier version that built the declared set and two ALS scopes per
  event cost ~1.1 µs; caching scopes per instance and dropping the render ALS
  scope halved it.

Notes on the tables:

- **ops**: patch op codes in the frame, with counts. v2: `t` text, `a` attribute,
  `i` insert, `x` remove, `e` replace element. Original: `t` text, `a`
  attribute, `h` replace innerHTML.
- **invalid JSON**: the frame does not parse with `JSON.parse`. The original
  engine pastes HTML into JSON strings without escaping `"`, and its own
  client `JSON.parse`s every frame, so the browser drops these patches.
- **change missing**: the changed text does not appear anywhere in the frame.
- In 5b, "baseline" for the original is 1,200 rather than 0. It already holds
  the 200 warmup and 1,000 timed GETs from 5a, because nothing is ever reaped.

## 6. Sync vs async diffs (`bench/async-diff.mjs`, v2 @ 8403f9b)

Run on 2026-12-21 with `node bench/run-all.mjs --only async-diff` (raw JSON:
[`results/v2-8403f9b/`](results/v2-8403f9b/)). Same laptop as above, Node
v26.14.0, governor `performance`, default libuv pool (4 threads). Other
workloads were running on the machine (load average 4–8), so treat these
numbers as noisier than the tables above.

- **6a** is in-process. _JS-thread time_ for the async call is event-loop active
  time over batches of 64 concurrent calls, divided by the number of calls.
  It is mostly copying the two strings into Rust. _Latency_ is one call at a
  time, call to resolved Promise.
- **6b** and **6c** use the network setup of section 3 (server in its own
  process). In 6c, H clients each send `touch` events to their own large
  component in a closed loop. Alongside them, one client sends counter
  `increment`s and one HTTP client GETs `/` (a full server render), each one
  request at a time. _Mode_ `threshold` is the new default (4096 chars): the
  large components diff async and the counter stays sync. _Loop delay_ comes
  from `perf_hooks.monitorEventLoopDelay` (1 ms resolution) in the server.
  _ELU_ is the server's event-loop utilization.

### 6a. Diff cost on the JS thread, sync vs async (µs per diff)

| Case       | HTML chars | render | sync diff | async: JS-thread time | async: latency | async latency p99 |
| ---------- | ---------- | ------ | --------- | --------------------- | -------------- | ----------------- |
| counter    | 1,666      | 3.6    | 59.9      | 3.7                   | 81.6           | 139.3             |
| list 10    | 398        | 3.1    | 27.5      | 3.4                   | 47.1           | 84.4              |
| list 30    | 937        | 4.7    | 64.5      | 3.7                   | 86.3           | 138.9             |
| list 100   | 2,827      | 10.3   | 193.4     | 4.7                   | 217.8          | 276.6             |
| list 300   | 8,426      | 24.8   | 544.3     | 6.2                   | 619.8          | 832.2             |
| list 1000  | 28,026     | 78     | 1,740.4   | 27.5                  | 1,908          | 2,386.4           |
| list 3000  | 86,025     | 229.8  | 5,182.6   | 65.6                  | 5,655          | 8,070             |
| list 10000 | 289,025    | 769.1  | 18,605.7  | 184.6                 | 18,647.7       | 19,645.2          |
| page ~50KB | 50,155     | 68.6   | 3,377.3   | 16.3                  | 3,623          | 4,541.2           |

### 6b. All sync (threshold ∞) vs all async (threshold 0), C clients on one component size

| Size     | C   | updates/s sync / async | p50 ms       | p99 ms        | event-loop delay p99 ms |
| -------- | --- | ---------------------- | ------------ | ------------- | ----------------------- |
| counter  | 1   | 5,897 / 5,249          | 0.16 / 0.18  | 0.24 / 0.27   | 1.16 / 1.1              |
| counter  | 4   | 12,715 / 19,419        | 0.3 / 0.19   | 0.48 / 0.34   | 82.51 / 1.13            |
| counter  | 16  | 12,981 / 43,915        | 1.21 / 0.35  | 1.46 / 0.69   | 79.17 / 1.32            |
| list30   | 1   | 6,012 / 4,828          | 0.16 / 0.19  | 0.25 / 0.29   | 1.15 / 1.11             |
| list30   | 4   | 11,975 / 18,357        | 0.32 / 0.21  | 0.49 / 0.37   | 86.64 / 1.13            |
| list30   | 16  | 11,753 / 36,117        | 1.33 / 0.43  | 1.85 / 0.77   | 92.41 / 1.34            |
| list100  | 1   | 3,141 / 2,894          | 0.3 / 0.33   | 0.42 / 0.5    | 1.29 / 1.2              |
| list100  | 4   | 4,479 / 10,111         | 0.87 / 0.38  | 1.12 / 0.58   | 234.09 / 1.15           |
| list100  | 16  | 4,450 / 15,356         | 3.51 / 1.03  | 4.62 / 1.43   | 242.75 / 1.24           |
| list300  | 1   | 1,314 / 1,211          | 0.71 / 0.78  | 1 / 1.27      | 1.77 / 1.69             |
| list300  | 4   | 1,640 / 4,760          | 2.39 / 0.8   | 3.22 / 1.26   | 664.27 / 1.32           |
| list300  | 16  | 1,633 / 5,998          | 9.67 / 2.63  | 11.16 / 3.44  | 623.38 / 1.27           |
| list1000 | 1   | 483 / 449              | 2.01 / 2.15  | 2.57 / 3.06   | 2.61 / 1.71             |
| list1000 | 4   | 519 / 1,785            | 7.63 / 2.15  | 8.65 / 3.28   | 1930.43 / 1.85          |
| list1000 | 16  | 519 / 1,810            | 30.54 / 8.85 | 33.54 / 10.78 | 1934.62 / 1.89          |

### 6c. Large components under load + small probes (threshold = 4,096 chars, 5 s)

| Heavy    | H   | Mode      | heavy upd/s | heavy p99 ms | counter probe p50 / p99 ms | GET / p50 / p99 ms | loop delay p50 / p99 / max ms | ELU  |
| -------- | --- | --------- | ----------- | ------------ | -------------------------- | ------------------ | ----------------------------- | ---- |
| list1000 | 4   | sync      | 489         | 10.74        | 7.93 / 10.93               | 1640.81 / 1660.7   | 1630.54 / 1661.99 / 1661.99   | 1    |
| list1000 | 4   | all async | 1,587       | 4.03         | 0.58 / 1.79                | 0.19 / 0.63        | 1 / 1.47 / 23.02              | 0.8  |
| list1000 | 4   | threshold | 1,401       | 4.42         | 0.24 / 0.66                | 0.25 / 0.9         | 1 / 1.64 / 10.38              | 1    |
| list1000 | 16  | sync      | 510         | 33.84        | 31.14 / 34.11              | none completed     | 1833.96 / 1859.13 / 1859.13   | 1    |
| list1000 | 16  | all async | 1,972       | 10.76        | 6.48 / 8.85                | 0.2 / 0.78         | 1 / 1.56 / 11.03              | 0.83 |
| list1000 | 16  | threshold | 1,848       | 11.11        | 0.26 / 0.79                | 0.33 / 1.11        | 1 / 1.71 / 5.76               | 1    |
| list5000 | 4   | sync      | 105         | 41.16        | 38.1 / 40.42               | none completed     | 7671.38 / 7671.38 / 7671.38   | 1    |
| list5000 | 4   | all async | 320         | 17.63        | 2.54 / 9.99                | 0.19 / 1.19        | 1 / 1.94 / 15.61              | 0.73 |
| list5000 | 4   | threshold | 317         | 18.74        | 0.24 / 1.12                | 0.23 / 1.39        | 1.01 / 2.11 / 14.6            | 0.99 |
| list5000 | 16  | sync      | 105         | 157.52       | 152.39 / 155.94            | none completed     | 8908.7 / 8908.7 / 8908.7      | 1    |
| list5000 | 16  | all async | 359         | 55.47        | 35.4 / 46.39               | 0.2 / 1.77         | 1.01 / 2.48 / 25.4            | 0.78 |
| list5000 | 16  | threshold | 352         | 57.82        | 0.25 / 1.42                | 0.24 / 1.93        | 1.01 / 2.62 / 19.14           | 0.99 |
| page     | 4   | sync      | 280         | 15.83        | 14.22 / 15.75              | none completed     | 2854.22 / 2854.22 / 2854.22   | 1    |
| page     | 4   | all async | 895         | 6.76         | 0.94 / 3.66                | 0.17 / 0.48        | 1 / 1.43 / 11.75              | 0.73 |
| page     | 4   | threshold | 839         | 7.25         | 0.22 / 0.48                | 0.22 / 0.75        | 1 / 1.92 / 7.18               | 1    |
| page     | 16  | sync      | 269         | 86.49        | 56.71 / 92.19              | none completed     | 3342.86 / 3605 / 3605         | 1    |
| page     | 16  | all async | 973         | 26.62        | 12.84 / 22.77              | 0.19 / 0.62        | 1 / 1.67 / 6.8                | 0.73 |
| page     | 16  | threshold | 955         | 21.2         | 0.22 / 0.55                | 0.22 / 0.82        | 0.99 / 1.64 / 13.31           | 0.99 |

## Findings

### Correctness (original version)

1. **Insert produces a frame its own client cannot parse.** Appending a row
   makes the old differ fall back to an `h` (replace innerHTML) patch of the
   whole component, at 0.8 KB / 5.6 KB / 54 KB for 10/100/1000 rows. The HTML
   in it is not JSON-escaped (`"h|[data-livets-root]|<div data-ts-sel="…"`),
   so the frame is invalid JSON. The old client
   (`packages/client/src/connector.ts`, `JSON.parse(event.data)`) throws and the
   update is lost.
2. **Remove deletes nothing.** Removing the first row produces N text updates
   that shift every row's text up by one. There is no remove op, so the last
   `<li>` stays in the DOM: the list keeps N rows instead of N−1.
3. **Larger pages produce garbage.** For the ~50 KB page the old differ emits
   863 `t|td:contains('Row 1')|Row 0`-style patches (26.7 KB). The old client
   looks up every target as `[data-ts-sel="<target>"]`, so these jQuery-style
   selectors match nothing and are silently ignored. The one real change
   (`CHANGED-CELL`) is not in the frame at all.
4. The text-only cases (counter, change one row) are correct in both versions.

### Performance

5. **The original's ~3 ms floor per event comes from the differ.** It compiles
   3–4 `regex::Regex` objects per element on every call
   (`ba12999:packages/rust-core/src/differ.rs:177-200`), which gives ~3 ms for
   the 2 KB counter and ~190 µs per extra element. That accounts for about
   90% of the old 3.3 ms round trip, and it caps the old server at ~300
   events/s whatever the concurrency.
6. **v2 throughput is limited by the single JS main thread, and most of that
   thread's time is the synchronous Rust diff.** A `--cpu-prof` of the server
   at C = 10 (≈10.9k events/s with the profiler on) shows the main thread 96%
   busy:
   - 64% self time in `buildPatchMessage` (the synchronous call into
     `renderComponentMessage`)
   - ~11% in `LiveView.setState` → `scheduleRerender` (see 7)
   - ~5% render, ~4% broker event handling, ~3% each for `setCachedHtml`,
     `send` and `parseFrame`

   Throughput flattens at ~12.9k events/s from C = 10 up. Latency at C = 100
   is just queueing: 100 clients / 12.9k/s ≈ 7.7 ms, against a measured p50 of
   7.6 ms. The load generator used only ~40% of a core, so it was not the
   limit. Server CPU above 100% is the tokio broker threads.

7. **(Fixed in `d4e3e16`.) Perf bug: an unconditional `console.log` on every `setState`.**
   `packages/core/src/live-view.ts:337-340` (`scheduleRerender`, still marked
   TODO) logs `Scheduling re-render for component …` on each state change.
   With stdout sent to `/dev/null` it already costs ~10% of server CPU under
   load. Process stdout writes are synchronous for files and TTYs, so it costs
   more with a real terminal or log file, and it floods production logs. The
   dead-code pass removed `scheduleRerender`; see the re-run at the top.
8. **The v2 differ re-parses both documents on every event.** `HtmlDiffer::diff`
   calls `Html::parse_fragment` on the old and the new HTML each time
   (`packages/rust-core/src/differ.rs:94-95`), so cost grows linearly with page
   size (~34 ns per input byte, old plus new): 25 µs for a 10-row list, 1.6 ms
   for 1000 rows, 3.45 ms for the 50 KB page. The old HTML was already parsed on the previous
   event, so caching the parsed tree would roughly halve this. Large diffs now
   run off the main thread; see findings 12–15.
9. **Unkeyed lists diff by position.** The benchmark lists have no `ts-key`,
   so removing the first of 1000 rows sends one `x` (remove) and 999 `t`
   (text) patches, 23.8 KB. The differ does match children by `ts-key`/`id`:
   with `ts-key` on each `<li>`, the same removal is a single op,
   `["p","c",[["x","0"]]]` (21 B), at a similar diff time (~1.5 ms for 1000
   rows). Use `ts-key` on list items that can be inserted or removed anywhere
   but the end.
10. **v2 frames are ~57 B larger per increment.** Both directions carry the
    full 36-character component UUID (the original used 8 characters, which
    was ambiguous). A per-connection numeric handle assigned at join would get
    v2 below the original's size. In absolute terms this hardly matters (139 B
    per event).
11. **RSS stays up after components are reaped, but the heap does not.** After
    10k unjoined GETs, v2 reaps all components at the 2 s join timeout and
    `heapUsed` returns to baseline (21.3 → 9.6 MB). RSS falls only from 128 to
    117 MB, because glibc malloc and V8 keep pages they have freed. The
    original keeps all 11,200 components forever: heap 41 MB, still growing
    (~3 KB per component, about 30 MB per 10k page views).

12. **A synchronous diff of a large component stalls the whole server for
    seconds under load, not milliseconds.** With four clients updating
    1000-row lists (1.7 ms per diff), every diff synchronous, the server's
    event-loop delay was 1.63 s at p50 (6c). Not one `GET /` finished at
    H = 16, or with the 5000-row list or the 50 KB page. The counter probe
    still got answers (p50 8–152 ms), because its events come in through the
    same path as the heavy ones. The stall is roughly 1000 events' worth of
    work: 1.63 s with 1.74 ms diffs, 2.85 s with the 3.4 ms page. That fits
    Node's threadsafe-function dispatch, which runs up to 1000 queued calls
    (our broker events) per loop iteration (`kMaxIterationCount` in
    `node_api.cc`). With sync diffs each patch goes out during the batch, and
    the closed-loop clients send their next event before the queue runs dry,
    so timers and HTTP sockets wait for the whole batch. With async diffs the
    patch leaves only when the pool finishes, after the batch. With large
    diffs on the libuv pool, loop delay p99 was 1.6–2.6 ms and GET `/` p99
    under 2 ms. Heavy throughput rose 2.9–3.6× (e.g. 489 → 1,401 updates/s for
    list1000, H = 4) because the four pool threads diff in parallel.

13. **Under concurrency, async wins at every size. At idle, sync wins at every
    size. The threshold is set by head-of-line blocking, not by a
    crossover.** With 4–16 clients on the same component size (6b), all-async
    gives 1.5–3.7× the updates/s, even for the counter (12,981 → 43,915 at
    C = 16), and loop delay p99 falls from 80–1,930 ms to ~1–2 ms. With one
    client, sync gives 7–25% more updates/s (counter p50 0.16 vs 0.18 ms;
    list1000 2.01 vs 2.15 ms). The hop costs ~20–25 µs on small diffs (6a);
    on large ones the diff itself runs a little slower on the worker thread. What decides the threshold is 6c. When
    every diff goes to the pool (threshold 0), a counter update waits in the
    pool's queue behind large diffs: probe p99 was 1.8–46 ms. With the
    threshold, the counter diffs synchronously on the now mostly free JS
    thread: probe p99 0.48–1.42 ms. The probe also completed 2.7–4.1k events/s
    instead of 28–1,431. That extra probe work is why ELU is ~1.0 in those rows
    and heavy throughput was 1–12% lower than all-async.

    **Chosen default: 4096 characters** (the larger of old and new HTML).
    Below it a sync diff blocks for about 0.3 ms at most (2.8 KB list:
    0.19 ms).
    Typical small components (the 1.7 KB counter) stay out of the shared pool
    and get the lowest idle latency. Every measured component above it (8.4 KB
    list and up) gained 2.9–3.7× throughput under load (6b). Change it with the
    `asyncDiffThreshold` server option. Use `0` for a server with only small
    components under heavy load (13k → 44k counter updates/s here), and a
    larger value or `Infinity` to keep the old behaviour. Async diffs share
    the pool with `fs`, `dns.lookup` and zlib. Raise `UV_THREADPOOL_SIZE` if
    the app also uses those heavily.

14. **Ordering.** A component's events, server renders and join syncs already
    ran one at a time on its queue (`enqueueComponentTask`). The diff is now
    awaited inside that queue task, after the new HTML is in the cache and
    before the frame is sent. A component's diffs therefore never overlap,
    and its frames go out in render order, while different components diff in
    parallel. `async-diff.test.ts` makes diffs finish in reverse order and
    checks frame order, ack refs, at most one diff in flight per component,
    and the cache. A rejected async diff falls back to a full replace, like a
    failed sync diff.

15. **Rendering is not the larger cost, so a worker-thread render is not
    worth it yet.** In 6a, `render()` takes 2–6% of the sync diff time for
    the counter and everything larger (11% for the 10-row list) (list1000:
    78 µs vs 1,740 µs; 50 KB page: 69 µs vs 3,377 µs; counter: 3.6 µs vs
    60 µs). With the diff off the thread, JS-thread time per large update
    drops to render + async call (list1000: 78 + 28 µs, against ~1,820 µs
    before), so render becomes the largest remaining share at ~6% of the old
    cost. The bench components build HTML by string concatenation. Heavy
    `html`` ` templates or slow handler logic would cost more, but that is the
    user's code and runs in their handler anyway. Moving `render()` to a
    worker thread would mean moving the component itself:
    - The LiveView instance (state, managed timers, pub/sub subscriptions,
      hook pushes, navigation, upload handlers) would have to live in the
      worker, because state cannot be shared and would otherwise be copied on
      every render.
    - Component classes would have to be importable by module path in the
      worker (not closures registered in the main thread). Props and state
      would have to be structured-cloneable.
    - The broker's events would have to be routed from the main thread to the
      owning worker, and frames sent back (one more copy per update). The HTML
      cache and per-component queue would have to move with the component, and
      the native module would have to load per worker.
    - Drain, recovery and `stateStore` persistence would have to coordinate
      across workers.

    That is close to running several server processes, which the
    deploy/scaling setup already supports (sticky routing by component, shared
    `secret`, `stateStore`). Running more processes is the simpler way to get
    more JS-thread capacity.

    Related follow-up: finding 12's 1000-call batches also apply to
    small synchronous work. With 4–16 counter clients and sync diffs, loop
    delay p99 was ~80 ms (6b). Handing broker events to JS in smaller batches,
    or yielding between them, would bound that independently of diffs.

## Caveats

- One laptop (Ryzen 7 5800H, `powersave` governor, no core pinning); load
  generator and server share the machine. Treat absolute numbers as ±10–20%
  (see the repeat runs above). The ratios between versions are far larger than
  that.
- Loopback only: no real network latency, TLS or WS compression
  (`perMessageDeflate` is off).
- The counter is a small component. Real pages with bigger templates pay more
  diff time per event, roughly linearly in HTML size (finding 8).
- The original server's event path tries the Rust "phase 2" fast path
  (`parseEventAndGetCache`) first. It looks the component up by its 8-character
  short id, which fails, and then falls back to `handleCompactEvent`. That
  wasted attempt is part of the measured old latency, as it would be in
  production.
- RSS is measured after `global.gc()` (the server runs with `--expose-gc`).
  RSS includes Rust/native allocations, `heapUsed` only the V8 heap.
- `examples/counter`'s own `CounterComponent` logs in `mount`/`updated`; the
  bench counter does not. Framework-internal logs (finding 7) are still paid,
  with stdout redirected to `/dev/null`.
- The 50 KB-page and list cases are synthetic markup, not taken from a real
  app. Each version diffs what its own `_render()` produces: the "~50 KB"
  page is 50 KB in v2 and 72 KB in the original, which injects a
  `data-ts-sel` attribute on every element with a class. The same holds for
  the 1000-row list (28 KB vs 54 KB).

## Overhead of rate limits and metrics

`node bench/overhead.mjs --rounds 7` (raw: `results/overhead-ratelimit-metrics.json`).
Counter component, release build, the same laptop as above, median of 7
interleaved rounds. Round trip: one client, 3000 sequential events.
Throughput: 10 clients in a closed loop for 5 s. "limits" turns on every limit
(per-connection token bucket in the Rust broker, a per-handler check against
the in-memory store, per-IP join check) with values that never trigger, so it
measures the cost of checking. "metrics" uses the built-in Prometheus
collector.

| config  | round trip p50 | round trip p99 | events/s (C=10) | vs base |
| ------- | -------------- | -------------- | --------------- | ------- |
| base    | 0.151 ms       | 0.259 ms       | 12634           | –       |
| limits  | 0.158 ms       | 0.266 ms       | 12180           | −3.6%   |
| metrics | 0.170 ms       | 0.281 ms       | 10489           | −17%    |
| both    | 0.174 ms       | 0.288 ms       | 10274           | −18.7%  |

- **Limits** cost a few percent of peak throughput and under 10 µs per round
  trip. A rejected frame costs less than an accepted one: the broker drops it
  in Rust and answers the ack itself, so a flood never reaches the JS thread.
- **Metrics** cost most of their overhead in clock reads, not in the hook.
  This laptop's kernel uses the HPET clock source (its TSC is marked
  unstable), where every `performance.now()` takes about 1.4 µs. The server
  reads the clock 5 times per event, and in a CPU profile `now` is 7.8% of
  server time with an empty hook. An empty hook (`--metrics noop`) cost about
  13%, and the Prometheus collector about 4% on top. On hosts with a TSC clock
  source (most servers and cloud VMs; check
  `/sys/devices/system/clocksource/clocksource0/current_clocksource`) a clock
  read takes about 25 ns, so expect the metrics overhead to be mostly the
  collector's.
- Without `metrics` the server does no metrics work: no timers, no
  bookkeeping, one `undefined` check per call site.
- The machine was not idle during these runs (other test suites ran
  alongside), which is why the overhead script interleaves configurations and
  takes medians.
