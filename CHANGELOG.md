# Changelog

## [1.0.0] - 2026-06-13

Initial release.

- `perf-triage` skill: CDP-based runtime performance triage workflow (set up target → capture over CDP → analyze offline → diagnose → fix with measure-and-revert discipline).
- `capture-cpuprofile.js`: capture a CPU profile over the Chrome DevTools Protocol to a `.cpuprofile`, driving the interaction itself.
- `parse-cpuprofile.js`: offline profile analysis (idle %, active CPU, self/inclusive time, spike shape).
- Metric-by-symptom guidance and a decision-lessons table (dedupe vs coalesce, reference vs deep equality, reuse-guard economics, matching the metric to the symptom).
