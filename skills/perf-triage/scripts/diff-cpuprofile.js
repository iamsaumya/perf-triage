#!/usr/bin/env node
// A/B two .cpuprofile files by SELF-TIME, reported as % of ACTIVE CPU (churn-normalized)
// — the honest metric for before/after. The single-file parser prints % of *total* time,
// which lies when idle differs between runs (a frame can look like it shrank when its
// share of active work is flat and only the total work dropped). This tool prints, per
// frame: absolute self-time and % of active for BEFORE and AFTER, plus the delta.
//
// Because absolute active CPU swings ~2x run-to-run at the same workload, one before +
// one after is not enough. Capture >=2 per side and eyeball whether the clusters separate
// (see SKILL.md). This tool diffs one pair; run it on each pairing to sanity-check spread.
//
// Usage: node diff-cpuprofile.js <before.cpuprofile> <after.cpuprofile> [topN]

const fs = require('fs');
const [beforePath, afterPath] = [process.argv[2], process.argv[3]];
const topN = Number(process.argv[4] || 30);
if (!beforePath || !afterPath) {
  console.error('usage: node diff-cpuprofile.js <before.cpuprofile> <after.cpuprofile> [topN]');
  process.exit(1);
}

function analyze(path) {
  const p = JSON.parse(fs.readFileSync(path, 'utf8'));
  const byId = new Map();
  for (const node of p.nodes) byId.set(node.id, node);
  const frameKey = (node) => {
    const cf = node && node.callFrame;
    if (!cf) return '(unknown)';
    const name = cf.functionName || '(anonymous)';
    const url = (cf.url || '').replace(/^https?:\/\/[^/]+\//, '').replace(/^webpack-internal:\/\/\//, '');
    return `${name}  ${url}:${cf.lineNumber != null ? cf.lineNumber + 1 : '?'}`;
  };
  const isIdle = (node) => /\(idle\)/.test((node && node.callFrame && node.callFrame.functionName) || '');
  const samples = p.samples || [];
  const deltas = p.timeDeltas || [];
  const totalUs = (p.endTime || 0) - (p.startTime || 0);
  const len = Math.min(samples.length, deltas.length);
  let idleUs = 0;
  const self = new Map();
  for (let i = 0; i < len; i++) {
    const d = deltas[i] > 0 ? deltas[i] : 0;
    const node = byId.get(samples[i]);
    if (isIdle(node)) { idleUs += d; continue; }
    const k = frameKey(node);
    self.set(k, (self.get(k) || 0) + d);
  }
  return { totalUs, idleUs, activeUs: totalUs - idleUs, self };
}

const A = analyze(beforePath);
const B = analyze(afterPath);
const ms = (us) => us / 1000;
const pctActive = (us, activeUs) => (activeUs > 0 ? (100 * us / activeUs) : 0);

console.log('=== headline (the metric that matters) ===');
console.log(`BEFORE  active ${ms(A.activeUs).toFixed(0)}ms   idle ${(100 * A.idleUs / A.totalUs).toFixed(0)}%`);
console.log(`AFTER   active ${ms(B.activeUs).toFixed(0)}ms   idle ${(100 * B.idleUs / B.totalUs).toFixed(0)}%`);
const ratio = B.activeUs > 0 ? A.activeUs / B.activeUs : Infinity;
console.log(`active CPU ${ratio >= 1 ? ratio.toFixed(2) + 'x LESS' : (1 / ratio).toFixed(2) + 'x MORE'} work after`);
if (A.idleUs / A.totalUs > 0.9 || B.idleUs / B.totalUs > 0.9) {
  console.log('WARNING: a capture is >90% idle — likely the interaction did not churn; result unreliable.');
}

console.log('\n=== top frames by self-time — % is of ACTIVE CPU (churn-normalized) ===');
console.log('  before(ms / %act)     after(ms / %act)     Δ%act   frame');
const keys = new Set([...A.self.keys(), ...B.self.keys()]);
const rows = [...keys].map((k) => {
  const a = A.self.get(k) || 0;
  const b = B.self.get(k) || 0;
  return { k, a, b, aPct: pctActive(a, A.activeUs), bPct: pctActive(b, B.activeUs), max: Math.max(a, b) };
});
rows.sort((x, y) => y.max - x.max);
for (const r of rows.slice(0, topN)) {
  const before = `${ms(r.a).toFixed(0).padStart(5)}ms/${r.aPct.toFixed(1).padStart(4)}%`;
  const after = `${ms(r.b).toFixed(0).padStart(5)}ms/${r.bPct.toFixed(1).padStart(4)}%`;
  const dPct = (r.bPct - r.aPct).toFixed(1).padStart(6);
  console.log(`  ${before}     ${after}    ${dPct}   ${r.k}`);
}
