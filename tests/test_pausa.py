"""Regression test: Slide Review's Pause must never leak withheld slides.

Scenarios (fix in commit ae98b49):
  A. Pause, show slide 5, go back, resume, then hide/show the Review QR
     -> slide 5 must NOT reach students.
  B. Show slide 5 again with Review unpaused -> now it must arrive.
  C. Same as A, but the presenter's WebSocket drops (real server restart)
     -> the resync after reconnecting must NOT leak slide 6.
  D. Slides shown (unpaused) while the server is down must arrive after
     the presenter reconnects (guards against over-withholding).

Requirements: Node deps installed, `npm run build` done (the server serves
dist/), Python Playwright and Google Chrome.
Run from anywhere:  python3 tests/test_pausa.py
Starts its own server on $TEST_PORT (default 8091); exits 1 on failure.
"""
import json, os, subprocess, sys, time
from pathlib import Path
from playwright.sync_api import sync_playwright

REPO = Path(__file__).resolve().parents[1]
PORT = os.environ.get("TEST_PORT", "8091")
BASE = f"http://127.0.0.1:{PORT}"
PDF = str(REPO / "tests" / "fixtures" / "clase_demo.pdf")


def start_server():
    p = subprocess.Popen(["node", "server.js"], cwd=REPO, env={**os.environ, "PORT": PORT},
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(1.2)
    assert p.poll() is None, f"server did not start (port {PORT} busy?)"
    return p


got, results = set(), []


def check(name, cond):
    results.append(cond)
    print("PASS" if cond else "FAIL", name, sorted(got))


srv = start_server()
try:
    with sync_playwright() as p:
        browser = p.chromium.launch(channel="chrome", headless=True)
        pres = browser.new_context().new_page()
        pres.goto(BASE + "/index.html")
        pres.set_input_files("#pdf-input", PDF)
        pres.wait_for_timeout(2500)

        def key(k, n=1):
            for _ in range(n):
                pres.keyboard.press(k)
                pres.wait_for_timeout(800)

        def open_review_modal():
            # Clicking Review while active turns it off, so we may need two clicks.
            for _ in range(2):
                if pres.query_selector("#review-modal"):
                    return
                pres.click("#review-btn")
                pres.wait_for_timeout(400)
            pres.wait_for_selector("#review-modal")

        def toggle_pause_and_close():
            open_review_modal()
            pres.click("#review-pause-btn")
            pres.click("#review-modal .modal-close-x")
            pres.wait_for_timeout(400)

        pres.click("#review-btn")
        pres.wait_for_selector("#review-modal")
        url = pres.inner_text("#review-modal .remote-url-text").strip()
        pres.click("#review-modal .modal-close-x")

        phone = browser.new_context().new_page()
        phone.on("websocket", lambda ws: ws.on("framereceived", lambda pl:
                 got.add(json.loads(pl)["pageNum"]) if pl.startswith('{"type":"page-image"') else None))
        phone.goto(url)
        phone.wait_for_timeout(1500)

        # A: pause on 4, show 5, back to 4, resume, hide + show QR
        key("ArrowRight", 3)
        toggle_pause_and_close()
        key("ArrowRight"); key("ArrowLeft")
        toggle_pause_and_close()
        pres.click("#review-btn"); pres.wait_for_timeout(400)   # hide QR
        pres.click("#review-btn"); pres.wait_for_timeout(1500)  # show QR -> resync
        check("A: hide/show QR after a pause does not leak slide 5", 5 not in got)

        # B: show 5 unpaused
        key("ArrowRight"); pres.wait_for_timeout(1200)
        check("B: slide 5 arrives once shown unpaused", 5 in got)

        # C: pause on 5, show 6, back to 5, resume, presenter reconnects
        toggle_pause_and_close()
        key("ArrowRight"); key("ArrowLeft")
        toggle_pause_and_close()
        srv.terminate(); srv.wait(); time.sleep(1)
        srv = start_server(); pres.wait_for_timeout(9000)
        check("C: presenter reconnect does not leak slide 6", 6 not in got)

        # D: server down, show 6 and 7 unpaused, server back up
        srv.terminate(); srv.wait(); pres.wait_for_timeout(1500)
        key("ArrowRight", 2)
        srv = start_server(); pres.wait_for_timeout(9000)
        check("D: slides missed during a drop arrive after reconnect", {6, 7} <= got)

        browser.close()
finally:
    srv.terminate()

sys.exit(0 if results and all(results) else 1)
