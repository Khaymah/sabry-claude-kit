"""Tests for skills/kit-project/render.py: an unfinished document is refused, a section can be
taken alone, the text cannot inject markup, Arabic and English each get their direction, and
the PDF comes out when a browser exists. A copy to sign prints its open fields as blanks, an
old file at the target never passes for a new one, and the quote skill keeps what the renderer borrows."""
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

KIT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPT = os.path.join(KIT, "skills", "kit-project", "render.py")
QUOTE = os.path.join(KIT, "skills", "quote")
TEMPLATES = os.path.join(KIT, "skills", "kit-project", "templates")
DOC = """# QA and acceptance — مشروع العيادة

- Goal: العيادة تبعت تذكير على WhatsApp تلقائيًا.
- Version and date: v1.0, 2026-12-26

## Open bugs

| Bug | Severity |
|---|---|
| الفاتورة بتتكرر | high |

## UAT acceptance (client)

1. العميل جرّب `POST /appointments` ووافق.
7. الموعد بيتحفظ **فعلاً**.

- [x] تم التوقيع
- [ ] <script>alert(1)</script>

```text
TBD inside a closed block is a sample, not a gap
```

## Sign-off

Accepted by: Sara Demo
"""


def quote_module():
    spec = importlib.util.spec_from_file_location("quote_render", os.path.join(QUOTE, "render.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class RenderTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = os.path.join(self.tmp.name, "home")
        os.makedirs(os.path.join(self.home, ".agents", "quote"))
        self.env = {k: v for k, v in os.environ.items() if k not in ("CLAUDE_CONFIG_DIR",)}
        self.env.update(HOME=self.home, USERPROFILE=self.home)
        self.out = os.path.join(self.tmp.name, "out")

    def tearDown(self):
        self.tmp.cleanup()

    def identities(self, data):
        with open(os.path.join(self.home, ".agents", "quote", "identities.json"), "w", encoding="utf-8") as fh:
            json.dump(data, fh)

    def write(self, text, name="06-qa.md"):
        path = os.path.join(self.tmp.name, name)
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(text)
        return path

    def run_cli(self, *args):
        return subprocess.run([sys.executable, SCRIPT, *args], capture_output=True, text=True, env=self.env,
                              timeout=240)

    def html(self, text, *args, name="06-qa.md"):
        result = self.run_cli(self.write(text, name), "--out", self.out, "--html-only", *args)
        self.assertEqual(result.returncode, 0, result.stderr)
        with open(json.loads(result.stdout)["html"], encoding="utf-8") as fh:
            return fh.read().split("</style>", 1)[1]

    def test_whole_document_keeps_its_order_and_escapes_everything(self):
        body = self.html(DOC)
        self.assertIn('<html lang="ar" dir="rtl">', self.run_and_read(DOC))
        order = [body.index(t) for t in ("مشروع العيادة", "Open bugs", "UAT acceptance", "Sign-off")]
        self.assertEqual(order, sorted(order))
        self.assertIn('<table class="grid"><thead><tr><th><span dir="ltr">Bug</span></th>', body)
        self.assertIn("<td>الفاتورة بتتكرر</td>", body)
        self.assertIn('<li value="7">', body, "a numbered item keeps its number")
        self.assertIn('<code dir="ltr">POST /appointments</code>', body)
        self.assertIn("<strong>فعلاً</strong>", body)
        self.assertIn('<li class="box">☑ ', body)
        self.assertIn("☐ ", body)
        self.assertNotIn("<script>", body)
        self.assertIn("&lt;script&gt;alert(1)&lt;/script&gt;", body)
        self.assertIn("TBD inside a closed block", body, "a closed code block is shown as it is")
        self.assertNotIn("(client)", body, "the template's type tag is not for the client")

    def run_and_read(self, text):
        result = self.run_cli(self.write(text), "--out", self.out, "--html-only")
        with open(json.loads(result.stdout)["html"], encoding="utf-8") as fh:
            return fh.read()

    def test_one_section_alone(self):
        body = self.html(DOC, "--section", "uat acceptance")
        self.assertIn("مشروع العيادة", body, "the title stays")
        self.assertIn("POST /appointments", body)
        self.assertNotIn("Open bugs", body)
        self.assertNotIn("Sign-off", body)
        self.assertTrue(os.path.isfile(os.path.join(self.out, "06-qa-uat-acceptance.html")))
        rest = self.html(DOC, "--skip", "Open bugs", "--skip", "sign-off")
        self.assertIn("UAT acceptance", rest)
        self.assertNotIn("Open bugs", rest)
        self.assertNotIn("Sara Demo", rest)
        two = self.html(DOC, "--section", "Sign-off", "--section", "UAT acceptance (client)")
        self.assertLess(two.index("UAT acceptance"), two.index("Sign-off"), "document order, not argument order")
        missing = self.run_cli(self.write(DOC), "--section", "Invoices", "--check")
        self.assertEqual(missing.returncode, 2)
        self.assertIn("UAT acceptance (client)", missing.stderr, "the headings are listed")

    def test_unfinished_document_is_refused(self):
        draft = DOC.replace("Accepted by: Sara Demo", "Accepted by: TBD (name)")
        refused = self.run_cli(self.write(draft), "--out", self.out)
        self.assertEqual(refused.returncode, 2)
        self.assertIn("TBD: Accepted by: TBD (name)", refused.stderr)
        self.assertFalse(os.path.exists(self.out), "nothing is written")
        self.assertEqual(self.run_cli(self.write(draft), "--section", "Open bugs", "--check").returncode, 0,
                         "a gap outside the chosen section does not stop it")
        titled = self.run_cli(self.write(DOC.replace("مشروع العيادة", "TBD (project name)")), "--section", "Open bugs",
                              "--check")
        self.assertEqual(titled.returncode, 2, "the title is printed on every copy")
        self.assertIn("TBD: # QA and acceptance", titled.stderr)
        unclosed = DOC.replace("```\n\n## Sign-off", "\n## Sign-off").replace("Sara Demo", "TBD")
        self.assertEqual(self.run_cli(self.write(unclosed), "--check").returncode, 2,
                         "a block that never closes hides nothing")
        for note in ("> Template for `Plan/Project/06-qa.md`. Closes gate G4.", "Rules: Playbooks/practices/uat.md"):
            left = self.run_cli(self.write(DOC + "\n" + note + "\n"), "--check")
            self.assertEqual(left.returncode, 2, note)
            self.assertIn("template note", left.stderr)
        self.assertEqual(self.run_cli(self.write("# Title\n\n## Empty\n"), "--section", "Empty", "--check").returncode, 0)
        for glued in ("Price: __TBD__", "السعر الـTBD", "T**B**D", "`TBD`"):
            self.assertEqual(self.run_cli(self.write(DOC + "\n" + glued + "\n"), "--check").returncode, 2, glued)
        self.assertEqual(self.run_cli(self.write("\n\n"), "--check").returncode, 2)
        self.assertEqual(self.run_cli(self.write("## No title\n\nText.\n"), "--check").returncode, 2)
        self.assertEqual(self.run_cli(os.path.join(self.tmp.name, "absent.md"), "--check").returncode, 2)
        self.assertEqual(self.run_cli(self.write("# T\n\n" + "x" * 600_000), "--check").returncode, 2)

    def filled(self, name, keep):
        """A template as a finished document, except the `TBD` fields of the sections named in `keep`."""
        with open(os.path.join(TEMPLATES, name), encoding="utf-8") as fh:
            text = "".join(line for line in fh if not line.startswith(("> ", "Rules:")))
        parts = re.split(r"(?m)^(?=## )", text)
        done = [part if part.split("\n", 1)[0][3:].strip() in keep else re.sub(r"TBD( \([^)]*\))?", "value", part)
                for part in parts]
        return self.write("".join(done), name)

    def test_copy_to_sign_prints_the_open_fields_as_blanks(self):
        cases = (("01-scope.md", ["Sign-off", "Approval record", "Offer and deposit (client)"],
                  ["--skip", "Estimate", "--skip", "Approval record", "--skip", "Offer and deposit", "--sign", "Sign-off"]),
                 ("06-qa.md", ["UAT acceptance (client)"],
                  ["--section", "UAT acceptance (client)", "--sign", "UAT acceptance"]),
                 ("09-handover.md", ["Sign-off"], ["--skip", "Final invoice", "--sign", "Sign-off"]))
        for name, keep, flags in cases:
            path = self.filled(name, keep)
            refused = self.run_cli(path, "--check", *flags[:flags.index("--sign")])
            self.assertEqual(refused.returncode, 2, f"{name}: without --sign the open fields stop the copy")
            result = self.run_cli(path, "--out", self.out, "--html-only", *flags)
            self.assertEqual(result.returncode, 0, f"{name}: {result.stderr}")
            with open(json.loads(result.stdout)["html"], encoding="utf-8") as fh:
                body = fh.read().split("</style>", 1)[1]
            self.assertIn('<span class="blank"></span>', body, name)
            self.assertNotIn("TBD", body, name)
        elsewhere = self.filled("09-handover.md", ["Sign-off", "Warranty"])
        self.assertEqual(self.run_cli(elsewhere, "--sign", "Sign-off", "--check").returncode, 2,
                         "a gap outside the section to sign still stops the copy")
        self.assertEqual(self.run_cli(elsewhere, "--sign", "Signatures", "--check").returncode, 2)

    def test_headings_keep_their_text_and_long_lines_do_not_hang(self):
        body = self.html("# Migration to C#\n\n## Issue #\n\nText.\n\n## Closed ##\n\nMore.\n")
        self.assertIn("Migration to C#", body)
        self.assertIn('<h2 class="section">Issue</h2>', body, "a closing run of # after a space is markup")
        self.assertIn('<h2 class="section">Closed</h2>', body)
        wide = "# T\n\n## a" + " " * 200_000 + "b (client)\n\n|" + " " * 100_000 + "x|\n|" + " " * 100_000 + "y\n"
        self.assertEqual(self.run_cli(self.write(wide), "--check").returncode, 0)
        self.html(wide)
        bom = self.run_cli(self.write("\ufeff# With a mark\n\nText.\n"), "--check")
        self.assertEqual(json.loads(bom.stdout)["title"], "With a mark")
        two = self.html("# T\n\n```\none\n```\n```\ntwo\n```\n")
        self.assertEqual(two.count("<pre"), 2, "two blocks side by side stay two")
        self.assertNotIn("```", two)

    def test_dates_keep_their_order_after_arabic_and_a_part_can_carry_its_own_title(self):
        text = ("# الجودة والقبول\n\n## قبول الـ UAT\n\n- فترة الاختبار: من 2026-12-07 لـ 2026-12-11 الساعة 10:30\n"
                "- النسخة 1.0.2 في 260-320 ساعة يوم 11/12/2026\n- الدعم: +20 100 123 4567 أو 010-1234-5678\n")
        body = self.html(text, "--section", "قبول الـ UAT", "--title", "قبول الـ UAT — صيدليات النور")
        self.assertIn('من <span dir="ltr">2026-12-07</span> لـ <span dir="ltr">2026-12-11</span> الساعة 10:30<', body)
        self.assertIn("النسخة 1.0.2 في 260-320 ساعة يوم 11/12/2026<", body, "these already print in order: left alone")
        self.assertIn('<span dir="ltr">+20 100 123 4567</span> أو <span dir="ltr">010-1234-5678</span>', body)
        self.assertIn('<h1 class="part">قبول الـ UAT — صيدليات النور</h1>', body)
        self.assertNotIn("الجودة والقبول", body)
        refused = self.run_cli(self.write(text), "--title", "TBD", "--check")
        self.assertEqual(refused.returncode, 2)
        self.assertIn('<code dir="ltr">2026-12-07</code>', self.html("# T\n\nيوم `2026-12-07` بالظبط.\n"))

    def test_old_file_at_the_target_never_passes_for_a_new_one(self):
        fake = shutil.which("true")
        if not fake:
            self.skipTest("no `true` command here")
        os.makedirs(self.out)
        stale = os.path.join(self.out, "06-qa.pdf")
        with open(stale, "w", encoding="utf-8") as fh:
            fh.write("OLD PDF")
        env = dict(self.env, QUOTE_CHROME=fake)
        failed = subprocess.run([sys.executable, SCRIPT, self.write(DOC), "--out", self.out], capture_output=True,
                                text=True, env=env, timeout=240)
        self.assertEqual(failed.returncode, 2, failed.stdout)
        self.assertFalse(os.path.exists(stale))
        page = os.path.join(self.out, "06-qa.html")
        self.assertTrue(os.path.isfile(page), "the page stays, to print by hand")
        os.remove(page)
        victim = os.path.join(self.tmp.name, "victim.txt")
        with open(victim, "w", encoding="utf-8") as fh:
            fh.write("keep me")
        try:
            os.symlink(victim, page)
        except (OSError, NotImplementedError):
            self.skipTest("no symlinks here")
        self.html(DOC)
        with open(victim, encoding="utf-8") as fh:
            self.assertEqual(fh.read(), "keep me", "a link at the target is replaced, not followed")

    def test_direction_follows_the_language(self):
        english = "# Handover record — Acme\n\n## Warranty\n\n- Length: 90 days\n"
        result = self.run_cli(self.write(english), "--check")
        self.assertEqual(json.loads(result.stdout)["direction"], "ltr")
        self.assertIn('<body class="ltr">', self.run_and_read(english))
        self.assertEqual(json.loads(self.run_cli(self.write(DOC), "--check").stdout)["direction"], "rtl")
        forced = self.run_cli(self.write(english), "--dir", "rtl", "--check")
        self.assertEqual(json.loads(forced.stdout)["direction"], "rtl")
        body = self.html(DOC)
        self.assertIn('<li><span dir="ltr">Version and date: v1.0, 2026-12-26</span></li>', body)
        self.assertIn("<li>Goal: العيادة", body, "a line with Arabic follows the document")

    def test_identity_comes_from_the_quote_skill_and_stays_out_of_the_kit(self):
        self.assertNotIn("letterhead\"", self.html(DOC), "no identity on file: the title alone")
        self.identities({"demo": {"name": "Demo <Studio>", "tagline": "برمجيات"}})
        page = self.run_and_read(DOC)
        self.assertIn('<div class="brand-name">Demo &lt;Studio&gt;</div>', page)
        self.assertIn("التاريخ: ", page)
        self.assertIn('content: "Demo  Studio  — QA and acceptance — مشروع العيادة · "', page[:6000])
        self.identities({"a": {"name": "First"}, "b": {"name": "Second"}})
        self.assertNotIn("brand-name\"", self.html(DOC), "several identities and none chosen")
        self.assertIn(">Second<", self.html(DOC, "--identity", "b"))
        unknown = self.run_cli(self.write(DOC), "--identity", "zzz", "--check")
        self.assertEqual(unknown.returncode, 2)
        self.assertIn("a, b", unknown.stderr)

    def test_footer_text_cannot_leave_its_css_string(self):
        page = self.run_and_read('# A "quoted" \\ title } </style><script>x</script> @import url(x) {\n\nBody text.\n')
        style = page.split("<style>", 1)[1].split("</style>", 1)[0]
        self.assertIn('content: "A  quoted    title    /style  script x /script  @import url(x) ', style)
        self.assertNotIn("<script>", page)
        self.assertEqual(page.count("</style>"), 1)

    def test_quote_skill_still_offers_what_the_renderer_borrows(self):
        mod = quote_module()
        for name in ("find_chrome", "print_pdf", "load_identities", "arabic_date", "OfferError", "ASSETS"):
            self.assertTrue(hasattr(mod, name), name)
        with open(os.path.join(QUOTE, "assets", "quote.css"), encoding="utf-8") as fh:
            css = fh.read()
        for token in ("{fonts}", "{footer}", "table.grid", "h2.section", "h1.part", "h3.group", ".letterhead",
                      ".brand-name", ".note", ".caption"):
            self.assertIn(token, css, token)

    def test_pdf_is_produced_when_a_browser_exists(self):
        if not quote_module().find_chrome() or not shutil.which("pdfinfo"):
            self.skipTest("no browser or pdfinfo here")
        self.identities({"demo": {"name": "Demo Studio"}})
        result = self.run_cli(self.write(DOC), "--out", self.out, "--section", "UAT acceptance (client)")
        self.assertEqual(result.returncode, 0, result.stderr)
        pdf = json.loads(result.stdout)["pdf"]
        self.assertTrue(pdf.endswith("06-qa-uat-acceptance-client.pdf"))
        info = subprocess.run(["pdfinfo", pdf], capture_output=True, text=True, timeout=30).stdout
        self.assertIn("A4", info)
        text = subprocess.run(["pdftotext", pdf, "-"], capture_output=True, text=True, timeout=30).stdout
        self.assertIn("POST /appointments", text)
        self.assertIn("Demo Studio", text)
        self.assertIn("1 / 1", text, "footer with page numbers")
        self.assertNotIn("Open bugs", text)
        self.assertFalse(os.path.exists(pdf[:-4] + ".html"), "the working page does not stay beside the PDF")
        beside = self.run_cli(self.write(DOC, "07-doc.md"))
        self.assertEqual(json.loads(beside.stdout)["pdf"], os.path.join(self.tmp.name, "pdf", "07-doc.pdf"))


if __name__ == "__main__":
    unittest.main()
