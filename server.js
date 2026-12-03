/**
 * server.js — Node.js Server
 *
 * Serves static files from ./data/ and provides a WebSocket relay
 * for the phone remote control feature.
 * Also exposes GET /api/qr?url=<encoded> to generate QR code PNGs.
 * Includes a visit counter stored in /connections.txt.
 */

const express = require('express');
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const QRCode = require('qrcode');
const path = require('path');
const fs = require('fs');

const PORT = process.env.PORT || 80;

const app = express();

// Health check for the hosting platform — registered before the auth gate
// so it always answers 200, even when the presenter pages require login.
app.get('/healthz', (req, res) => res.status(200).send('ok'));

/* ------------------------------------------------------------------ */
/*  Presenter gate (Basic Auth)                                        */
/*                                                                     */
/*  Only the pages that let someone START a presentation (load a PDF   */
/*  and create a session) are gated — the audience-facing pages        */
/*  (review/remote/qa) and their assets stay open, since students      */
/*  reach those via QR code with no login of their own.                */
/* ------------------------------------------------------------------ */

const PRESENTER_USER = process.env.PRESENTER_USER;
const PRESENTER_PASS = process.env.PRESENTER_PASS;
const PRESENTER_GATED_PATHS = new Set(['/', '/index.html', '/presentation.html']);

if (!PRESENTER_USER || !PRESENTER_PASS) {
  console.warn('[server] PRESENTER_USER/PRESENTER_PASS not set — the presenter pages are PUBLIC. Set both env vars to require login.');
}

function safeEqual(a, b) {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

app.use((req, res, next) => {
  if (!PRESENTER_USER || !PRESENTER_PASS) return next();
  if (!PRESENTER_GATED_PATHS.has(req.path)) return next();

  const header = req.headers.authorization || '';
  const [scheme, encoded] = header.split(' ');

  if (scheme === 'Basic' && encoded) {
    const [user, pass] = Buffer.from(encoded, 'base64').toString('utf-8').split(':');
    if (user && pass && safeEqual(user, PRESENTER_USER) && safeEqual(pass, PRESENTER_PASS)) {
      return next();
    }
  }

  res.set('WWW-Authenticate', 'Basic realm="Presenter"');
  res.status(401).send('Authentication required');
});

/* ------------------------------------------------------------------ */
/*  Gestione Contatore Visite (/connections.txt)                       */
/* ------------------------------------------------------------------ */

const CONNECTIONS_FILE = path.join(__dirname, 'connectionsCounter.txt');
let totalConnections = 0;

// 1. On server start, read the file to retrieve the saved value
try {
  if (fs.existsSync(CONNECTIONS_FILE)) {
    const data = fs.readFileSync(CONNECTIONS_FILE, 'utf-8');
    totalConnections = parseInt(data.trim(), 10) || 0;
    console.log(`[server] Visit counter restored to: ${totalConnections}`);
  } else {
    // If the file does not exist, create it initialized to 0
    fs.writeFileSync(CONNECTIONS_FILE, '0', 'utf-8');
    console.log(`[server] File connections.txt created initialized to 0`);
  }
} catch (err) {
  console.error('[server] Error reading/writing file connections.txt:', err);
}

// 2. Middleware to increment the counter for user visits
app.use((req, res, next) => {
  if (req.path === '/' || req.path.endsWith('.html')) {
    // Simple cookie parsing
    const cookies = req.headers.cookie
      ? Object.fromEntries(req.headers.cookie.split('; ').map(c => c.split('=')))
      : {};

    if (!cookies.pdf_presenter_visited) {
      totalConnections++;

      // Set a persistent cookie for 1 year
      res.setHeader('Set-Cookie', 'pdf_presenter_visited=true; Max-Age=86400; Path=/; HttpOnly; SameSite=Lax');

      // Async writing to avoid blocking requests
      fs.writeFile(CONNECTIONS_FILE, totalConnections.toString(), (err) => {
        if (err) console.error('[server] Error writing to connections.txt:', err);
      });

      console.log(`[server] New unique visit! Total: ${totalConnections} (${req.path})`);
    }
  }
  next();
});

/* ------------------------------------------------------------------ */
/*  Express — static files                                             */
/* ------------------------------------------------------------------ */

// HTML files: always revalidate (network-first strategy support)
app.use((req, res, next) => {
  if (req.path === '/' || req.path.endsWith('.html')) {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }
  next();
});

app.use(express.static(path.join(__dirname, 'dist')));

/* ---- QR code endpoint ---- */

app.get('/api/qr', async (req, res) => {
  const url = req.query.url;
  if (!url) return res.status(400).send('Missing url parameter');

  try {
    const buffer = await QRCode.toBuffer(url, {
      width: 300,
      margin: 2,
      color: { dark: '#e6edf3', light: '#0d1117' },
    });
    res.set('Content-Type', 'image/png');
    res.set('Cache-Control', 'no-store');
    res.send(buffer);
  } catch (err) {
    console.error('[server] QR generation error:', err);
    res.status(500).send('QR generation failed');
  }
});

/* ------------------------------------------------------------------ */
/*  HTTP server                                                        */
/* ------------------------------------------------------------------ */

const server = http.createServer(app);

/* ------------------------------------------------------------------ */
/*  WebSocket — remote control relay                                   */
/* ------------------------------------------------------------------ */

const wss = new WebSocketServer({ server, path: '/ws' });

/**
 * Sessions map: sessionId → {
 *   presenter: WebSocket, remotes: Set<WebSocket>, qaClients: Set<WebSocket>,
 *   reviewClients: Set<WebSocket>,
 *   reviewPageCache: Map<pageNum, dataUrl>  (backlog for late-joining review clients),
 *   reviewCurrentPage: number | null
 * }
 */
const sessions = new Map();

// How long a session survives after the presenter's socket drops
// unexpectedly (Wi-Fi blip, laptop sleep). Within this window the presenter
// can resume-session and students are never kicked out. An intentional end
// (presenter closes with code 1000) destroys the session immediately.
const PRESENTER_GRACE_MS = Number(process.env.PRESENTER_GRACE_MS) || 60000;

function destroySession(sessionId, session) {
  clearTimeout(session.graceTimer);
  const closedMsg = JSON.stringify({ type: 'session-closed' });
  [session.remotes, session.qaClients, session.reviewClients].forEach((set) => {
    set.forEach((r) => {
      try { r.send(closedMsg); r.close(1000, 'presenter-left'); } catch (_) {}
    });
  });
  if (sessions.get(sessionId) === session) sessions.delete(sessionId);
  console.log(`[ws] Session destroyed: ${sessionId}`);
}

// Send to the presenter only if it is currently connected (it may be inside
// the grace window after a drop).
function sendToPresenter(session, payload) {
  if (session.presenter && session.presenter.readyState === 1) {
    session.presenter.send(JSON.stringify(payload));
  }
}

wss.on('connection', (ws) => {
  let role = null;       // 'presenter' | 'remote' | 'qa-audience' | 'review-audience'
  let sessionId = null;

  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch (_) {
      return;
    }

    switch (msg.type) {

      /* ---- Presenter creates a session ---- */
      case 'create-session': {
        sessionId = msg.sessionId;
        role = 'presenter';

        // Clean up existing session with same ID
        if (sessions.has(sessionId)) {
          const old = sessions.get(sessionId);
          clearTimeout(old.graceTimer);
          old.remotes.forEach((r) => {
            try { r.close(1000, 'session-reset'); } catch (_) {}
          });
          if (old.qaClients) {
            old.qaClients.forEach((r) => {
              try { r.close(1000, 'session-reset'); } catch (_) {}
            });
          }
          if (old.reviewClients) {
            old.reviewClients.forEach((r) => {
              try { r.close(1000, 'session-reset'); } catch (_) {}
            });
          }
        }

        sessions.set(sessionId, {
          presenter: ws,
          remotes: new Set(),
          qaClients: new Set(),
          reviewClients: new Set(),
          reviewPageCache: new Map(),
          reviewCurrentPage: null,
        });
        ws.send(JSON.stringify({ type: 'session-created', sessionId }));
        console.log(`[ws] Session created: ${sessionId}`);
        break;
      }

      /* ---- Presenter re-attaches after an unexpected disconnect ---- */
      /* Unlike create-session, this does NOT reset remotes/qaClients/     */
      /* reviewClients/reviewPageCache — a brief network drop shouldn't    */
      /* kick out students who are already connected.                     */
      case 'resume-session': {
        sessionId = msg.sessionId;
        role = 'presenter';

        let existing = sessions.get(sessionId);
        if (existing) {
          clearTimeout(existing.graceTimer);
          existing.graceTimer = null;
          existing.presenter = ws;
        } else {
          // Session is gone (e.g. server restarted) — nothing to resume,
          // start fresh so the presenter isn't stuck.
          sessions.set(sessionId, {
            presenter: ws,
            remotes: new Set(),
            qaClients: new Set(),
            reviewClients: new Set(),
            reviewPageCache: new Map(),
            reviewCurrentPage: null,
          });
        }

        existing = sessions.get(sessionId);
        // Counts let the presenter UI restore its "N connected" badges.
        ws.send(JSON.stringify({
          type: 'session-created',
          sessionId,
          remoteCount: existing.remotes.size,
          reviewCount: existing.reviewClients.size,
        }));
        console.log(`[ws] Presenter resumed session ${sessionId}`);
        break;
      }

      /* ---- Phone joins a session ---- */
      case 'join-session': {
        sessionId = msg.sessionId;
        role = 'remote';

        const session = sessions.get(sessionId);
        if (!session) {
          ws.send(JSON.stringify({ type: 'error', message: 'Session not found' }));
          ws.close(4004, 'session-not-found');
          return;
        }

        session.remotes.add(ws);
        ws.send(JSON.stringify({ type: 'session-joined', sessionId }));

        // Notify presenter
        sendToPresenter(session, {
          type: 'remote-joined',
          remoteCount: session.remotes.size,
        });

        console.log(`[ws] Remote joined session ${sessionId} (${session.remotes.size} remotes)`);
        break;
      }

      /* ---- Q&A audience joins a session ---- */
      case 'join-qa': {
        sessionId = msg.sessionId;
        role = 'qa-audience';

        const qaSession = sessions.get(sessionId);
        if (!qaSession) {
          ws.send(JSON.stringify({ type: 'error', message: 'Session not found' }));
          ws.close(4004, 'session-not-found');
          return;
        }

        qaSession.qaClients.add(ws);
        ws.send(JSON.stringify({ type: 'qa-joined', sessionId }));
        console.log(`[ws] Q&A audience joined session ${sessionId} (${qaSession.qaClients.size} qa clients)`);
        break;
      }

      /* ---- Phone joins the slide-review session ---- */
      case 'join-review': {
        sessionId = msg.sessionId;
        role = 'review-audience';

        const reviewSession = sessions.get(sessionId);
        if (!reviewSession) {
          ws.send(JSON.stringify({ type: 'error', message: 'Session not found' }));
          ws.close(4004, 'session-not-found');
          return;
        }

        reviewSession.reviewClients.add(ws);
        ws.send(JSON.stringify({ type: 'review-joined', sessionId }));

        // Catch this client up on the backlog directly — never re-broadcast
        // it to clients who are already caught up (that's what previously
        // caused bandwidth to blow up as more students joined). The client
        // tells us (via havePages) which pages it already cached locally
        // — e.g. across a reconnect or page reload — so we only resend
        // what's actually missing instead of the whole backlog every time.
        const havePages = new Set(Array.isArray(msg.havePages) ? msg.havePages : []);
        reviewSession.reviewPageCache.forEach((dataUrl, pageNum) => {
          if (havePages.has(pageNum)) return;
          if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'page-image', pageNum, dataUrl }));
        });
        if (reviewSession.reviewCurrentPage !== null && ws.readyState === 1) {
          ws.send(JSON.stringify({ type: 'current-page', pageNum: reviewSession.reviewCurrentPage }));
        }

        sendToPresenter(reviewSession, {
          type: 'review-client-joined',
          reviewCount: reviewSession.reviewClients.size,
        });

        console.log(`[ws] Review audience joined session ${sessionId} (${reviewSession.reviewClients.size} review clients)`);
        break;
      }

      /* ---- Presenter pushes a rendered slide image to review clients ---- */
      case 'page-image': {
        if (role !== 'presenter' || !sessionId) return;
        const reviewS = sessions.get(sessionId);
        if (!reviewS || reviewS.presenter !== ws) return;

        reviewS.reviewPageCache.set(msg.pageNum, msg.dataUrl);

        const image = JSON.stringify({
          type: 'page-image',
          pageNum: msg.pageNum,
          dataUrl: msg.dataUrl,
        });

        reviewS.reviewClients.forEach((r) => {
          if (r.readyState === 1) r.send(image);
        });
        break;
      }

      /* ---- Presenter tells review clients which slide is live right now ---- */
      case 'current-page': {
        if (role !== 'presenter' || !sessionId) return;
        const curS = sessions.get(sessionId);
        if (!curS || curS.presenter !== ws) return;

        curS.reviewCurrentPage = msg.pageNum;

        const pointer = JSON.stringify({
          type: 'current-page',
          pageNum: msg.pageNum,
        });

        curS.reviewClients.forEach((r) => {
          if (r.readyState === 1) r.send(pointer);
        });
        break;
      }

      /* ---- Presenter loaded a new file: review clients must drop their cache ---- */
      case 'deck-reset': {
        if (role !== 'presenter' || !sessionId) return;
        const resetS = sessions.get(sessionId);
        if (!resetS || resetS.presenter !== ws) return;

        resetS.reviewPageCache.clear();
        resetS.reviewCurrentPage = null;

        const resetMsg = JSON.stringify({ type: 'deck-reset' });
        resetS.reviewClients.forEach((r) => {
          if (r.readyState === 1) r.send(resetMsg);
        });
        break;
      }

      /* ---- Q&A audience submits a question ---- */
      case 'qa-submit': {
        if (role !== 'qa-audience' || !sessionId) return;
        const qaS = sessions.get(sessionId);
        if (qaS && qaS.presenter && qaS.presenter.readyState === 1) {
          qaS.presenter.send(JSON.stringify({
            type: 'qa-question',
            text: String(msg.text || '').slice(0, 500),
            timestamp: Date.now(),
          }));
        }
        break;
      }

      /* ---- Phone sends a command (next/prev) ---- */
      case 'remote-command': {
        if (role !== 'remote' || !sessionId) return;
        const session = sessions.get(sessionId);
        if (session && session.presenter && session.presenter.readyState === 1) {
          session.presenter.send(JSON.stringify({
            type: 'remote-command',
            command: msg.command,
          }));
        }
        break;
      }

      /* ---- Presenter pushes state to all remotes ---- */
      case 'state-update': {
        if (role !== 'presenter' || !sessionId) return;
        const session = sessions.get(sessionId);
        if (!session || session.presenter !== ws) return;

        const update = JSON.stringify({
          type: 'state-update',
          currentPage: msg.currentPage,
          totalPages: msg.totalPages,
        });

        session.remotes.forEach((r) => {
          if (r.readyState === 1) r.send(update);
        });
        break;
      }
    }
  });

  ws.on('close', (code) => {
    if (!sessionId) return;
    const session = sessions.get(sessionId);
    if (!session) return;

    if (role === 'presenter') {
      // A stale socket (the presenter already resumed on a new one) closing
      // late must not touch the live session.
      if (session.presenter !== ws) return;

      if (code === 1000) {
        // Presenter ended the session on purpose.
        destroySession(sessionId, session);
        return;
      }

      // Unexpected drop: keep students connected and wait for resume-session.
      clearTimeout(session.graceTimer);
      session.graceTimer = setTimeout(() => {
        if (sessions.get(sessionId) === session && session.presenter === ws) {
          destroySession(sessionId, session);
        }
      }, PRESENTER_GRACE_MS);
      console.log(`[ws] Presenter dropped from ${sessionId} (code ${code}); waiting ${PRESENTER_GRACE_MS / 1000}s for it to resume`);
    } else if (role === 'remote') {
      session.remotes.delete(ws);
      // Notify presenter of updated count
      if (session.presenter && session.presenter.readyState === 1) {
        session.presenter.send(JSON.stringify({
          type: 'remote-left',
          remoteCount: session.remotes.size,
        }));
      }
      console.log(`[ws] Remote left session ${sessionId} (${session.remotes.size} remotes)`);
    } else if (role === 'qa-audience') {
      session.qaClients.delete(ws);
      console.log(`[ws] Q&A audience left session ${sessionId} (${session.qaClients.size} qa clients)`);
    } else if (role === 'review-audience') {
      session.reviewClients.delete(ws);
      if (session.presenter && session.presenter.readyState === 1) {
        session.presenter.send(JSON.stringify({
          type: 'review-client-left',
          reviewCount: session.reviewClients.size,
        }));
      }
      console.log(`[ws] Review audience left session ${sessionId} (${session.reviewClients.size} review clients)`);
    }
  });
});

/* ---- Heartbeat: detect dead connections ---- */

const heartbeat = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
}, 30000);

wss.on('close', () => clearInterval(heartbeat));

/* ------------------------------------------------------------------ */
/*  Start                                                              */
/* ------------------------------------------------------------------ */

server.listen(PORT, () => {
  console.log(`[server] PDF Presentation Tool running on port ${PORT}`);
});