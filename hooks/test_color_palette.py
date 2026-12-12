"""Tests for skills/color-palette/scripts/palette.py: WCAG contrast is exact, the label colour is the readable one,
required checks gate the exit code, placement says where the accent can live, and tokens and preview are emitted."""
import importlib.util
import os
import subprocess
import sys
import tempfile
import unittest

KIT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SKILL = os.path.join(KIT, "skills", "color-palette")
SCRIPT = os.path.join(SKILL, "scripts", "palette.py")
TEMPLATE = os.path.join(SKILL, "assets", "preview.html")
PRESETS = [("#0A090E", "#11B8A5", "#F5B942"), ("#1B2435", "#9BA4B3", "#3DFF8B"), ("#F2EAD7", "#212B46", "#FF3B3B"),
           ("#0D5A48", "#F1EAD7", "#FFD60A"), ("#E3D6C5", "#4A583C", "#FF8F3A"), ("#5D2DFF", "#FFFFFF", "#E4F23A")]


def module():
    spec = importlib.util.spec_from_file_location("palette", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


P = module()


def run(*args):
    return subprocess.run([sys.executable, "-I", SCRIPT, *args], capture_output=True, text=True, encoding="utf-8")


class PaletteTest(unittest.TestCase):
    def test_contrast_matches_wcag(self):
        self.assertAlmostEqual(P.contrast("#000000", "#FFFFFF"), 21.0, places=2)
        self.assertAlmostEqual(P.contrast("#FFFFFF", "#FFFFFF"), 1.0, places=2)
        self.assertAlmostEqual(P.contrast("#777777", "#FFFFFF"), 4.48, places=2)

    def test_label_is_the_readable_one(self):
        self.assertEqual(P.on_color("#FF3B3B"), "#111111")
        self.assertEqual(P.on_color("#212B46"), "#FFFFFF")
        self.assertEqual(P.on_color("#FFD60A"), "#111111")

    def test_every_preset_passes_its_required_checks(self):
        for p60, p30, p10 in PRESETS:
            with self.subTest(p60):
                self.assertEqual(run(p60, p30, p10).returncode, 0)

    def test_presets_md_holds_the_same_hex_values(self):
        with open(os.path.join(SKILL, "references", "presets.md"), encoding="utf-8") as fh:
            text = fh.read()
        for colour in {c for p in PRESETS for c in p}:
            self.assertIn(f"`{colour}`", text)

    def test_unreadable_palette_fails(self):
        r = run("#FFFFFF", "#F4F4F4", "#FFFF00")
        self.assertEqual(r.returncode, 1)
        self.assertIn("FAIL", r.stdout)
        self.assertIn("10 pops on at least one surface", r.stdout)

    def test_placement_names_the_host_surface(self):
        rows = {r["check"]: r for r in P.evaluate("#E3D6C5", "#4A583C", "#FF8F3A")}
        self.assertFalse(rows["10 pops on 60"]["pass"])
        self.assertTrue(rows["10 pops on 30"]["pass"])
        self.assertEqual(P.status(rows["10 pops on 60"]), "AVOID")
        self.assertEqual(P.status(rows["10 pops on 30"]), "USE")

    def test_highlight_falls_back_when_accent_is_too_faint(self):
        self.assertEqual(P.tokens("#0A090E", "#11B8A5", "#F5B942")["highlight"], "#F5B942")
        self.assertEqual(P.tokens("#E3D6C5", "#4A583C", "#FF8F3A")["highlight"], "#4A583C")

    def test_bad_hex_is_refused(self):
        for bad in ("#FFF", "red", "#GGGGGG", "#12345678"):
            with self.subTest(bad):
                self.assertEqual(run(bad, "#000000", "#FFD60A").returncode, 2)

    def test_tokens_and_preview_are_written(self):
        with tempfile.TemporaryDirectory() as tmp:
            css, html = os.path.join(tmp, "t.css"), os.path.join(tmp, "p.html")
            r = run("#0D5A48", "#F1EAD7", "#FFD60A", "--name", "<script>x</script>", "--css", css,
                    "--preview", html, "--template", TEMPLATE)
            self.assertEqual(r.returncode, 0, r.stderr)
            with open(css, encoding="utf-8") as fh:
                c = fh.read()
            self.assertIn("--primary: #FFD60A;", c)
            self.assertIn("--color-primary: var(--primary);", c)
            with open(html, encoding="utf-8") as fh:
                h = fh.read()
            self.assertNotIn("{{", h)
            self.assertNotIn("<script>x</script>", h)
            self.assertIn("#0D5A48", h)

    def test_preview_without_template_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(run("#0D5A48", "#F1EAD7", "#FFD60A", "--preview", os.path.join(tmp, "p.html")).returncode, 2)


if __name__ == "__main__":
    unittest.main()
