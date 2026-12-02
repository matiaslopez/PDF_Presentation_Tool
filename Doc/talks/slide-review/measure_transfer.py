"""Mide cuántos bytes manda Slide Review por WebSocket.

Uso, desde la raíz del repo (con el server corriendo:  PORT=8090 node server.js):
    python3 Doc/talks/slide-review/measure_transfer.py http://127.0.0.1:8090 \
        tests/fixtures/clase_demo.pdf [otro.pdf ...]

Para cada PDF: activa Review en la slide 1, conecta un "celular", recorre todas
las slides y suma el tamaño de los mensajes page-image recibidos. Después
conecta un segundo celular al final (debe recibir todo el historial), mide cuánto
le vuelve a llegar al primero (debería ser 0) y recarga el primero (gracias a la
caché local, debería recibir 0).
"""
import sys, json, pathlib
from playwright.sync_api import sync_playwright

BASE = sys.argv[1]
DECKS = sys.argv[2:]


def attach_counter(page):
    stats = {"images": 0, "image_bytes": 0, "other_bytes": 0, "pages": {}}

    def on_ws(ws):
        def on_frame(payload):
            size = len(payload.encode() if isinstance(payload, str) else payload)
            try:
                msg = json.loads(payload)
            except Exception:
                msg = {}
            if msg.get("type") == "page-image":
                stats["images"] += 1
                stats["image_bytes"] += size
                stats["pages"][msg["pageNum"]] = size
            else:
                stats["other_bytes"] += size
        ws.on("framereceived", on_frame)
    page.on("websocket", on_ws)
    return stats


with sync_playwright() as p:
    browser = p.chromium.launch(channel="chrome", headless=True)
    for deck in DECKS:
        desk = browser.new_context(viewport={"width": 1440, "height": 860})
        pres = desk.new_page()
        pres.goto(f"{BASE}/index.html")
        pres.set_input_files("#pdf-input", str(pathlib.Path(deck).resolve()))
        pres.wait_for_timeout(2500)

        pres.click("#review-btn")
        pres.wait_for_selector("#review-modal")
        url = pres.inner_text("#review-modal .remote-url-text").strip()
        pres.click("#review-modal .modal-close-x")

        phone = browser.new_context().new_page()
        st = attach_counter(phone)
        phone.goto(url)
        phone.wait_for_selector("#review-view", state="visible")
        pres.wait_for_timeout(1500)

        for _ in range(200):
            before = st["images"]
            pres.keyboard.press("ArrowRight")
            pres.wait_for_timeout(700)
            if st["images"] == before:
                pres.wait_for_timeout(1200)
                if st["images"] == before:
                    break
        n = len(st["pages"])
        avg = st["image_bytes"] / max(n, 1)
        print(f"\n== {pathlib.Path(deck).name}: {n} slides recibidas")
        print(f"   total page-image: {st['image_bytes']/1e6:.2f} MB  (promedio {avg/1e3:.0f} KB/slide, "
              f"min {min(st['pages'].values())/1e3:.0f} KB, max {max(st['pages'].values())/1e3:.0f} KB)")
        print(f"   otros mensajes: {st['other_bytes']/1e3:.1f} KB")

        # Second phone joins late: how much does phone 1 receive again?
        before = st["image_bytes"]
        phone2 = browser.new_context().new_page()
        st2 = attach_counter(phone2)
        phone2.goto(url)
        phone2.wait_for_selector("#review-view", state="visible")
        phone2.wait_for_timeout(3000)
        print(f"   celular nuevo recibe: {st2['image_bytes']/1e6:.2f} MB; "
              f"el celular ya conectado vuelve a recibir: {(st['image_bytes']-before)/1e6:.2f} MB")
        # Reload phone 1: it should only get what it lacks (localStorage cache)
        before = st["image_bytes"]
        phone.reload()
        phone.wait_for_selector("#review-view", state="visible")
        phone.wait_for_timeout(3000)
        print(f"   celular que recarga la página vuelve a recibir: {(st['image_bytes']-before)/1e6:.2f} MB")
        desk.close(); phone.context.close(); phone2.context.close()
    browser.close()
