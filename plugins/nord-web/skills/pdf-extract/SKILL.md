---
name: pdf-extract
description: "Convert a PDF / Office / scanned document to LLM-ready markdown locally via MinerU (GPU-accelerated on ROCm). Triggers on: 'read this PDF', 'extract from <file>.pdf', 'parse this document', 'get the tables out of', 'OCR this', after read-router picks a text+tables document. Output is TEXT (cheap downstream) — the default document reader, preferred over visual-read whenever the document is mostly text and tables. Runs on-device; documents never leave the machine."
argument-hint: "<file.pdf|docx|...> [outdir]"
---

# pdf-extract — document → markdown (MinerU, local GPU)

Converts PDFs and Office/scanned documents to clean markdown + extracted tables using MinerU on
this machine (torch-ROCm, AMD GPU). Output is **text**, so it's cheap in the model context — this
is the default document reader. Reach for visual-read only when layout itself carries the meaning.

Tool entrypoint:

```bash
bash "${CLAUDE_PLUGIN_ROOT}/bin/nw" doc '<file.pdf>'             # → ./mineru-out/<new folder>/<name>/... markdown
bash "${CLAUDE_PLUGIN_ROOT}/bin/nw" doc '<file.pdf>' '<outdir>'  # custom output dir
```

Keep the single quotes: a file name may hold `&`, `;` or `$(…)`, and the shell would run it. A name that itself holds
a `'` you refuse: tell the user, do not run it.

The last line it prints is the folder of this call: read the `*.md` below it. MinerU also writes extracted tables
and a content-list JSON alongside the markdown. Exit 1 without a folder means there is no markdown: say so.

## Why text-first (the token argument)

MinerU emits markdown; visual-read holds pixels. A screenshot in context costs many× the tokens of
the same content as markdown. So for the typical document — reports, contracts, statements,
papers: mostly prose + tables — MinerU is both cheaper and more faithful. Default here; escalate to
visual-read only for the layout-bound minority.

## When to use vs visual-read

| Document is… | Reader |
|---|---|
| prose, tables, statements, papers, contracts | **pdf-extract** (text, cheap) |
| charts/infographics where the figure is the point | **visual-read** |
| scanned form whose spatial layout = data | **visual-read** |
| scanned text pages (no layout meaning) | **pdf-extract** (MinerU OCRs) |

## Rules

- **Text-first.** Don't visual-read a document that MinerU parses cleanly. Check the markdown first.
- **GPU.** Runs on the AMD GPU via torch-ROCm; `nw` sets `HSA_OVERRIDE_GFX_VERSION=10.3.0` and
  `MINERU_DEVICE_MODE=cuda` (torch-ROCm presents as cuda). First run downloads MinerU models.
- **On-device.** Documents are never uploaded. Safe for sensitive/legal/tax/client PDFs.
- **Verify extraction.** Tables and multi-column PDFs are where parsers fail — spot-check the
  markdown against the source for the columns/figures you actually need before trusting it. If a
  critical table linearized wrong, escalate that page to visual-read.

## When NOT to use

- A web page (HTML) → **web-scrape**.
- Pure chart/figure/visual-layout input → **visual-read**.
