# Dev reload: a fast edit loop that keeps state

Status: stages 1 and 2 implemented. Owner: core.

## Problem

Today an edit means: stop the server, start it again, reload the browser, click
back to where you were. For a person that is slow. For an agent writing the
code it is worse: it has no reliable way to know when the new code is live, or
whether it failed to load, so it sleeps and guesses.

We want:

1. An edit shows up in the open page in well under a second for component
   files, and in about a second for anything else.
2. Component state (the counter value, a half-filled form) survives the edit.
3. The page is never reloaded, so scroll, focus and client-side state survive.
4. Every reload ends with one machine-readable line, `[livets] reload ok …`
   or `[livets] reload failed …`, and the same status is available over HTTP.

LiveTS already has most of the pieces for (2) and (3): signed mount
descriptors re-mount a component on a new process, `StateStore` persistence
restores its state, and `drain()` tells clients to reconnect without
reloading. Dev reload builds on those instead of adding a second mechanism.

## Overview

```
livets dev src/index.ts                      (runner, long-lived parent)
  │  watches the project, prints "[livets] reload …", owns the status
  │  IPC: change / result / shutdown / status
  ▼
node --import tsx src/index.ts               (app, restarted when needed)
  LiveTSServer (devReload on) ── hot swap, CSS reload, dev state store,
                            GET /livets/dev/status
```

### When it is on

The server option is `devReload`, not `dev`: `dev` (default on outside
production) is the error overlay, and an ordinary dev server must not write
component state to disk. `devReload` is off unless passed, or unless the process
was started by `livets dev`. The runner says so with `LIVETS_DEV_RELOAD=<its own
pid>`; the server accepts it only if that pid is its direct parent and there is
an IPC channel, so a value inherited by another process or left in a deployment
does nothing. With `NODE_ENV=production` both the variable and an explicit
`devReload: true` are ignored, and `livets dev` refuses to start.

For every batch of changed files the runner asks the running app first:

| Changed file                                         | What happens                                    | Stage |
| ---------------------------------------------------- | ----------------------------------------------- | ----- |
| `.css`                                               | browsers re-fetch stylesheets, no re-render     | 2     |
| module whose exports are all `LiveView` subclasses   | in-process class swap, live instances re-render | 2     |
| anything else (routes, helpers, config), or a failed swap that needs it | drain, restart the process, browsers reconnect  | 1     |

## Stage 1: restart and reconnect

1. The runner sends `shutdown` over IPC (falls back to `SIGTERM`, then
   `SIGKILL`). The app runs `server.close({ drain })`.
2. With `devReload` on, `drain()` first snapshots **every** active component into the
   state store (not just `static persist = true` classes) and flushes the store.
   Then it sends `["d", 50, 200]` and closes sockets with 1012 as usual.
3. The dev state store is a file-backed `DevFileStateStore` (one JSON file in
   the OS temp dir, keyed by working directory and port). Writes are buffered
   in memory and flushed on drain, on process exit and on a short debounce, so
   a render costs no disk I/O.
4. The runner generates one `LIVETS_SECRET` for its lifetime and passes it to
   every child, so join tokens from before the restart still verify.
5. Clients reconnect. The new drain frame's third element (`200`) asks for a
   fixed 200 ms retry for up to 30 s instead of exponential backoff, so the
   page reconnects as soon as the new process listens.
6. The new process re-mounts each component from its token
   (`recoverComponent`), and restores its saved state.

### When the state no longer fits

After `mount()` the server compares the saved snapshot with the fresh
instance's `serializeState()`: the same keys, and for each key the same kind
of value (`string`, `number`, `boolean`, array, object; `null` matches
anything). Children rendered with `this.child()` are compared one by one, so a
misfitting child starts fresh without resetting its parent. If the keys or kinds differ, or rendering with the restored state
throws, the component keeps its fresh mount and the server logs, and sends to
the browser console:

```
[livets] dev: CounterView state no longer fits (added: label), mounted fresh
```

This rule is deliberately strict and easy to predict. A renamed field resets
the component, which is what you want while you are reshaping state. Classes
with a custom `restoreState` go through the same check, on the output of their
own `serializeState`.

Shared store values are also in the state store. A saved value is dropped, with a
server log, if a key of the store's `initial` is missing or has another kind;
extra keys are fine, because stores often use keys as data.

### The dev lock

`.livets/dev.json` (one dev server per project and port) carries the **runner's**
pid when the app runs under `livets dev`. The lock therefore stays in place while
the app restarts or is down, a second `npm run dev` never slips in between, and
the `kill <pid>` it prints stops the runner and the app. The runner removes the
lock when it stops. An app that finds the lock taken exits with code 75, on which
the runner stops too (exit code 1) instead of waiting for an edit. If the runner
is killed with `SIGKILL`, the app notices the closed IPC channel, drains and exits.

### Without the runner

Stage 1 works with any watcher (`node --watch`, `tsx watch`, nodemon) as long
as the app calls `server.close({ drain: true })` on `SIGTERM` (as the README
already recommends), passes `devReload: true` and sets a fixed `secret`. The status
lines and hot swap need the runner.

## Stage 2: hot module replacement

### Class swap

When `src/counter.ts` changes, the app (not the runner) handles it:

1. Find the module's current exports: the latest hot version if there is one,
   else the cached original (`import(fileUrl)` returns the instance the app
   already loaded; for CommonJS, `require.cache`).
2. Only swap if every runtime export is a `LiveView` subclass and at least one
   of them is in use (registered on a route, or the class of a live
   component). A module that also exports a `Map`, a constant or a helper
   function is restarted instead: other modules hold references to the old
   values, and swapping only some of them would split state silently. The same
   goes for a module that exports a `LiveComponent` (parents import the class)
   or that defines a store (a second definition cannot share the value). An ES
   module is only imported if its source declares a class in use, so editing a
   script or test the app never loaded does not run it.
3. Import the new version with a cache-busting query
   (`import(fileUrl + '?livets-hot=7')`). Its own imports, including
   `@magnusbag/livets-core`, come from the cache, so `LiveView` identity holds.
   A syntax or evaluation error stops here: the old code keeps running and the
   runner prints `reload failed`.
4. Pair old and new classes by export name. A renamed or removed class falls
   back to a restart.
5. Re-point routes to the new classes, so the next page load uses them.
6. For each live instance of an old class, on that component's event queue (so
   it never interleaves with an event): build a new instance with the same
   id, props, join token and store scope, `mount()` it, restore the old instance's state if
   it fits (same rule as above), render, `unmount()` the old instance, and
   send a diff against the last HTML the client has. The client sees an
   ordinary patch frame.

Re-running `mount()` and `unmount()` means timers and subscriptions are
re-created by the new code, so editing an interval or a topic takes effect.
The cost is that `mount()` side effects (a database read) run again on every
save, which is acceptable in dev.

If the new class fails to mount or render even with fresh state, the old
instance stays in place and the reload is reported as failed. The files of a
failed reload are applied again together with the next change.

What a swap does to the other features:

- **Render skipping:** the new instance always renders, even with equal state.
- **Presence:** the new instance is tracked before the old one lets go, so the
  key never goes offline.
- **A page that has not joined yet** (or is reconnecting) shows the old HTML, so
  its next join replaces the root instead of diffing.
- **Traces:** each instance gets its own file (`<id>.jsonl`, `<id>.2.jsonl`, …);
  a trace spanning two versions of the code could not be replayed.
- **DevTools:** the component keeps its history and gets a `hot swap` mount and
  render entry; routes show the new class.

### Limits

- A class that extends a swapped class from **another** file keeps the old
  base until that file changes too (or the process restarts).
- Modules that import the changed file keep their old reference. Routes are
  re-pointed by the server; any other use (a class passed somewhere else)
  sees the old class.
- Every hot version stays in Node's module cache, so memory grows slowly over
  a long session. A restart clears it.

### CSS

A changed `.css` file sends `["dv", {"type":"css"}]` to every connection. The
client re-fetches each same-origin `<link rel="stylesheet">` by swapping in a
copy with a `livets-css=<time>` query and removing the old one once the copy
loads, so there is no flash of unstyled content. Cross-origin stylesheets
(CDNs) are left alone. Components are not re-rendered.

## What agents need

**One line per reload, on stdout of the runner:**

```
[livets] start ok 840ms
[livets] reload ok 18ms hot src/counter.ts
[livets] reload ok 12ms css src/style.css
[livets] reload ok 912ms restart src/index.ts
[livets] reload failed src/counter.ts:14 Expected ";" but found "count"
[livets] exited 1
```

The format is `[livets] reload ok <ms>ms <mode> <files…>` and
`[livets] reload failed <file>[:<line>] <message>`, always one line, with
paths relative to the working directory. An agent edits a file and waits for
the next line starting with `[livets] reload`. A hot swap that dropped a
component's state also prints `[livets] note <Class> state no longer fits …`
just before its `reload ok` line.

**`GET /livets/dev/status`** (`devReload` only) returns the last status:

```json
{
  "seq": 7,
  "status": "failed",
  "mode": "hot",
  "files": ["src/counter.ts"],
  "file": "src/counter.ts",
  "line": 14,
  "message": "Expected \";\" but found \"count\"",
  "ms": 9,
  "at": "2026-12-21T10:00:00.000Z"
}
```

`seq` increases by one per reload, so an agent can record it before an edit
and poll until it changes. When the app process fails to start, the runner
binds the app's port itself and serves this endpoint (and a 503 for every
other path) until the next change, so the endpoint always answers.

Errors are located by parsing, in order: esbuild's `file:line:col: ERROR:`
format (tsx transform errors), Node's `file:line` header above a syntax error,
and the first stack frame inside the project.

## Rejected alternatives

- **`tsx watch` / `node --watch` as the runner.** They restart on every change,
  which rules out stage 2, and they don't know when the app is ready, so they
  can't print a reliable `ok` or `failed`.
- **Keeping state in the runner over IPC.** It would work, but a file-backed
  store also serves users of other watchers, and survives a runner crash.
- **A full page reload on change.** Loses scroll, focus and client state, and
  re-runs every `mount()`. The reconnect path already exists and is tested.
- **Re-rendering with a prototype swap** (`Object.setPrototypeOf(instance,
  New.prototype)`). Cheaper, but `mount()` changes (new timers, topics) would
  never apply, and there is no clean point to detect a state misfit.

## Follow-ups

- Clear the error overlay when a reload succeeds.
- Re-swap subclasses in other files by tracking `extends` at swap time.
- `?wait=<seq>` long-poll on the status endpoint, if polling proves noisy.
