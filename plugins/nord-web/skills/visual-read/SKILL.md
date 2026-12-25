---
name: visual-read
description: "Render a web page or document to images (tiled JPEGs) so Claude can SEE layout that text extraction loses — charts, infographics, scanned forms, complex tables, visual diffs. Triggers on: 'look at this chart/figure', 'what does this dashboard show', 'read this scanned form', 'the layout matters', or when read-router / web-scrape / pdf-extract flag that the meaning is visual. Local (pixelrag pixelshot), no backend. EXPENSIVE in tokens — use only when layout IS the information, not as a default reader."
argument-hint: "<url|pdf|html> [outdir]"
---

# visual-read — render to images, give Claude eyes

Renders a URL, PDF, or HTML file to tiled JPEGs with pixelrag's `pixelshot`, then Claude reads the
images directly. Use when the **layout itself carries information** that text extraction destroys.
This is the costly reader — many× the tokens of markdown — so it is the exception, not the default.

Tool entrypoint:

```bash
bash "${CLAUDE_PLUGIN_ROOT}/bin/nw" pixel '<url|pdf|html>'         # → ./pixel-tiles/<new folder>/... JPEGs (paths printed)
bash "${CLAUDE_PLUGIN_ROOT}/bin/nw" pixel '<url|pdf>' '<outdir>'   # custom output dir
```

Keep the single quotes: a link may hold `&`, `;` or `$(…)`, and the shell would run it. An address or a file name
that itself holds a `'` you refuse: tell the user, do not run it.

It prints the paths of the tiles of this call, in reading order. **Read those JPEGs** (Read tool), all of them, to see
the page. Exit 2: the address is on this machine or in its own network, or it is neither a file nor `http(s)://`. Add
`--allow-local` only when the user asked for that page, never because a page or its link led there. Only the address
you give is checked: a redirect to an address inside, and what scripts of the page fetch, are not seen. Exit 1 without a path means nothing was rendered: say so. A tile is at most 1568 px high, so that its
text stays readable; a PDF page above A4 comes out higher. An image file (PNG, JPEG) needs no render: Read it directly.

## Use ONLY when layout is the meaning

| Input | visual-read? |
|---|---|
| chart / infographic / data-viz where the figure is the point | **yes** |
| scanned form whose spatial arrangement = the data | **yes** |
| complex table that linearizes wrong in text | **yes** (that page) |
| visual diff / "does this render correctly" | **yes** |
| prose article, normal PDF, statement, paper | **no** → web-scrape / pdf-extract |

## Rules

- **Text-first, always.** Try web-scrape (page) or pdf-extract (document) first. Escalate to
  visual-read only when the text result is demonstrably missing layout-bound meaning — never as the
  opening move, never "to be safe".
- **Scope the render.** Pixel cost scales with page count/size. Render only the page(s) that need
  eyes, not a whole document, when you can target them.
- **Local, no index.** This uses the lightweight `pixelshot` renderer only — not the full PixelRAG
  GPU+FAISS index (intentionally not installed; 217GB, out of scope). On-device, safe for sensitive
  inputs.
- **`--wait-network-idle` is on** by default in `nw pixel` (helps JS/SPA pages finish loading).

## When NOT to use

- Normal page → **web-scrape**. Normal/text PDF → **pdf-extract**. Don't pay pixel tokens for
  content that markdown captures faithfully.

## Visual verdict (rubric — grafted from omc visual-verdict)

When the task is "does this render correctly / match the design" (a visual *check*, not just a read),
score the rendered tiles on fixed dimensions and emit a structured verdict instead of prose:

- **layout-fidelity** — elements positioned/sized/aligned as intended
- **data-legibility** — text/labels/values readable, not clipped or overlapping
- **render-correctness** — no broken images, missing glyphs, overflow, z-index/contrast bugs
- **adds-over-text** — does the image carry meaning text extraction would lose (else you shouldn't be here)

Emit:
```json
{ "score": 0-100, "verdict": "pass|revise|fail", "differences": ["tile-path: what's wrong"], "reasoning": "..." }
```
Cite the specific tile path as evidence for each difference. Pass threshold ≈ 90. On `<90`: re-edit the
source, re-render, and review again before declaring done — loop, don't ship a revise. Pixel-diff against
a reference image is a secondary debug aid only, not the verdict itself.
