# -*- coding: utf-8 -*-
"""Ruční ověření CSP z site/vercel.json (RT-RAG-03): obslouží site/ s TĚMI SAMÝMI hlavičkami a v Chromiu (Playwright)
zkontroluje, že stránka nehlásí žádné porušení CSP, vykreslí se a odpověď na živou otázku (api/ask je tu podvržené) se zobrazí.
Nevolá žádný model ani OpenRouter. Potřebuje: pip install playwright && playwright install chromium; síť pro CDN (D3, ikony, fonty).
Spuštění: python tools/csp_check.py"""
from __future__ import annotations

import json
import sys
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

SITE = Path(__file__).resolve().parent.parent / "site"
HEADERS = {h["key"]: h["value"] for h in json.loads((SITE / "vercel.json").read_text(encoding="utf-8"))["headers"][0]["headers"]}


class Handler(SimpleHTTPRequestHandler):
    def end_headers(self) -> None:
        for k, v in HEADERS.items():
            self.send_header(k, v)
        super().end_headers()

    def do_GET(self) -> None:
        if self.path.startswith("/_vercel/insights/"):          # tohle za nás na Vercelu doplní platforma; tady prázdný skript
            self.send_response(200)
            self.send_header("Content-Type", "text/javascript")
            self.end_headers()
            return
        super().do_GET()

    def log_message(self, *a: object) -> None:
        pass


def main() -> int:
    from playwright.sync_api import sync_playwright
    srv = ThreadingHTTPServer(("127.0.0.1", 0), partial(Handler, directory=str(SITE)))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_address[1]}/"
    data = json.loads((SITE / "data.json").read_text(encoding="utf-8"))["questions"][0]
    mock = {"q": "Kolik týdnů dovolené mám za rok?", "rewritten": data["rewritten"], "hits": data["hits"], "trace": data["trace"],
            "answer": "Nejméně 4 týdny v kalendářním roce [1]. MOCK-ODPOVED-CSP", "remaining": 9}
    problems: list[str] = []
    with sync_playwright() as p:
        b = p.chromium.launch()
        pg = b.new_page()
        pg.add_init_script("window.__csp=[];document.addEventListener('securitypolicyviolation',e=>window.__csp.push(e.violatedDirective+' '+e.blockedURI))")
        pg.on("console", lambda m: problems.append("console " + m.text) if "Content Security Policy" in m.text or "Refused" in m.text else None)
        pg.on("pageerror", lambda e: problems.append(f"pageerror {e}"))
        pg.route("**/api/ask", lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps(mock)))
        resp = pg.goto(base, wait_until="networkidle")
        assert resp is not None
        got = resp.headers
        for k in HEADERS:
            if got.get(k.lower()) != HEADERS[k]:
                problems.append(f"missing header {k}")
        pg.wait_for_selector("#liveQ")
        n_icons = pg.evaluate("document.querySelectorAll('.ph').length")
        icon_font = pg.evaluate("getComputedStyle(document.querySelector('.ph'),'::before').fontFamily")
        has_d3 = pg.evaluate("typeof d3 !== 'undefined'")
        pg.fill("#liveQ", mock["q"])
        pg.click("#liveBtn")
        pg.get_by_text("MOCK-ODPOVED-CSP").first.wait_for(timeout=30000)      # lokátor, ne wait_for_function (to samo je eval a CSP ho správně zablokuje)
        pg.wait_for_timeout(500)
        viol = pg.evaluate("window.__csp")
        problems += [f"violation {v}" for v in viol]
        print(f"ikon: {n_icons}, font ikon: {icon_font}, d3: {has_d3}, mock odpoved vykreslena: ano, porušení CSP: {len(viol)}")
        if not has_d3:
            problems.append("d3 se nenačetlo")
        b.close()
    print("PROBLEMY:" if problems else "OK: žádná porušení CSP", *problems, sep="\n")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
