#!/usr/bin/env python3
"""nw scrape — fetch a URL to clean markdown via Crawl4AI (local, no API).

  scrape.py <http(s) url> [--stealth] [--no-escalate] [--allow-local] [--out FILE]

Default path: Crawl4AI (chromium) → the whole page as markdown, nothing pruned.
Exit 1 with a [scrape-failed] line when there is no content: HTTP status from 400 on, no answer, no text, a bot wall.
Exit 2 when the address, or the one a redirect ends at, is on this machine or in its network (--allow-local allows it).

--stealth path: fetch the page on-device with invisible_playwright's patched Firefox
(C++-level fingerprint stealth, for anti-bot/login/sensitive sites), then convert the HTML to
markdown via Crawl4AI's raw:// generator. Falls back to Crawl4AI's own evasion (magic/
simulate_user) if invisible_playwright isn't installed or fails to launch.
"""
import asyncio
import argparse
import ipaddress
import socket
import sys
from urllib.parse import urlsplit


def failed(url, why):
    print(f"[scrape-failed] {url}: {why}", file=sys.stderr)


NAT64 = ipaddress.ip_network("64:ff9b::/96")


def refuse_local(url):
    """Exit 2 when the name leads to this machine or its network, 1 when it leads nowhere. sys.exit passes `except Exception`.

    ponytail: looks at the first and the last address. What scripts of the page fetch, and a name that answers
    otherwise a second later (DNS rebinding), get through. Upgrade path: a proxy that checks every connection."""
    # a browser reads "\" in front of the query as "/": to it http://127.0.0.1\@x is 127.0.0.1
    host = urlsplit(url.replace("\\", "/")).hostname
    if not host:  # http:127.0.0.1 and http:///127.0.0.1 are 127.0.0.1 to it too
        print(f"[scrape-refused] {url}: not a complete address", file=sys.stderr)
        sys.exit(2)
    try:
        found = {ipaddress.ip_address(a[4][0]) for a in socket.getaddrinfo(host, None)}
    except (OSError, UnicodeError) as e:
        failed(url, e)
        sys.exit(1)
    for ip in found:
        if ip in NAT64:  # an IPv4 address in the last 32 bits
            ip = ipaddress.ip_address(int(ip) & 0xFFFFFFFF)
        if not ip.is_global:  # private, loopback, link-local, and the rest that is no address of the internet
            print(f"[scrape-refused] {url}: {ip} is on this machine or in its own network; --allow-local allows it", file=sys.stderr)
            sys.exit(2)


def _md(res):
    return getattr(res.markdown, "raw_markdown", None) or ""


def stealth_fetch_html(url, allow_local):
    """Sync — patched-Firefox fetch, runs fully before any asyncio loop. Returns (HTML, HTTP status) or raises."""
    from invisible_playwright import InvisiblePlaywright
    with InvisiblePlaywright(headless=True) as browser:
        page = browser.new_page()
        answer = page.goto(url, wait_until="domcontentloaded", timeout=60000)
        if not allow_local:
            refuse_local(page.url)
        html = page.content()
    return html, answer.status if answer else None


async def html_to_md(html):
    from crawl4ai import AsyncWebCrawler, CrawlerRunConfig
    async with AsyncWebCrawler() as c:
        res = await c.arun(url="raw://" + html, config=CrawlerRunConfig())
    return _md(res)


async def crawl_url(url, stealth_evasion, allow_local):
    """Returns (markdown, HTTP status); the markdown is None when the fetch failed, and the reason is printed."""
    from crawl4ai import AsyncWebCrawler, BrowserConfig, CrawlerRunConfig
    try:
        bcfg = BrowserConfig(headless=True, verbose=False,
                             **({"enable_stealth": True} if stealth_evasion else {}))
    except TypeError:
        bcfg = BrowserConfig(headless=True)
    run_kw = {"magic": True, "simulate_user": True, "override_navigator": True} if stealth_evasion else {}
    try:
        rcfg = CrawlerRunConfig(**run_kw)
    except TypeError:
        rcfg = CrawlerRunConfig()
    async with AsyncWebCrawler(config=bcfg) as c:
        res = await c.arun(url=url, config=rcfg)
    # Crawl4AI calls a page with an error status a success. status_code is the first answer of a redirect chain.
    status = getattr(res, "redirected_status_code", None) or getattr(res, "status_code", None)
    if status and status >= 400:
        failed(url, f"HTTP {status}")
        return None, status
    if not getattr(res, "success", False):
        failed(url, getattr(res, "error_message", None) or "unknown")
        return None, status
    if not allow_local:
        refuse_local(getattr(res, "redirected_url", None) or url)
    return _md(res), status


# Bot-wall / block markers — if a plain fetch returns these (or nothing), escalate to stealth.
# ponytail: words on a short page. A wall is a few sentences long; an article about captchas is longer. A short one
# costs a needless fetch and ends as a failure, whose message quotes the text. Upgrade path: the HTML patterns of crawl4ai's antibot_detector.py.
_WALL_MAX_CHARS = 2000
_WALL_MARKERS = (
    "enable javascript", "verify you are human", "are you a robot", "captcha",
    "checking your browser", "just a moment", "access denied", "403 forbidden",
    "ddos protection", "request blocked", "unusual traffic",
)


def is_wall(text):
    """True if the result looks like a block page or empty — worth a stealth retry."""
    if text is None:
        return True
    t = text.strip()
    if not t:
        return True
    low = t.lower()
    return len(t) < _WALL_MAX_CHARS and any(m in low for m in _WALL_MARKERS)


def fetch_stealth(args):
    try:
        html, status = stealth_fetch_html(args.url, args.allow_local)           # sync, completes before asyncio
        if status and status >= 400:
            failed(args.url, f"HTTP {status}")
            return None
        return asyncio.run(html_to_md(html))
    except Exception as e:
        print(f"[stealth] invisible_playwright unavailable ({e}); "
              f"falling back to Crawl4AI evasion", file=sys.stderr)
        return asyncio.run(crawl_url(args.url, stealth_evasion=True, allow_local=args.allow_local))[0]


def get_markdown(args):
    if args.stealth:
        return fetch_stealth(args)
    # Default: plain local fetch, auto-escalate to stealth once on a block/empty result.
    # 404 and 410 say that the page is not there; another browser does not change that.
    text, status = asyncio.run(crawl_url(args.url, stealth_evasion=False, allow_local=args.allow_local))
    if not args.no_escalate and status not in (404, 410) and is_wall(text):
        print("[escalate] plain fetch looks blocked/empty — retrying with --stealth", file=sys.stderr)
        return fetch_stealth(args)
    return text


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("url")
    ap.add_argument("--stealth", action="store_true", help="force stealth fetch (skip plain)")
    ap.add_argument("--no-escalate", action="store_true",
                    help="plain only; do not auto-retry stealth on a block/empty result")
    ap.add_argument("--allow-local", action="store_true",
                    help="also read addresses on this machine and in its network")
    ap.add_argument("--check-only", action="store_true", help="look at the address and fetch nothing (nw pixel)")
    ap.add_argument("--out")
    args = ap.parse_args()
    if urlsplit(args.url).scheme not in ("http", "https"):  # Crawl4AI would also read file:// and raw://
        ap.error(f"only http:// and https:// addresses, not {args.url}")
    if not args.allow_local:
        refuse_local(args.url)
    if args.check_only:
        return

    text = get_markdown(args)
    if text is None:
        sys.exit(1)
    if not text.strip():
        failed(args.url, "no text on the page")
        sys.exit(1)
    if is_wall(text):
        failed(args.url, f"looks like a bot wall, not like the page: {' '.join(text.split())[:300]}")
        sys.exit(1)
    if args.out:
        with open(args.out, "w") as f:
            f.write(text)
        print(args.out)
    else:
        sys.stdout.write(text)


if __name__ == "__main__":
    main()
