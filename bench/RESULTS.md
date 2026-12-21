# LiveTS benchmark results

The **current** branch (`refactor/livets-improvements` @ `79a7e6e`, wire
protocol v2) compared with the **original** code at `ba12999`, before the
rewrite. Both use release builds of the native module, on the same machine, on
2026-12-21, with `npm run bench` / `node bench/run-all.mjs --root <old checkout>`.
Raw JSON is in [`results/`](results/). For how to re-run, see [README.md](README.md).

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
   event, so caching the parsed tree would roughly halve this. Moving the diff
   off the main thread (a napi `AsyncTask`) would let it run in parallel
   across components.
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
