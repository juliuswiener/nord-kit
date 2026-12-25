#!/usr/bin/env node
// scrape.py: what is content, what is a failure, and when it fetches a second time.
// Run: node scrape.test.cjs   (needs python3; no network, no browser: crawl4ai and invisible_playwright are stubs)
// ponytail: the stubs answer like crawl4ai 0.9.7 and invisible_playwright 77.66.0 (sources read 2026-12-25). A change
// in what those packages return does not show here; that needs a real setup (README).
"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const TMP = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "nw-scrape-"));
process.on("exit", () => fs.rmSync(TMP, { recursive: true, force: true }));
const LONG = "An article about captcha, Cloudflare and why a site says access denied. ".repeat(40);
// What each address answers: [plain fetch, stealth fetch]. `first` is the first status of a redirect chain.
const PAGES = {
  "/article": [{ status: 200, text: "# Title\nA page like most pages." }],
  "/short": [{ status: 200, text: "Cloudflare had an outage today." }],
  "/long": [{ status: 200, text: LONG }],
  "/moved": [{ first: 301, status: 200, text: "Here it is now." }],
  "/gone": [{ status: 404, text: "404 This page does not exist." }, { status: 404, text: "404 This page does not exist." }],
  "/moved-to-error": [{ first: 302, status: 500, text: "Internal error" }, { status: 500, text: "Internal error" }],
  "/wall": [{ status: 200, text: "Just a moment...\nChecking your browser" }, { status: 200, text: "Behind the wall." }],
  "/forbidden": [{ status: 403, text: "Forbidden", blocked: "HTTP 403 with HTML content" }, { status: 200, text: "Behind the 403." }],
  "/empty": [{ status: 200, text: "" }, { status: 200, text: " \n" }],
  "/no-markdown": [{ status: 200, text: null }, { status: 200, text: "" }],
  "/down": [{ status: null, text: null, blocked: "net::ERR_CONNECTION_REFUSED" }, { raises: "net::ERR_CONNECTION_REFUSED" }],
};
const log = path.join(TMP, "fetched.log");
fs.writeFileSync(path.join(TMP, "stub_pages.py"), `
import json, os
from urllib.parse import urlsplit
PAGES = json.loads(r'''${JSON.stringify(PAGES)}''')
def page(how, url):
    with open(${JSON.stringify(log)}, "a") as f: f.write(how + " " + url + "\\n")
    p = PAGES[urlsplit(url).path]
    return p[-1 if how == "stealth" else 0]
`);
fs.writeFileSync(path.join(TMP, "crawl4ai.py"), `
from stub_pages import page
class Markdown(str):                      # like StringCompatibleMarkdown: fit_markdown is "" without a content filter
    def __new__(cls, t): s = super().__new__(cls, t); s.raw_markdown = t; s.fit_markdown = ""; return s
class Result:
    def __init__(s, status, text, first=None, blocked=None):
        s.success, s.error_message = not blocked, blocked
        s.status_code, s.redirected_status_code = first or status, status   # the first and the last of a redirect chain
        s.markdown = None if text is None else Markdown(text)
class BrowserConfig:
    def __init__(s, headless=True, verbose=False, enable_stealth=False): s.evasion = enable_stealth
class CrawlerRunConfig:
    def __init__(s, magic=False, simulate_user=False, override_navigator=False): pass
class AsyncWebCrawler:
    def __init__(s, config=None): s.evasion = bool(config and config.evasion)
    async def __aenter__(s): return s
    async def __aexit__(s, *a): return False
    async def arun(s, url, config=None):
        if url.startswith("raw://"): return Result(200, url[6:])
        return Result(**page("evasion" if s.evasion else "plain", url))
`);
fs.writeFileSync(path.join(TMP, "invisible_playwright.py"), `
import os
if os.environ.get("NO_STEALTH"): raise ImportError("No module named 'invisible_playwright'")
from stub_pages import page
class Response:
    def __init__(s, status): s.status = status
class Page:
    def goto(s, url, wait_until=None, timeout=None):
        p = page("stealth", url)
        if "raises" in p: raise RuntimeError(p["raises"])
        s.html = p["text"]; return Response(p["status"])
    def content(s): return s.html
class InvisiblePlaywright:
    def __init__(s, headless=True): pass
    def __enter__(s): return s
    def __exit__(s, *a): return False
    def new_page(s): return Page()
`);

function scrape(url, args = [], more = {}) {
  fs.writeFileSync(log, "");
  const r = spawnSync("python3", [path.join(__dirname, "scrape.py"), url, ...args], { encoding: "utf8", cwd: TMP,
    env: { ...process.env, PYTHONPATH: TMP, PYTHONDONTWRITEBYTECODE: "1", NO_STEALTH: "", ...more } });
  return { code: r.status, out: r.stdout, err: r.stderr, fetched: fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => l.split(" ")[0]).join() };
}
const at = (p) => `https://site.example${p}`;
let failed = 0;
function check(name, r, ok) {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : "  -> " + JSON.stringify({ ...r, out: r.out.slice(0, 80), err: r.err.trim().split("\n").slice(-2).join(" | ").slice(0, 200) })}`);
}
// one line per case: name, call, exit code, fetches, what stdout and stderr hold
function kase(name, r, code, fetched, out, err) {
  check(name, r, r.code === code && r.fetched === fetched && (out instanceof RegExp ? out.test(r.out) : r.out === out) && (!err || err.test(r.err)));
}

kase("a normal page comes back as it is, with one fetch", scrape(at("/article")), 0, "plain", PAGES["/article"][0].text);
kase("a page that has moved is content", scrape(at("/moved")), 0, "plain", "Here it is now.");
kase("HTTP 404 is a failure, names the status, and is not fetched again", scrape(at("/gone")), 1, "plain", "", /HTTP 404/);
kase("HTTP 404 under --no-escalate too", scrape(at("/gone"), ["--no-escalate"]), 1, "plain", "", /HTTP 404/);
kase("HTTP 404 under --stealth too, without a second browser", scrape(at("/gone"), ["--stealth"]), 1, "stealth", "", /HTTP 404/);
kase("a redirect that ends in HTTP 500 is a failure", scrape(at("/moved-to-error"), ["--no-escalate"]), 1, "plain", "", /HTTP 500/);
kase("the Crawl4AI fallback of --stealth reports HTTP 404 as well", scrape(at("/gone"), ["--stealth"], { NO_STEALTH: "1" }), 1, "evasion", "", /HTTP 404/);
kase("a page without text is a failure with a message", scrape(at("/empty"), ["--no-escalate"]), 1, "plain", "", /no text/);
kase("a page without text is tried once with stealth, then a failure", scrape(at("/empty")), 1, "plain,stealth", "", /no text/);
kase("no markdown at all is no text, not the word None", scrape(at("/no-markdown"), ["--no-escalate"]), 1, "plain", "", /no text/);
kase("an address nobody answers is a failure that says why", scrape(at("/down"), ["--no-escalate"]), 1, "plain", "", /ERR_CONNECTION_REFUSED/);
kase("the word cloudflare in a short text starts no second fetch", scrape(at("/short")), 0, "plain", /^Cloudflare had/);
kase("an article about captchas and access denied starts none either", scrape(at("/long")), 0, "plain", /^An article/);
kase("a bot wall does", scrape(at("/wall")), 0, "plain,stealth", "Behind the wall.");
kase("HTTP 403 does", scrape(at("/forbidden")), 0, "plain,stealth", "Behind the 403.");
kase("--no-escalate forbids it", scrape(at("/forbidden"), ["--no-escalate"]), 1, "plain", "", /HTTP 403/);
const secret = path.join(TMP, "secret.html");
fs.writeFileSync(secret, "SECRET");
for (const url of [`file://${secret}`, secret, "raw://<p>x</p>", "ftp://site.example/x"])
  kase(`only http and https: ${url.replace(TMP, "…")}`, scrape(url), 2, "", "", /http/);
kase("HTTPS in capitals is https", scrape("HTTPS://site.example/article"), 0, "plain", /^# Title/);
kase("--raw is gone: it never changed anything", scrape(at("/article"), ["--raw"]), 2, "", "", /unrecognized arguments: --raw/);
const file = path.join(TMP, "page.md");
kase("--out: a failure writes no file", scrape(at("/gone"), ["--out", file]), 1, "plain", "");
check("--out: … indeed none", { out: "", err: "" }, !fs.existsSync(file));
kase("--out writes the page and prints the path", scrape(at("/article"), ["--out", file]), 0, "plain", `${file}\n`);
check("--out: … with the content", { out: "", err: "" }, fs.existsSync(file) && fs.readFileSync(file, "utf8") === PAGES["/article"][0].text);

console.log(failed ? `\n${failed} FAILED` : "\nall ok");
process.exit(failed ? 1 : 0);
