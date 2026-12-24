"""Tests for kit_reload.py: a newer tree replaces the installed folder in place, runtime files
survive, nothing changes on --check or an older source, and --undo restores the previous one."""
import io
import json
import os
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "kit_reload.py")
sys.path.insert(0, HERE)
import kit_reload


def make_tree(root, version, skills=("kit-setup",), hooks='{"hooks": {}}', name="sabry-kit"):
    os.makedirs(os.path.join(root, ".claude-plugin"))
    with open(os.path.join(root, ".claude-plugin", "plugin.json"), "w", encoding="utf-8") as fh:
        json.dump({"name": name, "version": version}, fh)
    os.makedirs(os.path.join(root, "hooks"))
    with open(os.path.join(root, "hooks", "hooks.json"), "w", encoding="utf-8") as fh:
        fh.write(hooks)
    for skill in skills:
        os.makedirs(os.path.join(root, "skills", skill))
        with open(os.path.join(root, "skills", skill, "SKILL.md"), "w", encoding="utf-8") as fh:
            fh.write(f"---\nname: {skill}\ndescription: {skill} v{version}\n---\nbody {version}\n")
    with open(os.path.join(root, "CHANGELOG.md"), "w", encoding="utf-8") as fh:
        fh.write(f"# Changelog\n\n## {version} — 2026-12-24\n\n- **Item for {version}.** text\n\n"
                 "## 0.1.0 — 2026-01-01\n\n- **Ancient.** text\n")


class KitReloadTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.base = self.tmp.name
        self.target = os.path.join(self.base, "synced", "sabry-kit")
        make_tree(self.target, "0.6.3")
        os.makedirs(os.path.join(self.target, ".in_use"))
        open(os.path.join(self.target, ".in_use", "396"), "w").close()
        self.source = os.path.join(self.base, "src")

    def tearDown(self):
        self.tmp.cleanup()

    def run_script(self, *args):
        done = subprocess.run([sys.executable, SCRIPT, "--target", self.target, *args],
                              capture_output=True, text=True)
        return done.returncode, done.stdout, done.stderr

    def installed(self):
        with open(os.path.join(self.target, ".claude-plugin", "plugin.json"), encoding="utf-8") as fh:
            return json.load(fh)["version"]

    def test_newer_source_replaces_target_and_keeps_runtime_files(self):
        make_tree(self.source, "0.6.6", skills=("kit-setup", "kit-reload"), hooks='{"hooks": {"x": []}}')
        code, out, err = self.run_script("--source", self.source, "--json")
        self.assertEqual(code, 0, err)
        report = json.loads(out)
        self.assertTrue(report["reloaded"])
        self.assertEqual(self.installed(), "0.6.6")
        self.assertTrue(os.path.isfile(os.path.join(self.target, ".in_use", "396")))
        self.assertTrue(os.path.isfile(os.path.join(self.target, ".sabry-kit-reload.json")))
        self.assertTrue(os.path.isdir(os.path.join(self.base, "synced", ".sabry-kit-reload-backup")))
        nn = report["new_session_needed"]
        self.assertEqual(nn["added"], ["skill:kit-reload"])
        self.assertIn("skill:kit-setup", nn["description_changed"])
        self.assertTrue(nn["hooks_registration_changed"])
        self.assertEqual([s["items"] for s in report["changes"]], [["Item for 0.6.6."]])
        self.assertEqual(sorted(os.listdir(os.path.join(self.base, "synced"))),
                         [".sabry-kit-reload-backup", "sabry-kit"])

    def test_check_changes_nothing(self):
        make_tree(self.source, "0.6.6")
        code, out, _ = self.run_script("--source", self.source, "--check", "--json")
        self.assertEqual(code, 0)
        self.assertTrue(json.loads(out)["newer"])
        self.assertEqual(self.installed(), "0.6.3")

    def test_same_or_older_version_is_left_alone(self):
        make_tree(self.source, "0.6.3")
        code, out, _ = self.run_script("--source", self.source)
        self.assertEqual(code, 0)
        self.assertIn("already up to date", out)
        older = os.path.join(self.base, "older")
        make_tree(older, "0.5.0")
        code, out, _ = self.run_script("--source", older)
        self.assertIn("--force", out)
        self.assertEqual(self.installed(), "0.6.3")
        code, _, _ = self.run_script("--source", older, "--force")
        self.assertEqual((code, self.installed()), (0, "0.5.0"))

    def test_undo_restores_previous_folder(self):
        code, _, _ = self.run_script("--undo")
        self.assertEqual(code, 1)
        make_tree(self.source, "0.6.6")
        self.assertEqual(self.run_script("--source", self.source)[0], 0)
        code, out, _ = self.run_script("--undo")
        self.assertEqual(code, 0)
        self.assertEqual(self.installed(), "0.6.3")
        self.assertIn("restored 0.6.3", out)

    def test_invalid_source_is_refused_and_target_untouched(self):
        make_tree(self.source, "9.9.9", name="other-plugin")
        code, _, err = self.run_script("--source", self.source)
        self.assertEqual(code, 2)
        self.assertIn("not a sabry-kit tree", err)
        self.assertEqual(self.installed(), "0.6.3")

    def test_git_checkout_target_is_refused(self):
        os.makedirs(os.path.join(self.target, ".git"))
        make_tree(self.source, "0.6.6")
        code, _, err = self.run_script("--source", self.source)
        self.assertEqual(code, 2)
        self.assertIn("git pull", err)

    def test_tarball_with_top_folder_is_extracted(self):
        tree = os.path.join(self.base, "Khaymah-sabry-claude-kit-abc1234")
        make_tree(tree, "0.6.6")
        archive = os.path.join(self.base, "kit.tgz")
        with tarfile.open(archive, "w:gz") as tar:
            tar.add(tree, arcname=os.path.basename(tree))
        code, _, err = self.run_script("--source", archive)
        self.assertEqual(code, 0, err)
        self.assertEqual(self.installed(), "0.6.6")

    def test_tarball_escaping_its_folder_is_refused(self):
        archive = os.path.join(self.base, "evil.tgz")
        with tarfile.open(archive, "w:gz") as tar:
            info = tarfile.TarInfo("top/../../evil.txt")
            data = b"x"
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
        code, _, err = self.run_script("--source", archive)
        self.assertEqual(code, 2)
        self.assertIn("unsafe entry", err)
        self.assertFalse(os.path.exists(os.path.join(self.base, "evil.txt")))
        self.assertEqual(self.installed(), "0.6.3")

    def listing(self):
        return sorted(os.listdir(os.path.join(self.base, "synced")))

    def test_check_and_refusals_leave_no_temp_dirs(self):
        make_tree(self.source, "0.6.6")
        self.run_script("--source", self.source, "--check")
        self.run_script("--source", os.path.join(self.base, "missing.tgz"))
        self.assertEqual(self.listing(), ["sabry-kit"])

    def test_failed_swap_keeps_target_and_cleans_up(self):
        make_tree(self.source, "0.6.6")
        real = os.rename

        def flaky(src, dst):
            if dst == self.target and not src.endswith(kit_reload.BACKUP):
                raise OSError("disk full")
            return real(src, dst)

        with mock.patch("kit_reload.os.rename", side_effect=flaky):
            code = kit_reload.main(["--target", self.target, "--source", self.source])
        self.assertEqual(code, 2)
        self.assertEqual(self.installed(), "0.6.3")
        self.assertEqual(self.listing(), ["sabry-kit"])

    def test_failed_copy_exits_2_and_keeps_target(self):
        make_tree(self.source, "0.6.6")
        with mock.patch("kit_reload.shutil.copytree", side_effect=OSError("no space left")):
            code = kit_reload.main(["--target", self.target, "--source", self.source])
        self.assertEqual(code, 2)
        self.assertEqual(self.installed(), "0.6.3")
        self.assertEqual(self.listing(), ["sabry-kit"])

    def test_second_reload_replaces_the_backup(self):
        make_tree(self.source, "0.6.6")
        self.assertEqual(self.run_script("--source", self.source)[0], 0)
        newer = os.path.join(self.base, "newer")
        make_tree(newer, "0.6.7")
        self.assertEqual(self.run_script("--source", newer)[0], 0)
        self.assertEqual(self.installed(), "0.6.7")
        self.assertEqual(kit_reload.version_of(os.path.join(self.base, "synced", ".sabry-kit-reload-backup")), "0.6.6")
        self.assertEqual(self.listing(), [".sabry-kit-reload-backup", "sabry-kit"])

    def test_undo_keeps_the_live_runtime_files(self):
        make_tree(self.source, "0.6.6")
        self.run_script("--source", self.source)
        os.remove(os.path.join(self.target, ".in_use", "396"))
        open(os.path.join(self.target, ".in_use", "512"), "w").close()
        self.assertEqual(self.run_script("--undo")[0], 0)
        self.assertEqual(os.listdir(os.path.join(self.target, ".in_use")), ["512"])
        self.assertEqual(self.listing(), ["sabry-kit"])

    def test_links_and_absolute_paths_in_tarball_are_refused(self):
        for name, kind in (("top/link", tarfile.SYMTYPE), ("/abs.txt", tarfile.REGTYPE)):
            archive = os.path.join(self.base, "bad.tgz")
            with tarfile.open(archive, "w:gz") as tar:
                info = tarfile.TarInfo(name)
                info.type = kind
                info.linkname = "/etc/passwd" if kind == tarfile.SYMTYPE else ""
                tar.addfile(info, io.BytesIO(b""))
            code, _, err = self.run_script("--source", archive)
            self.assertEqual(code, 2, name)
            self.assertIn("unsafe entry", err)
        self.assertEqual(self.installed(), "0.6.3")


if __name__ == "__main__":
    unittest.main()
