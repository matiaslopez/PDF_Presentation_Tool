# Integrations and Auxiliary Features

The PDF Presentation Tool incorporates several advanced integrations to enhance the presenter's workflow and the audience's experience. These features reside in dedicated modules within the `data/js/` directory and handle complex interactions like real-time remote control, webcam embedding, multi-monitor management, and session timing.

## 1. Phone Remote Control (`remoteManager.js`)

The `remoteManager.js` module is the client-side counterpart to the Node.js WebSocket server. It allows a presenter to use their smartphone as a clicker to navigate slides.

### 1.1. Module Purpose and Architecture

This module manages a WebSocket connection to the backend server. It operates as a stateful client, handling connection establishment, automatic reconnection with exponential backoff, session ID generation, and message routing.

### 1.2. Key Functionality

*   **Initialization (`init`):**
    *   Generates a cryptographically strong, random 64-character hexadecimal string to serve as the unique `sessionId`.
    *   Constructs the full URL for the remote control interface (`remote.html?session=...`) and requests a QR code from the server's `/api/qr` endpoint.
    *   Initiates the WebSocket connection (`connectWS()`).
*   **Connection Management (`connectWS`):**
    *   Establishes a `WebSocket` object pointing to the server's `/ws` endpoint.
    *   Upon a successful `open` event, it immediately sends a `create-session` message containing the generated `sessionId`.
    *   Implements an `onclose` handler that attempts to reconnect automatically if the connection is lost unexpectedly, using a backoff strategy (delay increases with each failed attempt up to a maximum number of retries).
*   **Message Handling (`onmessage`):**
    *   Parses incoming JSON messages from the server.
    *   `remote-joined` / `remote-left`: Updates the internal `remoteCount` and triggers any registered status change listeners (updating the UI button).
    *   `remote-command`: Extracts the command payload (e.g., 'next', 'prev') and invokes the registered command listener, which in turn calls `navigateTo()` in `slides.js`.
    *   `qa-question`: Extracts the text and timestamp of an audience question and passes it to the registered Q&A listener for display in the presenter's UI.
*   **State Broadcasting (`sendStateUpdate`):**
    *   A public method called whenever the presenter changes slides. It sends a `state-update` message to the server containing the `currentPage` and `totalPages`. The server relays this to all connected phone remotes, ensuring their displays remain synchronized with the main presentation.

## 1.1. Slide Review

Slide Review reuses the same `sessionId`/WebSocket session as the Phone Remote and Q&A features, adding a third relayed role (`review-audience`, held server-side in `session.reviewClients` alongside `remotes` and `qaClients`), and a phone-side page at `data/review.html`.

Because the PDF is loaded client-side only and never uploaded to the server (see `pdfRenderer.js`), the audience cannot be handed the file itself and trusted to respect a page limit -- that would be trivially bypassable via devtools. Instead, each slide is sent as an image only once it has actually been shown, so a phone structurally cannot display a slide it was never sent.

*   **Capture (presenter side, `slides.js`):** every time the current PDF page is rendered, `captureReviewPage()` also renders it into a detached canvas (reusing `renderPage()`'s clip logic, so Beamer/Google-Docs speaker notes are never included) and encodes it as a downscaled WebP (max 1100px, quality 0.82; browsers that can't encode WebP fall back to PNG). This happens even while Slide Review is off, and is cached in `uiState.reviewImages` (`pageNum -> dataUrl`) -- the "high-water mark" of what the audience may see.
*   **Sending (`sendReviewPage()` -> `remoteManager.sendPageImage()`):** each captured page is sent once (`uiState.reviewSentPages`), only while the presenter's WebSocket is connected and Review is not paused. `current-page` tells phones which slide is live (Follow mode).
*   **Pause:** while `uiState.reviewPaused` is set, pages are still captured but not sent. Pages put on screen while paused are recorded in `uiState.reviewWithheldPages`; they are released only if shown again unpaused. On resume, only the slide currently on screen is shared.
*   **Resync (`syncReviewWithClients()`):** called when Review is turned on (so the slide already on screen is shared immediately) and after the presenter's WebSocket reconnects. It sends every captured page not yet sent -- skipping `reviewWithheldPages`, so a resync never leaks what a pause withheld -- plus the current page.
*   **Relay and cache (`server.js`):** `page-image` and `current-page` are only accepted from the `presenter` role. The server stores them per session (`reviewPageCache`, `reviewCurrentPage`) and broadcasts them to `reviewClients`. `deck-reset` (a new file was loaded) clears the cache and tells phones to clear theirs.
*   **Catch-up for late joiners:** `join-review` carries `havePages`, the pages the phone already has. The server sends **only that client** the cached pages it lacks, plus the current page -- never a broadcast to everyone (that broadcast multiplied bandwidth with every reconnect; see `Doc/talks/complejidad-accidental.tex`).
*   **Audience page (`review.html`):** keeps a `pageNum -> dataUrl` map built only from received `page-image` messages, persisted in `localStorage` per session (`slidereview:<sessionId>`), so a reload or Wi-Fi reconnect re-downloads nothing. Two modes: *Follow Live* (the slide on screen now) and *Browse Freely* (gallery + full-screen swipeable viewer), with download and copy-to-clipboard (re-encoded to PNG; requires HTTPS).
*   **Presenter reconnect (`remoteManager.js`):** after an unexpected drop the presenter reconnects with backoff and sends `resume-session`, which re-attaches to the existing session if the server still has it.

**Presenter drops (`server.js`):** when the presenter's socket closes unexpectedly, the session is kept for `PRESENTER_GRACE_MS` (default 60 s) waiting for `resume-session`; students stay connected and can still join (they get `reviewPageCache`). A close with code 1000 (the presenter ending the session on purpose, `remoteManager.disconnect()`) destroys it immediately. A close from a socket that is no longer `session.presenter` (a stale socket after a half-open drop) is ignored, and such sockets cannot push to the session. On resume the server reports `remoteCount`/`reviewCount` so the presenter UI restores its badges.

**Tests:** `tests/test_pausa.py` (Playwright) checks that Pause never leaks withheld slides, including across a presenter reconnect. `tests/test_presenter_drop.mjs` (raw WebSocket clients) checks that presenter drops don't kick students out.

## 2. Webcam Integration (`webcamManager.js`)

The `webcamManager.js` module allows the presenter to embed a live feed of themselves directly onto the audience's screen, useful for hybrid or recorded presentations.

### 2.1. Module Purpose and Architecture

This module handles the complexities of accessing user media devices and streaming video across browser contexts. Because standard `postMessage` or `BroadcastChannel` APIs cannot serialize and transmit live `MediaStream` objects, this module ingeniously employs a local WebRTC (Web Real-Time Communication) connection.

### 2.2. Key Functionality

*   **Device Enumeration (`getDevices`):**
    *   Uses `navigator.mediaDevices.enumerateDevices()` to retrieve a list of available video input devices (webcams).
*   **Media Acquisition (`startCapture`):**
    *   Uses `navigator.mediaDevices.getUserMedia({ video: { deviceId } })` to request access to a specific camera.
    *   Stores the resulting local `MediaStream`.
*   **WebRTC Signaling (`initWebRTC`):**
    *   This is the core innovation. It creates two `RTCPeerConnection` instances *within the same browser instance*, but logically separated.
    *   One peer connection (the "sender") adds the tracks from the local `MediaStream`.
    *   The other peer connection (the "receiver") is designed to receive these tracks.
    *   The module manages the exchange of ICE candidates and SDP offers/answers between these two local peers via the `BroadcastChannel` (`communication.js`).
*   **Streaming to Audience:**
    *   The audience window, upon receiving the signaling messages, sets up its own `RTCPeerConnection` to receive the remote stream.
    *   Once the connection is established, the audience window assigns the received `MediaStream` to the `srcObject` of the `<video id="webcam-bubble">` element.
*   **Teardown (`stopCapture`):**
    *   Stops all tracks of the local `MediaStream`, closes the `RTCPeerConnection` instances, and signals the audience window to hide the webcam bubble.

## 3. Multi-Monitor Management (`screenManager.js`)

The `screenManager.js` module attempts to automate the placement of the audience window on a secondary display.

### 3.1. Module Purpose and Architecture

This module utilizes the experimental Window Management API (formerly Multi-Screen Window Placement API) to query the physical displays connected to the user's computer.

### 3.2. Key Functionality

*   **Capability Check (`isSupported`):**
    *   Verifies if the browser supports the `getScreenDetails()` method (typically requiring HTTPS and a Chromium-based browser).
*   **Screen Enumeration (`getScreens`):**
    *   Requests permission from the user to access window management features.
    *   If granted, it returns an array of screen detail objects.
*   **Automatic Placement (`openPresentationWindow`):**
    *   When the presenter clicks "Present", this function identifies a screen that is *not* the current primary screen (where the presenter view resides).
    *   If a secondary screen is found, it calculates the necessary coordinates (`left`, `top`) and dimensions (`width`, `height`) to position a new window precisely on that screen.
    *   It uses `window.open(url, name, features)` with the calculated coordinates to spawn the audience window (`presentation.html`).
*   **Fallback:**
    *   If the API is unsupported, denied, or only one screen is detected, it simply calls `window.open()` without specific coordinates. The audience window opens as a standard popup, which the presenter must manually drag to their secondary monitor and maximize.

## 4. Session Timer (`timer.js`)

The `timer.js` module provides a simple stopwatch functionality to help the presenter manage their time.

### 4.1. Module Purpose

It tracks the elapsed time since the presentation started and compares it against an optional target duration, providing visual cues when time is running out.

### 4.2. Key Functionality

*   **State Management:**
    *   Maintains internal variables for `startTime`, `elapsedTime`, `timerInterval`, and `targetDuration` (in minutes).
*   **Control Methods (`start`, `pause`, `reset`):**
    *   `start()`: Records `Date.now()` and initiates a `setInterval` loop that recalculates the elapsed time every 1000ms. It calls a callback function provided during initialization to update the UI.
    *   `pause()`: Clears the interval, stopping the calculation.
    *   `reset()`: Clears the interval and resets all internal counters to zero.
*   **Formatting (`formatElapsed`):**
    *   Converts the raw elapsed milliseconds into a user-friendly `MM:SS` string format.
*   **Target Comparison (`isOverTarget`):**
    *   A boolean method that checks if `targetDuration` is set (> 0) and if the current `elapsedTime` exceeds that duration. This method is used by the presenter UI (`index.js`) to apply a visual "overtime" warning class to the timer display element.