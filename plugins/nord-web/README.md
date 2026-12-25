# nord-web

Local-first, data-sovereign web-data layer for Claude Code. Picks the right **read paradigm**
per URL/file and pulls content on-device — no external API, content never leaves the machine.

## Skills

| Skill | Job | Engine |
|---|---|---|
| `read-router` | classify each input, hand off to the right reader | (router, no fetch) |
| `web-scrape` | web page → clean markdown | Crawl4AI (local) + optional stealth |
| `pdf-extract` | PDF/Office/scanned → markdown + tables | MinerU (torch-ROCm, AMD GPU) |
| `visual-read` | render to images when layout IS the meaning | pixelrag `pixelshot` |

Cost order: text markdown (scrape/doc) ≪ pixel. Default to text; escalate to stealth or pixel
lazily, only when the cheap rung returns empty or layout-bound meaning is lost.

## Tools (local venvs)

Skills call `bin/nw`, a dispatcher over three venvs in `$NORD_WEB_TOOLS`
(default `~/02_Software/nord-web-tools`):

```bash
bin/nw scrape <url> [--stealth] [--no-escalate] [--allow-local] [--out f]   # Crawl4AI → markdown; exit 1 = no content, 2 = local address
bin/nw doc    <pdf>  [outdir]                        # MinerU → markdown (GPU), a new folder per call; exit 1 = none
bin/nw pixel  <url|pdf|html> [outdir] [--allow-local]   # pixelshot → JPEG tiles, a new folder per call; exit 1 = none, 2 = local address
bin/nw doctor                                        # which tool is missing; exit 1 = at least one
```

## Setup (per device)

```bash
bash bin/setup.sh            # crawl4ai + mineru(ROCm) + pixelrag
bash bin/setup.sh --stealth  # also invisible_playwright (patched-Firefox stealth backend)
```

Requirements: `uv`; AMD ROCm stack for GPU MinerU (torch wheel index `rocm7.2`, gfx1030 uses
`HSA_OVERRIDE_GFX_VERSION=10.3.0`, set automatically by `nw doc`). Crawl4AI needs a Playwright
chromium (`playwright install chromium` if `crawl4ai-setup` skips it). pixelrag renders PDFs with the
extra `pdf` (setup.sh takes it) and `poppler` from the system.

Pinned (state of 2026-12-25): crawl4ai 0.9.7 and pixelrag 0.4.0, which `scrape.py` and `nw` were written for; torch
2.12.1, but not torchvision, whose version uv takes from what fits torch; MinerU below 4, because 4.x has another
command line; invisible_playwright
at the commit of its release v77.66.0. Its first start downloads its own Firefox (about 240 MB). It is
under **PolyForm Noncommercial 1.0.0**: a commercial use needs a message to its author first, see the end
of its [LICENSE](https://github.com/oss-invisible/playwright/blob/893ab8b5cbb6d9fd10304f13b37b0eb2dd68f4e6/LICENSE).

## Tests, and what they do not show

```bash
for t in bin/*.test.cjs; do node "$t"; done
```

They run without network and without the tools: `uv`, crawl4ai, invisible_playwright, MinerU and
pixelshot are stubs. A real run of MinerU, pixelshot and crawl4ai has not been done. After a setup,
try one page, one PDF and one `nw pixel` by hand before you rely on them.

## Sovereignty

Sensitive material (legal/tax/client/internal): use only `web-scrape` (incl. `--stealth`) and
`pdf-extract` / `visual-read` — all fully on-device. Never route sensitive inputs to an external
scrape/search API. Firecrawl/external is a non-sensitive last-resort fallback only.

## Not installed (by design)

- Full PixelRAG GPU+FAISS index (217 GB) — only the lightweight `pixelshot` renderer is used.
- Unlimited-OCR — deferred; MinerU covers document OCR.
- Bulk social scrapers (Agent-Reach etc.) — ToS-gray, out of scope.
