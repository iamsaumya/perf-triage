#!/usr/bin/env node
// Capture a CPU profile while an IN-PAGE requestAnimationFrame loop drives a scroll
// (fast down, quick flick up, repeat). This is the generic "trigger helper" for the
// most common jank case — a janky/100%-CPU scroll — where capture-cpuprofile.js's
// click-by-text trigger does not apply. The interaction is the only thing that varies
// between investigations; everything else (connect, reload, profile, save, validity
// guards) is boilerplate handled here.
//
// Why an in-page rAF driver and not Input.synthesizeScrollGesture: the CDP synth
// gesture dropped the websocket mid-capture and produced 99%-idle garbage. Driving
// scrollTop + dispatching WheelEvents from inside the page is deterministic and also
// fires real wheel listeners.
//
// Usage:
//   node capture-scroll.js [--url <appUrl>] [--ready "<js expr>"] [--selector "<css>"] \
//       [--seconds 20] [--out scroll.cpuprofile] [--port 9222] [--down 55] [--up 160]
//
//   --url       navigate/reload first (picks up recompiled code + a clean state). Omit
//               to profile the tab as-is.
//   --ready     JS expression polled until truthy before capturing — the content-ready
//               gate (e.g. "document.querySelectorAll('[data-block-type=Card]').length>=14").
//               Defaults to "a scrollable element exists". Prevents capturing a half-
//               rendered page or an async-data race.
//   --selector  CSS for the scroll container. Omit to auto-find the tallest overflow:auto/scroll
//               element (heuristic; pass --selector if it picks the wrong one).
//
// Requires Chrome launched with --remote-debugging-port and the `ws` package on Node <21.

const fs = require('fs');
// MUST use the `ws` package. The built-in global.WebSocket (undici, Node 21+) ignores the
// maxPayload option (its 2nd constructor arg is `protocols`) and caps message size, so it
// aborts the socket (code 1006) mid-transfer when Profiler.stop returns a multi-MB profile
// — a silent, mysterious hang. `require('ws')` resolves from THIS file's directory, so run
// the script from (or copy it into) a dir where `ws` is installed: `npm i ws` once.
let WebSocket, usingWsPkg = false;
try { WebSocket = require('ws'); usingWsPkg = true; } catch { WebSocket = global.WebSocket; }

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const URL_ARG = arg('url');
const READY = arg('ready');
const SELECTOR = arg('selector');
const SECONDS = Number(arg('seconds', '20'));
const OUT = arg('out', 'scroll.cpuprofile');
const PORT = Number(arg('port', '9222'));
const DOWN = Number(arg('down', '55'));   // px per frame, sustained downward
const UP = Number(arg('up', '160'));      // px per frame, quick flick back to top
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Locate the scroller once and stash it on window.__scroller so the driver and the
// mid-capture progress check agree on the same element.
const FIND_SCROLLER = SELECTOR
  ? `window.__scroller = document.querySelector(${JSON.stringify(SELECTOR)})`
  : `window.__scroller = [...document.querySelectorAll('*')].find(el =>
       el.scrollHeight > el.clientHeight + 100 && /(auto|scroll)/.test(getComputedStyle(el).overflowY))`;

const DRIVER = `(() => {
  ${FIND_SCROLLER};
  const scroller = window.__scroller;
  if (!scroller) return 'NO SCROLLER';
  if (window.__scrollDriver) cancelAnimationFrame(window.__scrollDriver);
  const max = () => scroller.scrollHeight - scroller.clientHeight;
  let mode = 'down';
  const tick = () => {
    const limit = max();
    if (mode === 'down') {
      scroller.scrollTop += ${DOWN};
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: ${DOWN}, bubbles: true, cancelable: true }));
      if (scroller.scrollTop >= limit - 5) mode = 'up';
    } else {
      scroller.scrollTop -= ${UP};
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -${UP}, bubbles: true, cancelable: true }));
      if (scroller.scrollTop <= 5) mode = 'down';
    }
    window.__scrollDriver = requestAnimationFrame(tick);
  };
  window.__scrollDriver = requestAnimationFrame(tick);
  return 'driving, max=' + max();
})()`;

const STOP_DRIVER = `(() => { cancelAnimationFrame(window.__scrollDriver); window.__scrollDriver = null; return 'stopped'; })()`;

(async () => {
  try {
    if (!WebSocket) throw new Error('No WebSocket available — `npm i ws` in this directory');
    if (!usingWsPkg) throw new Error(
      "the `ws` package is not resolvable from this script's directory — the built-in WebSocket " +
      'drops the socket (code 1006) while transferring the profile. Run `npm i ws` here (or copy ' +
      'this script into a dir that has ws) and retry.');
    const targets = await fetch(`http://localhost:${PORT}/json`).then((r) => r.json());
    const host = URL_ARG ? new URL(URL_ARG).host : null;
    const target =
      targets.filter((t) => t.type === 'page').find((t) => (host ? (t.url || '').includes(host) : true)) ||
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
    ws.addEventListener('message', (event) => {
      let msg; try { msg = JSON.parse(event.data.toString()); } catch { return; }
      if (msg.id && pending.has(msg.id)) { const { res, rej } = pending.get(msg.id); pending.delete(msg.id); msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result); }
    });
    ws.addEventListener('close', (e) => console.error(`WS CLOSED code=${e.code}`));
    await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
    setTimeout(() => { console.error('TIMED OUT — forcing exit'); process.exit(2); }, (SECONDS + 60) * 1000);

    // NB: do NOT enable the Page domain — its event flood has been observed to drop the
    // socket right at Profiler.stop (losing the profile). Page.navigate works without it,
    // and the --ready poll below replaces any need for navigation lifecycle events.
    await send('Runtime.enable');
    const evalJs = async (e) => (await send('Runtime.evaluate', { expression: e, returnByValue: true })).result?.value;

    if (URL_ARG) {
      console.error('navigating to pick up latest code + clean state...');
      await send('Page.navigate', { url: URL_ARG });
    }

    // Content-ready gate: poll --ready (default: a scroller exists) so we never profile
    // a half-rendered page or lose to an async-data race.
    const readyExpr = READY || `Boolean(${FIND_SCROLLER})`;
    const deadline = Date.now() + 90000;
    let ready = false;
    while (Date.now() < deadline) { try { if (await evalJs(readyExpr)) { ready = true; break; } } catch {} await sleep(1000); }
    if (!ready) throw new Error(`--ready never became truthy in 90s: ${readyExpr}`);

    // rAF does not tick in a hidden tab — a "capture" of a hidden tab looks impressively
    // idle and is garbage. Front the tab LAST (focus can drift during navigate/settle) and
    // refuse to run if it is still hidden.
    await send('Page.bringToFront');
    await sleep(500);
    if ((await evalJs('document.visibilityState')) !== 'visible') throw new Error('tab is not visible — capture would be invalid (is the Chrome window focused?)');

    await send('Profiler.enable');
    await send('Profiler.setSamplingInterval', { interval: 500 });
    await send('Profiler.start');
    await sleep(300);
    console.error('driver:', await evalJs(DRIVER));
    console.error(`capturing ${SECONDS}s...`);
    await sleep((SECONDS / 2) * 1000);
    const midScrollTop = await evalJs('window.__scroller ? window.__scroller.scrollTop : null');
    console.error(`mid-capture scrollTop: ${midScrollTop}`);
    await sleep((SECONDS / 2) * 1000);
    console.error('driver stop:', await evalJs(STOP_DRIVER));

    const { profile } = await send('Profiler.stop');
    if (!profile) throw new Error('Profiler.stop returned no profile');
    fs.writeFileSync(OUT, JSON.stringify(profile));
    const idlePct = null; // parse-cpuprofile.js reports idle %; a >90% idle capture is invalid (scroll never churned)
    console.error(`saved ${OUT} (${(fs.statSync(OUT).size / 1e6).toFixed(1)} MB, ${profile.samples.length} samples)`);
    if (!midScrollTop) console.error('WARNING: scroll position never moved — capture likely INVALID, discard it');
    void idlePct;
    ws.close();
    process.exit(0);
  } catch (err) {
    console.error('CAPTURE FAILED:', err.message);
    process.exit(1);
  }
})();
