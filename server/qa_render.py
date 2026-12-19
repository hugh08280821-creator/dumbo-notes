"""Pictures and text Claude looks at to answer one marked question.

    python qa_render.py <args.json>

args.json: {"flat": "<lecture (필기).pdf>", "page": <0-based page in it>, "box": [x, y, w, h] (0..1),
            "orig": "<lecture.pdf>", "origPage": <0-based page or -1 for an inserted blank page>, "out": "<folder>"}
Writes <out>/page.png (the whole page, handwriting and the orange question box drawn in) and
<out>/crop.png (the question area, larger), and prints {"text": {"<page no.>": "<printed text>"}} for
the lecture pages around the question.
"""
import json
import sys

try:
    import pymupdf as fitz
except ImportError:  # older PyMuPDF
    import fitz


def main() -> None:
    a = json.loads(open(sys.argv[1], encoding="utf-8").read())
    out = a["out"]
    doc = fitz.open(a["flat"])
    pg = doc[a["page"]]
    r = pg.rect
    pg.get_pixmap(matrix=fitz.Matrix(1400 / r.width, 1400 / r.width)).save(f"{out}/page.png")

    x, y, w, h = a["box"]
    m = 0.06
    clip = fitz.Rect(
        r.x0 + max(0, x - m) * r.width, r.y0 + max(0, y - m) * r.height,
        r.x0 + min(1, x + w + m) * r.width, r.y0 + min(1, y + h + m) * r.height,
    )
    z = min(6.0, 1400 / max(1.0, clip.width))
    pg.get_pixmap(matrix=fitz.Matrix(z, z), clip=clip).save(f"{out}/crop.png")

    text = {}
    if a.get("orig") and a.get("origPage", -1) >= 0:
        od = fitz.open(a["orig"])
        p = a["origPage"]
        for i in range(max(0, p - 2), min(len(od), p + 3)):
            t = od[i].get_text("text").strip()
            if t:
                text[str(i + 1)] = t[:4000]
    sys.stdout.write(json.dumps({"text": text}, ensure_ascii=False))


if __name__ == "__main__":
    main()
