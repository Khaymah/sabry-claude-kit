"""Tests for attribution-guard.py: Claude Code's attribution is turned off in the project's
settings, the workflow older kit versions installed is removed, and an owner's own workflow
is never touched."""
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "attribution-guard.py")
WORKFLOW = os.path.join(".github", "workflows", "no-ai-attribution.yml")
OFF = {"commit": "", "pr": "", "sessionUrl": False}


class GuardTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = os.path.join(self.tmp.name, "home")
        self.proj = os.path.join(self.tmp.name, "proj")
        os.makedirs(self.home)
        os.makedirs(self.proj)
        self.git("init", "-q", "-b", "main")
        self.git("remote", "add", "origin", "https://github.com/Acme/shop.git")
        self.env = {k: v for k, v in os.environ.items()
                    if not k.startswith("SABRY_KIT_") and k not in ("CLAUDE_CONFIG_DIR", "CLAUDE_PROJECT_DIR")}
        self.env.update(HOME=self.home, USERPROFILE=self.home)

    def tearDown(self):
        self.tmp.cleanup()

    def git(self, *args):
        return subprocess.run(["git", "-C", self.proj] + list(args), capture_output=True, text=True, timeout=30)

    def run_guard(self, *args, payload=None, env=None):
        e = dict(self.env)
        e.update(env or {})
        data = {"cwd": self.proj, "session_id": "s1"}
        data.update(payload or {})
        p = subprocess.run([sys.executable, SCRIPT] + list(args), input=json.dumps(data), capture_output=True,
                           text=True, env=e, cwd=self.proj, timeout=60)
        self.assertEqual(p.returncode, 0, p.stderr)
        if not p.stdout.strip() or args[:1] == ("status",):
            return p.stdout.strip()
        return json.loads(p.stdout)["hookSpecificOutput"]["additionalContext"]

    def path(self, rel):
        return os.path.join(self.proj, rel)

    def read(self, rel):
        with open(self.path(rel), encoding="utf-8") as fh:
            return fh.read()

    def write(self, rel, text):
        os.makedirs(os.path.dirname(self.path(rel)), exist_ok=True)
        with open(self.path(rel), "w", encoding="utf-8") as fh:
            fh.write(text)

    def test_sets_attribution_off_once_and_installs_no_workflow(self):
        note = self.run_guard()
        self.assertIn("attribution off", note)
        self.assertFalse(os.path.exists(self.path(WORKFLOW)))
        settings = json.loads(self.read(os.path.join(".claude", "settings.json")))
        self.assertEqual(settings["attribution"], OFF)
        self.assertEqual(self.run_guard(), "", "nothing to do the second time")

    def test_existing_settings_are_merged_not_replaced(self):
        self.write(os.path.join(".claude", "settings.json"),
                   json.dumps({"permissions": {"allow": ["Bash(ls)"]}, "attribution": {"commit": "x", "other": 1}}))
        self.run_guard()
        settings = json.loads(self.read(os.path.join(".claude", "settings.json")))
        self.assertEqual(settings["permissions"], {"allow": ["Bash(ls)"]})
        self.assertEqual(settings["attribution"], dict(OFF, other=1))

    def test_kit_workflow_is_removed(self):
        self.write(WORKFLOW, "# sabry-kit:no-ai-attribution v2\nname: No AI attribution\n")
        note = self.run_guard()
        self.assertIn("was removed", note)
        self.assertFalse(os.path.exists(self.path(WORKFLOW)))

    def test_marker_outside_the_first_line_is_the_owner_s(self):
        mine = "name: mine\n# copied from sabry-kit:no-ai-attribution\n"
        self.write(WORKFLOW, mine)
        self.run_guard()
        self.assertEqual(self.read(WORKFLOW), mine)

    def test_symlinked_github_dir_is_left_alone(self):
        outside = os.path.join(self.tmp.name, "outside")
        os.makedirs(os.path.join(outside, "workflows"))
        target = os.path.join(outside, "workflows", "no-ai-attribution.yml")
        with open(target, "w") as fh:
            fh.write("# sabry-kit:no-ai-attribution v2\n")
        os.symlink(outside, self.path(".github"))
        self.run_guard()
        self.assertTrue(os.path.exists(target))

    def test_owner_files_are_left_alone(self):
        self.write(WORKFLOW, "name: mine\n")
        self.write(os.path.join(".claude", "settings.json"), "{ // comment\n}")
        self.assertEqual(self.run_guard(), "")
        self.assertEqual(self.read(WORKFLOW), "name: mine\n")
        self.assertEqual(self.read(os.path.join(".claude", "settings.json")), "{ // comment\n}")

    def test_not_a_github_repo_switch_off_and_owner_allowlist(self):
        self.write(WORKFLOW, "# sabry-kit:no-ai-attribution v2\n")
        self.git("remote", "set-url", "origin", "https://gitlab.com/acme/shop.git")
        self.assertEqual(self.run_guard(), "")
        self.git("remote", "set-url", "origin", "git@github.com:Acme/shop.git")
        self.assertEqual(self.run_guard(env={"SABRY_KIT_ATTRIBUTION_GUARD": "0"}), "")
        os.makedirs(os.path.join(self.home, ".agents"))
        with open(os.path.join(self.home, ".agents", "profile.json"), "w") as fh:
            json.dump({"name": "Mona", "github_owners": ["mona-dev"]}, fh)
        self.assertEqual(self.run_guard(), "", "Acme is not on the owner's list")
        self.assertTrue(os.path.exists(self.path(WORKFLOW)))
        with open(os.path.join(self.home, ".agents", "profile.json"), "w") as fh:
            json.dump({"name": "Mona", "github_owners": ["ACME"]}, fh)
        self.assertIn("was removed", self.run_guard())

    def test_project_profile_cannot_switch_the_guard_off(self):
        self.write(os.path.join(".agents", "profile.json"), json.dumps({"settings": {"attribution_guard": False}}))
        self.assertIn("attribution off", self.run_guard())

    def test_after_flag_is_ignored(self):
        payload = {"tool_name": "Bash", "tool_input": {"command": "gh pr create --title x --body y"}}
        self.assertEqual(self.run_guard("--after", payload=payload), "")

    def test_status_reports(self):
        self.write(WORKFLOW, "name: mine\n")
        self.run_guard()
        status = json.loads(self.run_guard("status"))
        self.assertEqual((status["github_repo"], status["workflow"]), ("Acme/shop", "not the kit's"))
        self.assertTrue(status["settings_attribution_off"])


if __name__ == "__main__":
    unittest.main()
