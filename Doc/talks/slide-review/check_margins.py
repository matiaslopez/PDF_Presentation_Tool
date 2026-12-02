"""Detecta texto que se sale del área de texto de las slides (desbordes horizontales).
Uso: python3 check_margins.py deck.pdf [--notes] [--tol PT]
  --notes: PDF Beamer con notas a la derecha (sólo se mira la mitad izquierda).
Beamer deja 1 cm (28.45pt) de margen a cada lado; se avisa si una palabra
lo invade más de --tol puntos (por defecto 3). Se ignora el pie de página."""
import sys, subprocess, re, html
args = sys.argv[1:]
pdf = args[0]; notes = "--notes" in args
tol = float(args[args.index("--tol") + 1]) if "--tol" in args else 3.0
TEXT_MARGIN = 28.45
out = subprocess.run(["pdftotext", "-bbox", pdf, "-"], capture_output=True, text=True).stdout
bad = {}
for n, page in enumerate(re.findall(r"<page (.*?)</page>", out, re.S), 1):
    w = float(re.search(r'width="([\d.]+)"', page).group(1))
    h = float(re.search(r'height="([\d.]+)"', page).group(1))
    if notes: w /= 2
    for xmin, ymin, xmax, word in re.findall(r'<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="[\d.]+">(.*?)</word>', page):
        xmin, ymin, xmax = float(xmin), float(ymin), float(xmax)
        if xmin >= w or ymin > h * 0.93:     # página de notas / pie
            continue
        over = max(xmax - (w - TEXT_MARGIN), (TEXT_MARGIN - xmin) - 18)  # títulos empiezan ~10pt más a la izq.
        if over > tol:
            bad.setdefault(n, []).append(f"«{html.unescape(word)}» +{over:.0f}pt")
for n, ws in bad.items():
    print(f"página {n}: {', '.join(ws[:5])}")
print("OK: ningún desborde" if not bad else f"{len(bad)} página(s) con desborde")
sys.exit(1 if bad else 0)
