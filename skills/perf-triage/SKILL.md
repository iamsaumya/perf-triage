---
name: perf-triage
description: >-
  Triage a runtime performance problem in a running browser/web app (100% CPU,
  jank, freeze, slow interaction, sluggish tab/route switch) by capturing a real
  CPU profile over the Chrome DevTools Protocol and diagnosing from it, not from
  source-reading. Use when investigating a measured slowness or CPU spike in a
  live web UI, or when invoked as /perf-triage. Captures over CDP so it bypasses
  the DevTools Performance panel, which crashes on large traces.
disable-model-invocation: true
---

# Perf triage (browser runtime, CDP profiling)

Diagnose a runtime perf problem from a **real profile**, fix it with **measurement discipline**, and prove the win. Source-reading produces plausible-but-wrong theories; the profile names the actual cost.

## Non-negotiables

- **Reproduce and measure before proposing any fix.** No baseline profile, no diagnosis.
- **Pick the metric by symptom** (see the metric table). The wrong metric leads to the wrong fix.
- **Measure every change against a clean before/after profile. Revert anything that does not measurably help** — even changes that "should" work. Plausible is not measured.
- **Verify correctness, not just speed.** A faster wrong render is still wrong.

## Phase 1 — Get a running, reproducing target

1. Ask the user three things you cannot infer: which **URL/surface** reproduces it, the exact **interaction** that triggers it (the control to click), and whether it is a **recent regression** (bisect) or longstanding (cold profile).
2. **Launch a CDP-enabled Chrome yourself.** It must be a separate instance with its own profile dir, so it works even while the user's normal Chrome is running:
   ```
   open -na "Google Chrome" --args --remote-debugging-port=9222 --user-data-dir="$HOME/.chrome-perf-profile" "<APP_URL>"
   ```
   Confirm the port is live: `curl -s http://localhost:9222/json/version`.
3. **The fresh profile is not logged in.** Ask the user to log in in that window and land on the **pre-interaction state**, then say "ready". You must not enter credentials yourself. Confirm the loaded tab: `curl -s http://localhost:9222/json` (look for the app URL, not `/login`).

The login persists in that profile dir, so subsequent captures skip it.

## Phase 2 — Capture a CPU profile over CDP (not the DevTools panel)

The DevTools Performance panel and the chrome-devtools MCP `stop_trace` both choke on big traces (a 20s, 100%-CPU, dev build produces 200MB+; DevTools crashes rendering the flame chart). Capture over CDP `Profiler` to a compact `.cpuprofile` (JS sampling) instead — nothing renders it, so nothing crashes.

- The interaction is the ONLY thing that varies between investigations; connect/reload/profile/save is boilerplate. Pick the capture script by interaction type:
  - **Click / tab-switch** → `scripts/capture-cpuprofile.js` (drives a click by button text over CDP — deterministic, no reliance on user timing):
    ```
    node scripts/capture-cpuprofile.js --url "<APP_URL>" --trigger "<button text>" --reset "<tab to return to first>" --seconds 22 --out baseline.cpuprofile
    ```
  - **Scroll (jank / 100% CPU on scroll)** → `scripts/capture-scroll.js` (an in-page rAF loop drives scrollTop + WheelEvents — the generic scroll trigger). Do NOT use `Input.synthesizeScrollGesture`; it drops the CDP socket mid-capture and yields 99%-idle garbage:
    ```
    node scripts/capture-scroll.js --url "<APP_URL>" --ready "document.querySelectorAll('.card').length>=10" --seconds 20 --out baseline.cpuprofile
    ```
    `--ready` is a content-ready gate (polled until truthy) so you never profile a half-rendered page or lose to an async-data race — set it to whatever proves the pre-interaction state is fully loaded. `--selector` overrides the scroller if the tallest-overflow heuristic picks wrong.
  - **Anything else** → the interaction is just an injected JS snippet; clone the closest script and swap the driver. Keep the boilerplate.
- A scroll/animation capture that comes back **>90% idle, or whose scrollTop never moved, is INVALID** — the interaction didn't churn (often a hidden tab: rAF doesn't tick when hidden). The scripts front the tab and assert visibility + movement; discard anything that still lands >90% idle.
- **Capture short windows.** The pathological work repeats, so 15-25s covers it and keeps the file small.
- If you need **task boundaries** (for a freeze / longest-task), capture a full trace via CDP `Tracing` with `transferMode: ReturnAsStream` instead — the `.cpuprofile` has samples but not RunTask events.

## Phase 3 — Analyze offline

- Parse ONE profile with `scripts/parse-cpuprofile.js <file>`: total duration, **idle %**, **active CPU**, per-function **self-time** and **inclusive** time, and **active-CPU-per-second** (the spike shape / duration).
- A/B TWO profiles with `scripts/diff-cpuprofile.js <before> <after>`: prints the active-CPU headline (X ms → Y ms, "Nx less work") plus a per-frame table in **% of ACTIVE CPU**.
  - **Trap:** `parse-cpuprofile.js`'s `%` column is % of *total* time. When idle differs between two runs (e.g. 44% vs 90%), a frame's `%-of-total` looks like it halved when its `%-of-active` is flat — the frame didn't get cheaper, the *whole workload* shrank. Always A/B on `%-of-active` + absolute active ms, which is what `diff-cpuprofile.js` reports.
  - A flat `%-of-active` with a large **absolute** active-CPU drop is the signature of "cut the number of re-renders/iterations" (everything shrank proportionally) — a very common and very good outcome. A frame whose `%-of-active` itself falls means that frame specifically got cheaper.
- Map hot minified frames to real source: `rg -n "function <symbol>|const <symbol>" <pkg>/src`, then read the source to confirm the mechanism.
- Route heavy reads to a subagent; keep summaries in the main thread.

### Metric by symptom

| Symptom | Measure | Goal |
|---|---|---|
| Freeze / unresponsive | longest task, total blocking time (task-time over 50ms) | no task > ~50ms |
| Sustained 100% CPU, UI still responsive | total active CPU, idle %, per-function self-time | less total work |
| Janky animation / scroll | long tasks during the interaction | fewer/shorter tasks |

Do not optimize a count (timers, renders) unless the profile shows it is the cost.

## Phase 4 — Diagnose the root cause

Trace the symptom to a mechanism. Common shapes:

- **Accidental O(N²):** each of N items touches the whole N-collection (e.g. per-item rebuild of a structure containing all items). Hides until N is large; multiplied by an event storm it dominates.
- **Event/notification storm:** fan-out + one-timer-per-event produces duplicate work for the same target. Look for a hot id notified many times.
- **Expensive reuse guard:** a cache check that deep-compares more than the rebuild costs, then rebuilds anyway.
- **Per-item recompute that should be shared or scoped.**

## Phase 5 — Fix with measurement discipline

- Smallest behavior-preserving change first. Prefer:
  - **Dedupe over coalesce-into-one-task.** Collapsing a burst into a single synchronous task freezes the thread — the per-event yield points were keeping tasks small. Dedupe by key; keep one unit of work per unique key.
  - **Reference/version checks over deep compares** for immutably-updated state (a new reference already proves the change).
  - A guard must be **cheaper than the work it guards**.
- After **each** change: re-capture, compare active CPU / longest task against baseline, run the unit tests. Keep only what measurably helps; **revert the rest**.
- **One before/after pair is not enough.** Absolute active CPU swings ~2x run-to-run at the same workload (mount/unmount churn, async-data races vary per load). Capture **≥2 per side**, and accept the win only if the before-cluster and after-cluster **do not overlap** (e.g. before 11.7–15.9s vs after 2.0–4.6s — the worst after beats the best before). To A/B cleanly on live code, `git stash` the change, reload, capture baseline; pop, reload, capture after — same warmed session both times.
- Verify in the browser: correct render (DOM/values), and **both interaction directions** (e.g. A→B and B→A), not just one.
- Note **dev vs prod**: React StrictMode double-invokes effects and dev builds log warnings (`recordLegacyContextWarning`, `addObjectDiffToProperties`, `jsxDEV` validation) — these are dev-only and shrink/vanish in prod, so dev numbers overstate prod. Compare like-for-like, and subtract the dev-only frames when sizing the real prize.

## Decision lessons (the diverge-to-correct moments)

These are real wrong-turns from triage. Expect to make some; revert fast.

| Tried | Why it failed | Correct move |
|---|---|---|
| Coalesce all notifications into one flush | Concentrated the burst into one multi-second synchronous task → hard freeze | Dedupe by id; keep one timer per unique id (work stays spread) |
| Share one cache across all consumers | Consumers had a per-instance dependency; sharing didn't apply and the gate check was itself O(N) | Verify the shared computation is truly instance-independent before sharing; a fast path that is O(N) is not fast |
| Memoize by object reference | The reference churned every event in the hot path, so the cache always missed | Confirm the key is stable in the hot path before relying on reference memoization |
| Optimize "timer/notification count" | Irrelevant to a freeze (which is about task length) | Match the metric to the symptom first |
| Read before/after as `%-of-total` | Idle differed (44% vs 90%), so a frame's share looked halved when its `%-of-active` was flat — the workload shrank, not the frame | A/B on `%-of-active` + absolute active ms (`diff-cpuprofile.js`), never `%-of-total` |
| Trust a single before/after pair | Absolute active CPU swings ~2x run-to-run at the same workload | Capture ≥2 per side; accept only if the clusters don't overlap |
| `Input.synthesizeScrollGesture` to drive scroll | Dropped the CDP websocket mid-capture → 99%-idle garbage | Drive scroll from an in-page rAF loop (`capture-scroll.js`); front the tab first (rAF is frozen when hidden) |

## The analytical read — spotting the fire before it is hot

Profiling tells you where today's cost is; the complementary skill is reading code and predicting where tomorrow's will be, so you flag it in review before N grows or the interaction rate climbs. The move is to trace **stability and identity, not just correctness**. Take any value and ask whether its *reference* — not its content — is stable across renders or iterations, then follow it downstream to the first boundary where identity, not value, controls behavior: a memo's dependency array, a component type rendered in JSX, a React key, an effect's deps, a Map/Set key, a callback handed to a virtualized list. A fresh object, array, or closure built every render is harmless alone; the instant it feeds one of those identity-sensitive sinks it flips a re-render into a remount, a cache hit into a perpetual miss, or a stable subtree into a teardown-and-rebuild. When you can read the chain end to end — "this literal is rebuilt each render → it is a memo dep → the memo gates a component's identity → that component wraps every row" — you have the hazard, because the amplification is *structural*: visible in the source, independent of the current profile.

A hazard is only a fire if it sits where it repeats, so weight every such finding on three axes before raising it: **frequency** (per-render, per-keystroke, per-row, per-frame), **centrality** (a leaf vs the shared render core, dependency engine, or state store that *every* entity flows through), and **fan-out** (one occurrence vs N rows × M children vs an event storm hitting one id). The same wasteful allocation is noise in a settings dialog and a meltdown in a shared renderer that every item on the screen mounts through, because the second multiplies by the whole tree on every interaction. So the reflex when you spot identity instability or O(work)-per-item is to immediately ask "what re-runs this, how often, and how many copies run in parallel?" — and if the answer lands in a hot loop or core engine, treat it as a latent P0 even with a green profile today. This read does not replace measurement: it points the profiler at the right place and tells you what "fixed" should look like. You still confirm the mechanism and the win with a real capture, because the read gives you *where* and *what kind*, and only the profile gives you *how much*.

## Tooling

- `scripts/capture-cpuprofile.js` — CDP capture to `.cpuprofile`, drives a **click** interaction (by button text).
- `scripts/capture-scroll.js` — CDP capture that drives a **scroll** via an in-page rAF loop; `--ready` content-gate, `--selector` scroller override, fronts the tab + asserts it churned.
- `scripts/parse-cpuprofile.js` — offline analysis of ONE profile (idle %, active CPU, self/inclusive time, spike shape). Its `%` is of *total* time.
- `scripts/diff-cpuprofile.js` — A/B TWO profiles: active-CPU headline + per-frame table in **% of active** (the honest before/after metric).

All are generic (parameterized by URL, interaction target, duration, port). The interaction driver is the only per-investigation variable — add a new capture-* sibling for a new interaction kind, don't fork the boilerplate. Commit a copy next to the investigation when the work outlives the session.

**Gotcha — the `ws` package is required for capture.** The capture-* scripts `require('ws')`, resolved from the *script's own directory*. Run them from (or copy them into) a dir with `ws` installed (`npm i ws`). Node's built-in `global.WebSocket` (undici, Node 21+) ignores `maxPayload` and caps message size, so it silently aborts the socket (**code 1006**) while transferring a multi-MB profile back from `Profiler.stop` — the capture hangs to timeout and saves nothing. The scripts now hard-fail with a clear message instead of falling back to it.
