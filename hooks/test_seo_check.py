"""Tests for skills/project-audit/scripts/seo-check.mjs against a local HTTP server."""
import http.server
import json
import os
import shutil
import subprocess
import threading
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(os.path.dirname(HERE), "skills", "project-audit", "scripts", "seo-check.mjs")
NODE = shutil.which("node")

BODY = "<p>" + "Handmade leather wallets cut and stitched in Cairo, shipped across Egypt in two days. " * 4 + "</p>"
GOOD = """<!doctype html><html lang="ar" dir="rtl"><head>
<title>محفظة جلد طبيعي بني &#x27;أصلي&#x27; | Jild</title>
<meta name="description" content="محفظة جلد طبيعي مخيطة يدوياً في القاهرة، بتتشحن لكل محافظات مصر خلال يومين مع ضمان سنة كاملة.">
<link rel="canonical" href="{origin}/ar/products/wallet">
<link rel="alternate" hreflang="ar" href="{origin}/ar/products/wallet">
<link rel="alternate" hreflang="en" href="{origin}/en/products/wallet">
<link rel="alternate" hreflang="x-default" href="{origin}/ar/products/wallet">
<meta property="og:title" content="محفظة جلد طبيعي">
<meta property="og:image" content="{origin}/og/wallet.png">
<script type="application/ld+json">{{"@context":"https://schema.org","@type":"Product","name":"Wallet"}}</script>
</head><body><h1>محفظة جلد طبيعي</h1>""" + BODY + """<img src="a.jpg" alt="محفظة"></body></html>"""
SPA = """<!doctype html><html><head><title>App</title><meta name="robots" content="noindex"></head>
<body><div id="root"></div><script src="/main.js"></script></body></html>"""
ROBOTS = "User-agent: *\nDisallow: /admin\nSitemap: {origin}/sitemap.xml\n"
SITEMAP = '<?xml version="1.0"?><urlset><url><loc>{origin}/ar/products/wallet</loc></url></urlset>'


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        origin = f"http://127.0.0.1:{self.server.server_port}"
        pages = {"/ar/products/wallet": GOOD, "/spa": SPA, "/robots.txt": ROBOTS, "/sitemap.xml": SITEMAP}
        body = pages.get(self.path)
        if body is None:
            self.send_response(404)
            self.end_headers()
            return
        data = body.format(origin=origin).encode("utf-8")
        self.send_response(200)
        self.send_header("content-type", "text/html; charset=utf-8")
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass


@unittest.skipUnless(NODE, "node not installed")
class SeoCheckTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        cls.origin = f"http://127.0.0.1:{cls.server.server_port}"
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()

    def run_check(self, path):
        env = {k: v for k, v in os.environ.items() if k.lower() not in ("http_proxy", "https_proxy", "all_proxy", "node_use_env_proxy")}
        p = subprocess.run([NODE, SCRIPT, self.origin + path, "--json"], capture_output=True, text=True, timeout=60, env=env)
        return p.returncode, json.loads(p.stdout)

    def levels(self, report):
        return {r["Check"]: r["Level"] for r in report["Pages"][0]["Rows"]}

    def test_good_page_passes(self):
        code, report = self.run_check("/ar/products/wallet")
        levels = self.levels(report)
        self.assertEqual(code, 0, report)
        for check in ("title", "meta description", "h1", "canonical", "html dir", "JSON-LD", "hreflang",
                      "Content in server HTML", "Listed in sitemap", "Indexable"):
            self.assertEqual(levels.get(check), "pass", check)

    def test_client_rendered_noindex_page_fails(self):
        code, report = self.run_check("/spa")
        levels = self.levels(report)
        self.assertEqual(code, 1)
        for check in ("Indexable", "Content in server HTML", "canonical", "meta description", "h1", "html lang"):
            self.assertEqual(levels.get(check), "fail", check)

    def test_entities_decoded_in_title(self):
        _, report = self.run_check("/ar/products/wallet")
        title = next(r["Value"] for r in report["Pages"][0]["Rows"] if r["Check"] == "title")
        self.assertIn("'أصلي'", title)
        self.assertNotIn("&#x27;", title)

    def test_missing_page_fails_on_status(self):
        code, report = self.run_check("/gone")
        self.assertEqual(code, 1)
        self.assertEqual(self.levels(report)["HTTP status"], "fail")


if __name__ == "__main__":
    unittest.main()
