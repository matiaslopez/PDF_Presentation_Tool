// Regression test: a presenter network drop must not kick students out.
//
// Scenarios (server started with PRESENTER_GRACE_MS=1500):
//   A. Abrupt drop + resume within the grace window -> students stay
//      connected, keep receiving slides, and new students can join and get
//      the cached slides.
//   B. Half-open drop: the presenter resumes on a new socket while the old
//      one is still open; the old one closing late must not destroy the
//      resumed session.
//   C. Drop with no resume -> after the grace window students get
//      session-closed.
//   D. Intentional end (close code 1000) -> students get session-closed
//      right away.
//
// Run from anywhere:  node tests/test_presenter_drop.mjs
// Starts its own server on $TEST_PORT (default 8092); exits 1 on failure.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(REPO, 'package.json'));
const WebSocket = require('ws');

const PORT = process.env.TEST_PORT || '8092';
const GRACE = 1500;
const URL = `ws://127.0.0.1:${PORT}/ws`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];

function check(name, cond) {
  results.push(cond);
  console.log(cond ? 'PASS' : 'FAIL', name);
}

// A client that records every message and its close code.
function client(first) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(URL);
    ws.msgs = [];
    ws.closeCode = null;
    ws.on('message', (raw) => ws.msgs.push(JSON.parse(raw)));
    ws.on('close', (code) => { ws.closeCode = code; });
    ws.on('error', reject);
    ws.on('open', () => { ws.send(JSON.stringify(first)); setTimeout(() => resolve(ws), 200); });
  });
}
const pages = (ws) => ws.msgs.filter((m) => m.type === 'page-image').map((m) => m.pageNum);
const closed = (ws) => ws.msgs.some((m) => m.type === 'session-closed') || ws.closeCode !== null;
const id = (tag) => `${tag}-${Date.now()}`;

const srv = spawn('node', ['server.js'], {
  cwd: REPO,
  env: { ...process.env, PORT, PRESENTER_GRACE_MS: String(GRACE) },
  stdio: 'ignore',
});
let srvExited = false;
srv.on('exit', () => { srvExited = true; });

try {
  await sleep(1200);
  if (srvExited) throw new Error(`server did not start (port ${PORT} busy?)`);

  // A: abrupt drop + resume
  {
    const sid = id('A');
    const pres = await client({ type: 'create-session', sessionId: sid });
    const stu = await client({ type: 'join-review', sessionId: sid });
    pres.send(JSON.stringify({ type: 'page-image', pageNum: 1, dataUrl: 'x' }));
    await sleep(200);
    pres.terminate();                       // network drop (code 1006)
    await sleep(500);
    check('A: student still connected right after the drop', !closed(stu));
    const late = await client({ type: 'join-review', sessionId: sid });
    check('A: a student can join during the grace window', !closed(late) && pages(late).includes(1));
    const pres2 = await client({ type: 'resume-session', sessionId: sid });
    pres2.send(JSON.stringify({ type: 'page-image', pageNum: 2, dataUrl: 'x' }));
    await sleep(GRACE + 500);
    check('A: after resuming, students get new slides and are not kicked',
      !closed(stu) && pages(stu).includes(2) && pages(late).includes(2));
    const resumed = pres2.msgs.find((m) => m.type === 'session-created');
    check('A: resume reports how many students are connected', resumed && resumed.reviewCount === 2);
    [pres2, stu, late].forEach((w) => w.close(1000));
  }

  // B: half-open drop
  {
    const sid = id('B');
    const old = await client({ type: 'create-session', sessionId: sid });
    const stu = await client({ type: 'join-review', sessionId: sid });
    const pres2 = await client({ type: 'resume-session', sessionId: sid });
    old.terminate();                        // the stale socket dies late
    await sleep(GRACE + 500);
    pres2.send(JSON.stringify({ type: 'page-image', pageNum: 3, dataUrl: 'x' }));
    await sleep(200);
    const late = await client({ type: 'join-review', sessionId: sid });
    check('B: stale socket closing does not destroy the resumed session',
      !closed(stu) && pages(stu).includes(3) && !closed(late) && pages(late).includes(3));
    [pres2, stu, late].forEach((w) => w.close(1000));
  }

  // C: drop without resume
  {
    const sid = id('C');
    const pres = await client({ type: 'create-session', sessionId: sid });
    const stu = await client({ type: 'join-review', sessionId: sid });
    pres.terminate();
    await sleep(GRACE + 500);
    check('C: session closes after the grace window if the presenter never returns', closed(stu));
  }

  // D: intentional end
  {
    const sid = id('D');
    const pres = await client({ type: 'create-session', sessionId: sid });
    const stu = await client({ type: 'join-review', sessionId: sid });
    pres.close(1000, 'presenter-ended');
    await sleep(400);
    check('D: an intentional end closes the session immediately', closed(stu));
  }
} catch (e) {
  console.log('ERROR', e.message);
  results.push(false);
} finally {
  srv.kill();
}

process.exit(results.length && results.every(Boolean) ? 0 : 1);
