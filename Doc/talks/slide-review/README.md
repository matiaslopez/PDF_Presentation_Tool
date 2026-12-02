# Charla: Slide Review

Presentación sobre PDF Presentation Tool y el feature **Slide Review** (repasar
la clase desde el celular, sin spoilers), en dos versiones:

| Archivo | Para qué |
|---|---|
| `slide_review.pdf` | Para presentar con la propia herramienta: Beamer con notas del orador a la derecha (la herramienta las detecta y las muestra en el panel de notas). |
| `slide_review_standalone.pdf` | Para leer sin presentador: sin notas, con screenshots. |

Las dos terminan con un apéndice técnico (archivos, funciones, protocolo,
historia de commits, mediciones).

## Archivos

- `slide_review.tex`, `slide_review_standalone.tex`: las dos versiones.
- `estilo.tex`: colores, macros y estilos compartidos.
- `desde_pc.tex`, `trafico.tex`, `consumo.tex`, `apendice.tex`: slides compartidas.
- `img/`: screenshots generados por `screenshots.py`.
- `screenshots.py`: maneja la herramienta con Playwright y saca las capturas.
  Usa el dominio ficticio `presentaciones.example` (resuelto al server local),
  así las URLs y los QR de las capturas no muestran direcciones reales.
- `measure_transfer.py`: mide los bytes que manda Slide Review por WebSocket.
- `check_margins.py`: detecta texto que se sale del margen de las slides.
- La clase de ejemplo usada en las capturas está en `tests/fixtures/clase_demo.tex`.

## Regenerar

Desde la raíz del repo:

```bash
npm run build && PORT=8090 node server.js           # en otra terminal
python3 Doc/talks/slide-review/screenshots.py 8090  # actualiza img/

cd Doc/talks/slide-review
pdflatex slide_review.tex && pdflatex slide_review.tex
pdflatex slide_review_standalone.tex && pdflatex slide_review_standalone.tex
python3 check_margins.py slide_review_standalone.pdf
python3 check_margins.py slide_review.pdf --notes
```

Requisitos: TeX Live con `beamer`, `pgfplots`, `fontawesome5`; Python con
`playwright` y `Pillow`; Google Chrome.
