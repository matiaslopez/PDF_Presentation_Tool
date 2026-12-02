"""Saca los screenshots de la herramienta funcionando (img/).

Uso, desde la raíz del repo:
    npm run build && PORT=8090 node server.js        # en otra terminal
    python3 Doc/talks/slide-review/screenshots.py [puerto]

Para no mostrar direcciones reales, Chrome resuelve el dominio ficticio
presentaciones.example (reservado, RFC 2606) al server local: las URLs y los
QR de las capturas apuntan a http://presentaciones.example/...
"""
import sys, pathlib
from PIL import Image
from playwright.sync_api import sync_playwright

PORT = sys.argv[1] if len(sys.argv) > 1 else "8090"
HOST = "presentaciones.example"
BASE = f"http://{HOST}"
HERE = pathlib.Path(__file__).resolve().parent
REPO = HERE.parents[2]
OUT = HERE / "img"
OUT.mkdir(exist_ok=True)
PDF = str(REPO / "tests" / "fixtures" / "clase_demo.pdf")
CHROME_ARGS = [
    f"--host-resolver-rules=MAP {HOST} 127.0.0.1:{PORT}",
    # El portapapeles exige contexto seguro; en producción hay HTTPS.
    f"--unsafely-treat-insecure-origin-as-secure={BASE}",
]
PHONE = dict(viewport={"width": 390, "height": 760}, device_scale_factor=2,
             is_mobile=True, has_touch=True)


def shot(page, name, wait=900, **kw):
    page.wait_for_timeout(wait)
    page.screenshot(path=str(OUT / f"{name}.png"), **kw)
    print("saved", name)


def key(page, k, n=1):
    for _ in range(n):
        page.keyboard.press(k)
        page.wait_for_timeout(600)


def close_modal(pres, sel):
    pres.click(f"{sel} .modal-close-x")
    pres.wait_for_timeout(300)


with sync_playwright() as p:
    browser = p.chromium.launch(channel="chrome", headless=True, args=CHROME_ARGS)
    desk = browser.new_context(viewport={"width": 1440, "height": 860}, device_scale_factor=1.5)
    pres = desk.new_page()
    pres.goto(f"{BASE}/index.html")
    shot(pres, "01_landing", wait=1500)

    pres.set_input_files("#pdf-input", PDF)
    pres.wait_for_timeout(2500)

    with desk.expect_page() as pop:
        pres.click("#start-presentation-btn")
    aud = pop.value
    aud.set_viewport_size({"width": 1280, "height": 720})
    aud.wait_for_timeout(2000)
    shot(aud, "03_audience")

    # ---- Slide Review: turn on at the start of class ----
    pres.click("#review-btn")
    pres.wait_for_selector("#review-modal")
    review_url = pres.inner_text("#review-modal .remote-url-text").strip()
    shot(aud, "06_audience_review_qr")

    phone = browser.new_context(**PHONE).new_page()
    phone.goto(review_url)
    phone.wait_for_selector("#review-view", state="visible")
    shot(pres, "05_review_modal", wait=1500)

    close_modal(pres, "#review-modal")
    pres.click("#review-btn")               # hide QR from audience (phones stay)
    pres.wait_for_timeout(500)
    pres.click("#notes-collapse")          # mostrar las notas del orador
    shot(phone, "07_phone_follow_s1", wait=1800)
    shot(pres, "02_presenter")

    key(pres, "ArrowRight", 2)              # slide 3
    shot(phone, "08_phone_follow_s3", wait=1500)
    shot(pres, "09_presenter_badge", clip={"x": 0, "y": 790, "width": 1440, "height": 70})

    key(pres, "ArrowRight", 1)              # slide 4: ejercicio
    phone.click("#mode-browse-btn")
    shot(phone, "10_phone_browse_s4", wait=1500)

    key(pres, "ArrowLeft", 2)               # back to slide 2
    shot(phone, "11_phone_browse_after_back", wait=1200)
    shot(aud, "11b_audience_back_s2")
    phone.click("#gallery-grid > *:nth-child(3)")
    shot(phone, "12_phone_lightbox")
    phone.click("#lightbox-close")

    # ---- Pause before the solution ----
    key(pres, "ArrowRight", 2)              # slide 4
    pres.click("#review-btn")               # Review modal again
    pres.wait_for_selector("#review-modal")
    pres.click("#review-pause-btn")
    shot(pres, "13_review_paused_modal")
    close_modal(pres, "#review-modal")
    pres.click("#review-btn")
    key(pres, "ArrowRight", 1)              # slide 5: solución (paused)
    shot(phone, "14_phone_browse_paused", wait=1500)
    shot(aud, "15_audience_solution")

    # ---- Other platform features ----
    pres.click("#qa-btn")
    shot(aud, "20_audience_qa_qr", wait=1200)
    qa_url = aud.inner_text("#qa-overlay-url").strip() or None
    if qa_url:
        qphone = browser.new_context(**PHONE).new_page()
        qphone.goto(qa_url)
        qphone.wait_for_selector("#qa-textarea", state="visible")
        qphone.fill("#qa-textarea", "¿Por qué en el ejercicio 2 conviene usar el complemento?")
        shot(qphone, "24_phone_qa")
        qphone.click("#btn-submit")
        pres.wait_for_timeout(1500)
    pres.click("#qa-close-btn")
    pres.click("#qa-btn")                   # hide Q&A QR
    pres.wait_for_timeout(500)

    pres.click("#break-btn")
    pres.wait_for_selector("#break-modal")
    pres.click(".break-preset-btn[data-minutes='10']")
    pres.click("#break-start-confirm")
    shot(aud, "22_audience_break", wait=2500)
    pres.click("#break-btn")                # stop break
    pres.wait_for_timeout(500)

    pres.click("#remote-btn")
    pres.wait_for_selector("#remote-modal")
    remote_url = pres.inner_text("#remote-modal .remote-url-text").strip()
    rphone = browser.new_context(**PHONE).new_page()
    rphone.goto(remote_url)
    shot(rphone, "23_phone_remote", wait=2000)

    # ---- Slide Review desde la compu (copiar y pegar en Word, etc.) ----
    pc_ctx = browser.new_context(viewport={"width": 1280, "height": 760}, device_scale_factor=1.5,
                                 permissions=["clipboard-read", "clipboard-write"])
    pc = pc_ctx.new_page()
    pc.goto(review_url)
    pc.wait_for_selector("#review-view", state="visible")
    pc.wait_for_timeout(2000)
    pc.click("#mode-browse-btn")
    shot(pc, "30_pc_browse", wait=1200)
    pc.click("#gallery-grid > *:nth-child(3)")
    pc.wait_for_timeout(800)
    pc.click("#lightbox-copy-btn")
    shot(pc, "31_pc_lightbox_copied", wait=500)

    browser.close()

# Recorte de la galería de la compu (la parte de abajo está vacía)
full = OUT / "30_pc_browse.png"
im = Image.open(full)
im.crop((int(im.width * 0.1), 0, int(im.width * 0.9), int(im.height * 0.3))).save(OUT / "30_pc_browse_crop.png")
full.unlink()
