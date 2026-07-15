# Changelog

## [1.1.0] - 2026-07-16

Added scroll capture, before/after diffing, and a fix for large-profile transfers.

- `capture-scroll.js` (new): capture a CPU profile while an in-page `requestAnimationFrame` loop drives a scroll (down/flick-up) — the generic trigger for janky/100%-CPU-on-scroll cases that the click-driven `capture-cpuprofile.js` can't cover. Has a `--ready` content-gate (poll until truthy before capturing), a `--selector` scroller override, fronts the tab, and asserts it actually churned (rejects hidden-tab / no-movement captures).
- `diff-cpuprofile.js` (new): A/B two profiles by self-time reported as **% of active CPU** plus the absolute active-CPU headline — the honest before/after metric. The single-file parser reports % of *total* time, which misleads when idle differs between runs.
- `capture-cpuprofile.js` (fix): prefer the `ws` package over the built-in `global.WebSocket`. Node 21+'s undici WebSocket ignores `maxPayload` and caps message size, silently aborting the socket (code 1006) while transferring a multi-MB profile from `Profiler.stop`. Both capture scripts now hard-fail with an actionable message instead of hanging.
- `SKILL.md`: documents scroll capture + diffing, the %-of-active vs %-of-total trap, the multi-sample discipline (≥2 per side, require non-overlapping clusters), the `ws` gotcha, and new decision-lesson rows (metric-of-total misread, single-pair over-trust, `synthesizeScrollGesture` socket drop).

## [1.0.0] - 2026-06-13

Initial release.

- `perf-triage` skill: CDP-based runtime performance triage workflow (set up target → capture over CDP → analyze offline → diagnose → fix with measure-and-revert discipline).
- `capture-cpuprofile.js`: capture a CPU profile over the Chrome DevTools Protocol to a `.cpuprofile`, driving the interaction itself.
- `parse-cpuprofile.js`: offline profile analysis (idle %, active CPU, self/inclusive time, spike shape).
- Metric-by-symptom guidance and a decision-lessons table (dedupe vs coalesce, reference vs deep equality, reuse-guard economics, matching the metric to the symptom).
