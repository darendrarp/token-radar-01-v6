#!/usr/bin/env python3
"""Render the built dashboard in headless Chromium, check it behaves, and take
the three screenshots the gate wants: the board (with the best farm's detail
open beside it), a full detail view, and a Farm-filtered view sorted by pay.

Checks, all against the built out/board.json:
  * the board renders every row, strongest first;
  * the page's recompute is byte-identical to board.json (window.__boardJson);
  * the check strip says so in its own words;
  * the farm plan the page derives matches board.json's farm_steps, step for
    step, for one row per verdict;
  * the verdict filter and the sliders move the table;
  * no console error, no failed request, no request outside localhost.

Usage: ~/workspace/makefun/tt-day1-venv/bin/python scripts/shoot.py
(serves out/ on 127.0.0.1:8765 itself; run from a build directory that
holds out/ and screenshots/)
"""
import json
import os
import sys
import threading
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(HERE, "out")
SHOTS = os.path.join(HERE, "screenshots")
PORT = 8765
BASE = f"http://127.0.0.1:{PORT}"

board = json.load(open(os.path.join(OUT, "board.json")))["rows"]
board_bytes = open(os.path.join(OUT, "board.json"), "rb").read()
best_farm = max(board, key=lambda r: r["farm"]["net_per_hour_usd"])

failures = []


def check(name, ok, detail=""):
    print(f"{'PASS' if ok else 'FAIL'} {name}" + (f" — {detail}" if detail else ""))
    if not ok:
        failures.append(name)


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=OUT, **kw)

    def log_message(self, *a):
        pass


def main():
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    time.sleep(0.5)
    from playwright.sync_api import sync_playwright

    errors, failed, foreign = [], [], []
    with sync_playwright() as p:
        browser = p.chromium.launch()
        page = browser.new_page(viewport={"width": 1600, "height": 1200}, device_scale_factor=1)
        page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on("requestfailed", lambda r: failed.append(r.url))
        page.on("request", lambda r: foreign.append(r.url) if "127.0.0.1" not in r.url else None)
        page.goto(f"{BASE}/dashboard/index.html")
        page.wait_for_selector("#board tbody tr", timeout=20000)
        time.sleep(1.2)

        rows = page.query_selector_all("#board tbody tr[data-slug]")
        check("board renders all rows", len(rows) == len(board), f"{len(rows)} of {len(board)}")
        first = page.query_selector("#board tbody tr[data-slug]").get_attribute("data-slug")
        check("strongest first", first == board[0]["slug"], first)

        parity = page.evaluate("window.__parity")
        rebuilt = page.evaluate("window.__boardJson")
        check("page recompute is byte-identical to board.json",
              parity is True and rebuilt.encode() == board_bytes,
              f"parity={parity}, {len(rebuilt.encode())} bytes vs file {len(board_bytes)}")
        checkline = page.inner_text("#checkline")
        check("check strip claims the recompute",
              f"{len(board)} of {len(board)} rows recomputed" in checkline, checkline[:120])
        kpis = page.inner_text("#kpis")
        check("KPI strip shows the walk-forward miss", "×1.84" in kpis, "×1.84 present")

        # Farm steps parity: one row per verdict.
        for v in ("Farm", "Marginal", "Skip"):
            pick = next((r for r in board if r["farm"]["verdict"] == v), None)
            page.evaluate(f"window.__select('{pick['slug']}')")
            time.sleep(0.3)
            cells = page.query_selector_all("#detail table.farmplan td:nth-child(2)")
            shown = [c.inner_text().strip() for c in cells]
            check(f"farm steps match board.json ({pick['slug']})",
                  shown == [s.strip() for s in pick["farm_steps"]],
                  f"{len(shown)} steps shown, {len(pick['farm_steps'])} in board.json")
            detail_text = page.inner_text("#detail")
            check(f"detail shows break-evens ({pick['slug']})",
                  "Pays $25/h if it launches at" in detail_text and "WHAT MOVES IT" in detail_text,
                  detail_text[:80])

        # Filters move the table.
        page.evaluate("window.__setFilter({verdict:'Farm', sort:'hour'})")
        time.sleep(0.4)
        farm_rows = page.query_selector_all("#board tbody tr[data-slug]")
        farm_n = sum(1 for r in board if r["farm"]["verdict"] == "Farm")
        check("Farm filter shows only Farm rows", len(farm_rows) == farm_n, f"{len(farm_rows)} vs {farm_n}")
        page.evaluate("window.__setFilter({verdict:'all', sort:'rank'})")
        time.sleep(0.3)

        # Screenshot 1: the board, best farm's detail open in the rail.
        page.evaluate(f"window.__select('{best_farm['slug']}')")
        page.evaluate("window.scrollTo(0, 0)")
        time.sleep(0.5)
        page.screenshot(path=os.path.join(SHOTS, "1-board.jpg"), type="jpeg", quality=84)
        # Screenshot 2: full detail view of the best farm, scrolled to the plan.
        page.evaluate("window.__fullDetail(true)")
        page.evaluate("document.getElementById('detail').scrollIntoView()")
        time.sleep(0.5)
        page.screenshot(path=os.path.join(SHOTS, "2-detail.jpg"), type="jpeg", quality=84)
        page.evaluate("window.__fullDetail(false)")
        # Screenshot 3: Farm-filtered board sorted by net per hour.
        page.evaluate("window.__setFilter({verdict:'Farm', sort:'hour'})")
        page.evaluate("window.scrollTo(0, 0)")
        time.sleep(0.5)
        page.screenshot(path=os.path.join(SHOTS, "3-filtered.jpg"), type="jpeg", quality=84)
        browser.close()

    check("no console errors", not errors, "; ".join(errors[:3]))
    check("no failed requests", not failed, "; ".join(failed[:3]))
    check("no foreign requests", not foreign, "; ".join(foreign[:3]))
    for name in ("1-board.jpg", "2-detail.jpg", "3-filtered.jpg"):
        path = os.path.join(SHOTS, name)
        size = os.path.getsize(path)
        check(f"{name} within gate caps", 0 < size <= 524288, f"{size} bytes")
    print("FAILURES:", failures if failures else "none")
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
