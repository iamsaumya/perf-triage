#!/usr/bin/env node
// Offline analysis of a V8 .cpuprofile (from DevTools "JavaScript Profiler → Save" or
// CDP Profiler.stop). Reports duration, idle %, active CPU, per-function self-time and
// inclusive time, and active-CPU-per-second (the spike shape). For sustained-100%-CPU
// and where-does-the-time-go questions. (For freeze / longest-task, capture a full
// trace instead — a .cpuprofile has samples but not RunTask boundaries.)
//
// Usage: node parse-cpuprofile.js <file.cpuprofile> [topN]
//   APP=<regex> node parse-cpuprofile.js <file>   # filter "inclusive" to your code

const fs = require('fs');
const path = process.argv[2];
const topN = Number(process.argv[3] || 25);
if (!path) { console.error('usage: node parse-cpuprofile.js <file.cpuprofile> [topN]'); process.exit(1); }
const APP = new RegExp(process.env.APP || 'src/|packages/');

const p = JSON.parse(fs.readFileSync(path, 'utf8'));
const byId = new Map();
for (const node of p.nodes) byId.set(node.id, node);
const parentOf = new Map();
for (const node of p.nodes) if (node.children) for (const c of node.children) parentOf.set(c, node.id);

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
const selfByFrame = new Map();
const inclByFrame = new Map();
const perSecond = {};
let t = p.startTime || 0;

for (let i = 0; i < len; i++) {
  const d = deltas[i] > 0 ? deltas[i] : 0;
  t += d;
  const node = byId.get(samples[i]);
  if (isIdle(node)) { idleUs += d; continue; }
  const sec = Math.floor((t - (p.startTime || 0)) / 1e6);
  perSecond[sec] = (perSecond[sec] || 0) + d;
  selfByFrame.set(frameKey(node), (selfByFrame.get(frameKey(node)) || 0) + d);
  // inclusive: walk parents, dedupe per stack
  let nid = samples[i]; const seen = new Set();
  while (nid != null) { const k = frameKey(byId.get(nid)); if (!seen.has(k)) { seen.add(k); inclByFrame.set(k, (inclByFrame.get(k) || 0) + d); } nid = parentOf.get(nid); }
}

const activeUs = totalUs - idleUs;
const ms = (us) => (us / 1000).toFixed(0);
console.log(`duration ${ms(totalUs)}ms   idle ${(100 * idleUs / totalUs).toFixed(0)}%   ACTIVE ${ms(activeUs)}ms   samples ${samples.length}`);

console.log('\nactive CPU per second (spike shape):');
const maxSec = Math.max(...Object.keys(perSecond).map(Number), 0);
const peak = Math.max(...Object.values(perSecond), 1);
for (let s = 0; s <= maxSec; s++) { const v = perSecond[s] || 0; console.log(`${String(s).padStart(3)}s ${ms(v).padStart(5)}ms ${'#'.repeat(Math.round(v / peak * 40))}`); }

const dump = (title, map, filter) => {
  console.log(`\n${title}:`);
  let r = [...map.entries()].sort((a, b) => b[1] - a[1]);
  if (filter) r = r.filter(([k]) => filter.test(k));
  for (const [k, us] of r.slice(0, topN)) console.log(`${ms(us).padStart(6)}ms ${(100 * us / totalUs).toFixed(1).padStart(5)}%  ${k}`);
};
dump('top self-time (all)', selfByFrame);
dump('top inclusive (your code)', inclByFrame, APP);
