#!/usr/bin/env bash
# nord-web setup — build the local tool venvs in $NORD_WEB_TOOLS.
# Safe to re-run; ends with `nw doctor`, so exit 1 = a tool is missing. Requires: uv, an AMD ROCm stack for GPU MinerU.
#   bash setup.sh            # crawl4ai + mineru(ROCm) + pixelrag
#   bash setup.sh --stealth  # also add invisible_playwright (patched-Firefox stealth) to scrape-venv
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"  # before the cd below: $0 may be relative
TOOLS="${NORD_WEB_TOOLS:-$HOME/02_Software/nord-web-tools}"
PYVER="${NORD_WEB_PYVER:-3.12}"
ROCM_INDEX="${NORD_WEB_ROCM_INDEX:-https://download.pytorch.org/whl/rocm7.2}"
TORCH_PIN="${NORD_WEB_TORCH:-torch==2.12.1 torchvision}"
# v77.66.0 of 2026-12-24, the newest release when this was pinned (2026-12-25). Look at the diff before moving it.
STEALTH_COMMIT=893ab8b5cbb6d9fd10304f13b37b0eb2dd68f4e6
WITH_STEALTH=0
[ "${1:-}" = "--stealth" ] && WITH_STEALTH=1

mkdir -p "$TOOLS"; cd "$TOOLS"

echo "== scrape-venv: Crawl4AI =="
uv venv --allow-existing --python "$PYVER" scrape-venv
( source scrape-venv/bin/activate
  uv pip install "crawl4ai==0.9.7"  # scrape.py was written for this version
  crawl4ai-setup || python -m playwright install chromium
  if [ "$WITH_STEALTH" = 1 ]; then
    # Stealth backend for hard anti-bot/sensitive sites — on-device, patched Firefox.
    echo "invisible_playwright: PolyForm Noncommercial 1.0.0; for a commercial use read the end of its LICENSE first"
    uv pip install "git+https://github.com/oss-invisible/playwright@$STEALTH_COMMIT"
  fi
)

echo "== mineru-venv: MinerU + torch ROCm =="
uv venv --allow-existing --python "$PYVER" mineru-venv
( source mineru-venv/bin/activate
  uv pip install --index-url "$ROCM_INDEX" $TORCH_PIN
  uv pip install "mineru[core]>=3,<4"  # 4.x has no extra "core" and no `mineru -p … -o …`, which `nw doc` calls
)

echo "== pixel-venv: pixelrag (pixelshot render) =="
uv venv --allow-existing --python "$PYVER" pixel-venv
( source pixel-venv/bin/activate
  uv pip install "pixelrag[pdf]==0.4.0"  # nw was written for this version; the extra renders PDFs; it also needs poppler from the system
)

echo "== done. doctor: =="
"$HERE/nw" doctor
