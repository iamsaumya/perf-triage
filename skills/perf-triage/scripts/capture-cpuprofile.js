#!/usr/bin/env node
// Capture a CPU profile over the Chrome DevTools Protocol straight to a .cpuprofile,
// bypassing the DevTools frontend (which crashes rendering large traces). Drives the
// interaction itself (optional reset click, then trigger click, both by button text)
// so timing is deterministic. Requires Chrome launched with --remote-debugging-port.
// Node 18+ (built-in fetch) and the `ws` package.
//
// Usage:
//   node capture-cpuprofile.js --url <appUrl> --trigger "<button text>" \
//       [--reset "<other tab>"] [--seconds 22] [--out spike.cpuprofile] [--port 9222]
//
// --trigger / --reset are matched against button textContent. Omit --trigger to just
// reload and profile (e.g. to capture an on-load spike).

const fs = require('fs');
// MUST prefer the `ws` package. The built-in global.WebSocket (undici, Node 21+) ignores
// maxPayload and caps message size, so it aborts the socket (code 1006) mid-transfer when
// Profiler.stop returns a multi-MB profile — a silent hang. `require('ws')` resolves from
// this file's directory; run from / copy into a dir with `ws` installed (`npm i ws`).
let WebSocket, usingWsPkg = false;
try { WebSocket = require('ws'); usingWsPkg = true; } catch { WebSocket = global.WebSocket; }

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const URL_ARG = arg('url');
const TRIGGER = arg('trigger');
const RESET = arg('reset');
const SECONDS = Number(arg('seconds', '22'));
const OUT = arg('out', 'spike.cpuprofile');
const PORT = Number(arg('port', '9222'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const clickByText = (text) =>
  `(()=>{const b=[...document.querySelectorAll('button,[role=tab],a')].find(x=>x.textContent.trim()===${JSON.stringify(text)});if(b){b.click();return 'clicked';}return 'NOT FOUND: '+${JSON.stringify(text)};})()`;
const hasText = (text) =>
  `[...document.querySelectorAll('button,[role=tab],a')].some(x=>x.textContent.trim()===${JSON.stringify(text)})`;

(async () => {
  try {
    if (!URL_ARG) throw new Error('--url is required');
    if (!WebSocket) throw new Error('No WebSocket available — `npm i ws` in this directory');
    if (!usingWsPkg) throw new Error(
      "the `ws` package is not resolvable from this script's directory — the built-in WebSocket " +
      'drops the socket (code 1006) while transferring the profile. Run `npm i ws` here and retry.');
    const targets = await fetch(`http://localhost:${PORT}/json`).then((r) => r.json());
    const host = new URL(URL_ARG).host;
    const target =
      targets.filter((t) => t.type === 'page').find((t) => (t.url || '').includes(host)) ||
      targets.find((t) => t.type === 'page');
    if (!target) throw new Error(`no page target on :${PORT} — is Chrome running with --remote-debugging-port=${PORT}?`);
    const ws = new WebSocket(target.webSocketDebuggerUrl, { maxPayload: 1024 * 1024 * 1024 });
    let nextId = 1;
    const pending = new Map();
    const send = (method, params) => {
      const id = nextId++;
      ws.send(JSON.stringify({ id, method, params }));
      return new Promise((res, rej) => pending.set(id, { res, rej }));
    };
    ws.on('message', (buf) => {
      let msg; try { msg = JSON.parse(buf.toString()); } catch { return; }
      if (msg.id && pending.has(msg.id)) { const { res, rej } = pending.get(msg.id); pending.delete(msg.id); msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result); }
    });
    ws.on('error', (err) => { for (const { rej } of pending.values()) rej(err); });
    await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });

    await send('Page.enable');
    await send('Runtime.enable');
    const evalJs = async (e) => (await send('Runtime.evaluate', { expression: e, returnByValue: true })).result?.value;

    console.error('reloading to pick up latest code...');
    await send('Page.navigate', { url: URL_ARG });
    if (TRIGGER) {
      const deadline = Date.now() + 90000;
      while (Date.now() < deadline) { try { if (await evalJs(hasText(TRIGGER))) break; } catch {} await sleep(1000); }
    } else {
      await sleep(4000);
    }
    if (RESET) { console.error('reset:', await evalJs(clickByText(RESET))); await sleep(2000); }

    await send('Profiler.enable');
    await send('Profiler.setSamplingInterval', { interval: 500 });
    await send('Profiler.start');
    await sleep(800);
    if (TRIGGER) console.error('trigger:', await evalJs(clickByText(TRIGGER)));
    console.error(`capturing ${SECONDS}s...`);
    for (let r = SECONDS; r > 0; r--) { process.stderr.write(`  ${r}s \r`); await sleep(1000); }

    const { profile } = await send('Profiler.stop');
    if (!profile) throw new Error('Profiler.stop returned no profile');
    fs.writeFileSync(OUT, JSON.stringify(profile));
    console.error(`\nsaved ${OUT} (${(fs.statSync(OUT).size / 1e6).toFixed(1)} MB, ${profile.samples.length} samples)`);
    ws.close();
    process.exit(0);
  } catch (err) {
    console.error('CAPTURE FAILED:', err.message);
    process.exit(1);
  }
})();
