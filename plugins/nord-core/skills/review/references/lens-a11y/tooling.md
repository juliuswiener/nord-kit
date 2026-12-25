# Deterministic a11y tool gate — commands

Run at least one machine checker against a rendered page before the pipeline; feed its output into the
workflow as `args.toolFindings` (a lane restates each finding with `toolVerified:true` and its tool line in
`toolEvidence`; only those bypass adversarial verify, a flag without `toolEvidence` does not).
Local-first, no account needed — all run via `npx` (Node) with a headless Chromium the tools fetch on
first use. Pick by what's installed; **axe-core is the default** (best signal-to-noise).

`<scratch>` below is a directory outside the project: the session's scratch directory, else one from
`mktemp -d`. Type the path in, a shell variable is empty in the next call. A report never goes into the
project: `pa11y.json` is pa11y's own configuration there, and a redirect empties it before pa11y reads it.

## Get a rendered page first (for URL or local source)

- **Live/staging URL** — use it directly with the tools below.
- **Local dev server** — start it, then point the tools at `http://localhost:<port>`.
- **Static HTML file** — serve its folder with the commands below, then target `http://127.0.0.1:8080/<file>`.
- **Behind auth / needs a real browser session** — drive it with `nord-web:visual-read` / Claude-in-Chrome
  to reach the page, or run axe via a Puppeteer snippet after login.

```bash
# <dir> on the loopback address only, in the background; then: is it up, and is it OUR page?
python3 -m http.server 8080 --bind 127.0.0.1 --directory "<dir>" >/dev/null 2>&1 & echo "pid $!"
curl -fsS --retry 5 --retry-connrefused -o "<scratch>/served" -w '%{http_code}\n' "http://127.0.0.1:8080/<file>" &&
  cmp "<scratch>/served" "<dir>/<file>"
```

`200` and exit 0: the page is up. Anything else: no tool runs against it. If `cmp` reports a difference,
another server holds the port; take another one. Without Python:
`npx --yes http-server <dir> -p 8080 -a 127.0.0.1` in place of the first command. When the tools are done, `kill <pid>`.

## axe-core (default)

```bash
# whole page, JSON report
npx --yes @axe-core/cli "<URL>" --tags wcag2a,wcag2aa,wcag21a,wcag21aa,wcag22aa,best-practice --exit --dir "<scratch>" --save axe.json
```

Keep the `--tags`: the WCAG 2.2 rules (`target-size`, 2.5.8) are off by default and run only when `wcag22aa` is named.

Parse `axe.json` → each `violations[]` entry gives `id`, `impact` (critical/serious/moderate/minor),
`help`, `helpUrl`, and `nodes[].target` (CSS selector) + `nodes[].failureSummary`. Map `impact`→severity,
put the selector in `where`, and the WCAG SC from the rule's tags into `wcagSC`.

**Authenticated / SPA routes** (real citizen portals are behind login) — `@axe-core/cli` can't log in.
Drive axe through a real browser session instead: log in via Claude-in-Chrome (or Playwright), then inject
axe and collect results. Same violations JSON, but on the actual authenticated page.

Inject the text of a local file, never a URL: a script from a CDN runs with the session of the logged-in
person and can read everything on the page. Install axe-core once and name its version in the report:

```bash
npm install --prefix "<scratch>" --save-exact --ignore-scripts axe-core
```

```js
// after navigating + logging in with the browser (Playwright; elsewhere evaluate the text of the file):
await page.addScriptTag({ path: '<scratch>/node_modules/axe-core/axe.min.js' })
// then, in the page:
await window.axe.run(document, { runOnly: ['wcag2a','wcag2aa','wcag21aa','wcag22aa'] })
```

## pa11y (alternative / second opinion)

```bash
npx --yes pa11y "<URL>" --standard WCAG2AA --reporter json > "<scratch>/pa11y-report.json"
# runner axe + htmlcs together:
npx --yes pa11y "<URL>" --runner axe --runner htmlcs --reporter json > "<scratch>/pa11y-report.json"
```

Each result: `code` (the WCAG SC, e.g. `WCAG2AA.Principle1.Guideline1_4.1_4_3...`), `type`
(error/warning), `selector`, `context`, `message`.

## Lighthouse (accessibility category + Core Web Vitals context)

```bash
npx --yes lighthouse "<URL>" --only-categories=accessibility \
  --output=json --output-path="<scratch>/lh.json" --chrome-flags="--headless"
```

`lh.json` → `categories.accessibility.score` (0–1) + `audits[]` (each failing audit has a `title`,
`description`, and `details.items` with node selectors). Good for a single conformance-score anchor;
axe/pa11y give finer per-node findings.

## Contrast (when a tool disagrees or you need a specific pair)

Measure the exact ratio for a reported pair rather than eyeballing:

```bash
# contrast ratio of two six-digit hex colours by the WCAG formula; cut off, not rounded: 4.499 fails 4.5
node -e 'const L=h=>{const [r,g,b]=[1,3,5].map(i=>parseInt(h.slice(i,i+2),16)/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4);return .2126*r+.7152*g+.0722*b};
const [a,b]=process.argv.slice(1).map(L).sort((x,y)=>y-x);console.log(Math.floor((a+.05)/(b+.05)*100)/100)' "#333333" "#ffffff"
```

Ratio ≥ 4.5 → normal text passes AA; ≥ 3 → large text / UI component passes. A measured ratio is a
`toolVerified:true` fact.

## Rendered tiles for the visual / plain-language / hierarchy lenses

```bash
# nord-web visual-read → tiled JPEGs of the actual page; Read them, pass paths as args.tiles
nw pixel "<URL>" "<scratch>/ux-tiles"
```

`nw` belongs to the plugin nord-web. If `command -v nw` prints nothing, invoke the `nord-web:visual-read` skill;
without that too, nothing was looked at: report `coverage_gap (nord-web missing)`, never a pass. The visual lenses need to SEE the page; source-only reviews
skip them and report `not_assessable (no rendered page)`.

## Browser-driven checks — the "beyond axe" gate (Claude-in-Chrome / Playwright)

axe/pa11y catch only ~30–40% of WCAG failures. The rest are widely believed "manual" but are in fact
**scriptable through a real browser** — drive them with Claude-in-Chrome (preferred; already available) or
Playwright MCP. Each result is `checked:confirmed`/`refuted` (interaction-verified), NOT a coverage gap.
(Technique grafted from the open-source `benry-products/wcag-auditor` manual-check procedures and
`masuP9/a11y-specialist-skills` Playwright detectors.)

| SC | Procedure (navigate first, then:) |
|---|---|
| **2.1.1 / 2.1.2 Keyboard, no trap (A)** | `Tab`/`Shift+Tab`/`Enter`/`Esc`/arrows through the page; every control reachable + operable; focus can always leave (modals, date-pickers, embeds). |
| **2.4.3 Focus Order (A)** | log `document.activeElement` after each Tab; order matches visual/logical flow. |
| **2.4.7 Focus Visible (AA)** + **2.4.11 Focus Not Obscured (AA)** | after each Tab, check the focused element has a visible indicator (computed outline/box-shadow) and isn't hidden behind a sticky header/footer (`getBoundingClientRect` vs viewport). |
| **1.4.10 Reflow (AA)** | resize viewport to 320 CSS px; assert no horizontal scroll / clipped content (`scrollWidth <= clientWidth`). |
| **1.4.4 Resize Text (AA)** | zoom to 200%; content + function intact, nothing clipped. |
| **1.4.12 Text Spacing (AA)** | inject the WCAG spacing override CSS (line 1.5×, letter .12em, word .16em, para 2×); assert no clipping/overlap. |
| **2.5.8 Target Size (AA)** | `getBoundingClientRect` on interactive elements ≥ 24×24 px (or adequate spacing). |
| **1.3.4 Orientation (AA)** | resize to portrait AND landscape; no lock, no loss. |
| **1.4.13 Content on Hover/Focus (AA)** | hover a tooltip trigger; popup is dismissible (Esc), hoverable, persistent. |
| **1.3.5 Identify Input Purpose (AA)** | `browser_evaluate` autocomplete attrs on name/email/address fields. |
| **4.1.3 Status Messages (AA)** | trigger a validation/toast; assert an `aria-live`/`role=status` region announces it without moving focus. |
| **1.3.2 Meaningful Sequence (A)** | compare accessibility-tree order vs screenshot; flag CSS (`order`, `row-reverse`, grid placement) that reorders visually but not in DOM. |

Screen-reader *output* quality (does the announced name make sense) still needs human ears — note those as
`coverage_gap (SR listening required)`, don't claim what you didn't hear.

## Multi-page / whole-portal scope

Reviewing one page ≠ auditing a service. For a portal, enumerate pages first (fetch `sitemap.xml`, or crawl
the main nav + footer + the primary task flow), then run the gate per page and report per-page + rolled-up.
The Barrierefreiheitserklärung applies site-wide, so check it once.

## Degradation rule

If none of the tools can run (no Node, no browser, no renderable page, offline): say so explicitly, mark the
machine-checkable criteria as `coverage_gap (tool absent)`, and let the lens agents static-analyse the
source with `toolVerified:false`. A gate that didn't run is never reported as a pass.
