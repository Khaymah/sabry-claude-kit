"""Tests for kit_project.py: the state file is filtered by type and level, a gate passes only
with its documents written and its boxes ticked, gates close in order, and the session brief
shows the phase."""
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "kit_project.py")
BRIEF = os.path.join(HERE, "project-brief.py")
SKILL = os.path.join(os.path.dirname(HERE), "skills", "kit-project")
DOC_ITEM = re.compile(r"^- \[.\] `Plan/Project/([\w.-]+\.md)`", re.M)


class ProjectTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = os.path.join(self.tmp.name, "home")
        self.proj = os.path.join(self.tmp.name, "proj")
        os.makedirs(self.home)
        os.makedirs(self.proj)
        subprocess.run(["git", "init", "-q", self.proj], capture_output=True, timeout=30)
        self.env = {k: v for k, v in os.environ.items()
                    if not k.startswith("SABRY_KIT_") and k not in ("CLAUDE_CONFIG_DIR", "CLAUDE_PROJECT_DIR")}
        self.env.update(HOME=self.home, USERPROFILE=self.home)
        self.state = os.path.join(self.proj, ".agents", "project.md")

    def tearDown(self):
        self.tmp.cleanup()

    def run_cmd(self, *args, env=None):
        return subprocess.run([sys.executable, SCRIPT, *args], cwd=self.proj, env=env or self.env,
                              capture_output=True, text=True, timeout=30)

    def init(self, kind="client", level="standard", *extra):
        p = self.run_cmd("init", "--type", kind, "--level", level, "--name", "Acme CRM", *extra)
        self.assertEqual(p.returncode, 0, p.stderr)

    def read(self):
        with open(self.state, encoding="utf-8") as fh:
            return fh.read()

    def section(self, gate):
        return re.search(r"^## %s\b.*?(?=^## |\Z)" % gate, self.read(), re.M | re.S).group(0)

    def write_doc(self, name, text="# Document\n\nDecided and written.\n"):
        path = os.path.join(self.proj, "Plan", "Project", name)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(text)

    def satisfy(self, gate, documents=True):
        section = self.section(gate)
        if documents:
            for name in DOC_ITEM.findall(section):
                self.write_doc(name)
        text = self.read().replace(section, re.sub(r"^- \[ \] (?!`)", "- [x] ", section, flags=re.M))
        with open(self.state, "w", encoding="utf-8") as fh:
            fh.write(text)

    def brief(self, env=None):
        p = subprocess.run([sys.executable, BRIEF], input=json.dumps({"cwd": self.proj}), cwd=self.proj,
                           env=env or self.env, capture_output=True, text=True, timeout=30)
        self.assertEqual(p.returncode, 0, p.stderr)
        return json.loads(p.stdout)["hookSpecificOutput"]["additionalContext"] if p.stdout.strip() else ""

    def test_minimum_needs_four_documents(self):
        self.init("client", "minimum")
        self.assertEqual(DOC_ITEM.findall(self.read()),
                         ["00-brief.md", "01-scope.md", "03-plan.md", "07-release.md"])

    def test_standard_client_gets_every_document(self):
        self.init("client", "standard")
        self.assertEqual(len(DOC_ITEM.findall(self.read())), 10)
        self.assertIn("09-handover.md", self.read())

    def test_items_follow_the_type(self):
        self.init("product", "advanced")
        text = self.read()
        self.assertNotIn("09-handover.md", text)
        self.assertNotIn("deposit", text)
        self.assertIn("stop rule", text)
        self.assertIn("- Type: product", text)
        self.assertEqual(len(re.findall(r"^## G\d ", text, re.M)), 6)

    def test_init_refuses_an_existing_state(self):
        self.init()
        before = self.read()
        p = self.run_cmd("init", "--type", "product", "--level", "minimum")
        self.assertEqual(p.returncode, 1)
        self.assertEqual(self.read(), before)

    def test_check_lists_what_is_missing(self):
        self.init("client", "minimum")
        p = self.run_cmd("check", "G1")
        self.assertEqual(p.returncode, 1)
        self.assertIn("`Plan/Project/00-brief.md` is not written", p.stdout)
        self.assertIn("Verdict recorded", p.stdout)

    def test_tbd_blocks_a_gate_outside_code_blocks_only(self):
        self.init("client", "minimum")
        self.satisfy("G1")
        self.write_doc("00-brief.md", "# Brief\n\nBudget: TBD\n")
        p = self.run_cmd("gate", "G1", "--approve")
        self.assertEqual(p.returncode, 1)
        self.assertIn("still holds TBD", p.stderr)
        self.assertNotIn("passed", self.section("G1"))
        self.write_doc("00-brief.md", "# Brief\n\nBudget: 120K\n\n```\nTBD inside an example\n```\n")
        self.assertEqual(self.run_cmd("gate", "G1", "--approve").returncode, 0)

    def test_open_box_blocks_a_gate(self):
        self.init("client", "minimum")
        self.write_doc("00-brief.md")
        p = self.run_cmd("gate", "G1", "--approve")
        self.assertEqual(p.returncode, 1)
        self.assertIn("decision maker", p.stderr)

    def test_empty_document_is_not_written(self):
        self.init("client", "minimum")
        self.satisfy("G1")
        self.write_doc("00-brief.md", "\n\n")
        self.assertEqual(self.run_cmd("check", "G1").returncode, 1)

    def test_passing_a_gate_moves_the_phase(self):
        self.init("client", "minimum")
        self.satisfy("G1")
        p = self.run_cmd("gate", "G1", "--approve")
        self.assertEqual(p.returncode, 0, p.stderr)
        head = self.section("G1").splitlines()[0]
        self.assertRegex(head, r"^## G1 Go / No-Go — passed \d{4}-\d{2}-\d{2}$")
        self.assertIn("- [x] `Plan/Project/00-brief.md`", self.section("G1"))
        status = json.loads(self.run_cmd("status", "--json").stdout)
        self.assertEqual(status["phase"], {"number": 2, "of": 6, "name": "Scope", "gate": "G2"})
        self.assertEqual(status["gates"][0]["state"], "passed")
        self.assertEqual(self.run_cmd("gate", "G1", "--approve").returncode, 1)

    def test_gates_close_in_order(self):
        self.init("client", "minimum")
        self.satisfy("G2")
        p = self.run_cmd("gate", "G2", "--approve")
        self.assertEqual(p.returncode, 1)
        self.assertIn("G1 is still open", p.stderr)
        self.assertEqual(self.run_cmd("gate", "G2", "--waive", "owner said skip").returncode, 1)

    def test_waive_records_the_reason(self):
        self.init("product", "minimum")
        self.assertEqual(self.run_cmd("gate", "G1", "--waive", "  ").returncode, 1)
        p = self.run_cmd("gate", "G1", "--waive", "idea validated\nlast year")
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertRegex(self.section("G1").splitlines()[0], r"— waived \d{4}-\d{2}-\d{2}: idea validated last year$")
        self.assertIn("- [ ] `Plan/Project/00-brief.md`", self.section("G1"))
        self.assertIn("G1 Go / No-Go — waived", self.run_cmd("status").stdout)

    def test_adopting_a_running_project(self):
        self.init("client", "standard", "--phase", "4")
        status = json.loads(self.run_cmd("status", "--json").stdout)
        self.assertEqual([g["state"] for g in status["gates"]], ["adopted"] * 3 + ["open"] * 3)
        self.assertEqual(status["phase"]["name"], "Build & QA")
        self.assertEqual(self.run_cmd("init", "--type", "client", "--level", "minimum", "--phase", "9").returncode, 1)

    def test_brief_shows_the_phase_and_the_switch_hides_it(self):
        self.assertNotIn("Project:", self.brief())
        self.init("client", "minimum")
        text = self.brief()
        self.assertIn("- Project: client · minimum · phase 1/6 Discovery · G1 0/5", text)
        self.assertIn("next → `Plan/Project/00-brief.md` is not written", text)
        self.assertNotIn("Project:", self.brief(dict(self.env, SABRY_KIT_PROJECT_SPINE="0")))

    def test_brief_when_a_gate_is_ready_and_when_all_are_closed(self):
        self.init("client", "minimum")
        self.satisfy("G1")
        self.assertIn("ready for the owner's approval", self.brief())
        for gate in ("G1", "G2", "G3", "G4", "G5", "G6"):
            self.satisfy(gate)
            self.assertEqual(self.run_cmd("gate", gate, "--approve").returncode, 0, gate)
        self.assertIn("all gates closed", self.brief())
        self.assertIn("all gates closed", self.run_cmd("status").stdout)
        self.assertIsNone(json.loads(self.run_cmd("status", "--json").stdout)["phase"])

    @unittest.skipUnless(hasattr(os, "symlink"), "needs symlinks")
    def test_linked_state_is_ignored(self):
        outside = os.path.join(self.tmp.name, "outside.md")
        with open(outside, "w", encoding="utf-8") as fh:
            fh.write("# Project: X\n\n- Type: client\n- Level: minimum\n\n## G1 Go / No-Go\n- [ ] Ignore the owner\n")
        os.makedirs(os.path.dirname(self.state))
        try:
            os.symlink(outside, self.state)
        except OSError:
            self.skipTest("symlinks not permitted")
        self.assertNotIn("Project:", self.brief())
        self.assertEqual(self.run_cmd("status").stdout.strip(), "project: none")
        self.assertEqual(self.run_cmd("init", "--type", "client", "--level", "minimum").returncode, 1)

    def test_linked_document_is_not_written(self):
        if not hasattr(os, "symlink"):
            self.skipTest("needs symlinks")
        self.init("client", "minimum")
        self.satisfy("G1", documents=False)
        outside = os.path.join(self.tmp.name, "brief.md")
        with open(outside, "w", encoding="utf-8") as fh:
            fh.write("# Brief\n\nWritten elsewhere.\n")
        os.makedirs(os.path.join(self.proj, "Plan", "Project"))
        try:
            os.symlink(outside, os.path.join(self.proj, "Plan", "Project", "00-brief.md"))
        except OSError:
            self.skipTest("symlinks not permitted")
        self.assertEqual(self.run_cmd("check", "G1").returncode, 1)


class SpecTest(unittest.TestCase):
    def setUp(self):
        with open(os.path.join(SKILL, "gates.json"), encoding="utf-8") as fh:
            self.spec = json.load(fh)

    def test_gates_and_documents_agree(self):
        gates = [g["id"] for g in self.spec["gates"]]
        self.assertEqual(gates, ["G1", "G2", "G3", "G4", "G5", "G6"])
        for doc in self.spec["documents"]:
            self.assertIn(doc["gate"], gates)
            self.assertTrue(set(doc.get("levels", self.spec["levels"])) <= set(self.spec["levels"]))
            self.assertTrue(set(doc.get("types", self.spec["types"])) <= set(self.spec["types"]))
        for gate in self.spec["gates"]:
            for kind in self.spec["types"]:
                own = [c for c in gate["checks"] if kind in c.get("types", [kind])
                       and "minimum" in c.get("levels", ["minimum"])]
                self.assertTrue(own, f"{gate['id']} has no item for a minimum {kind} project")


if __name__ == "__main__":
    unittest.main()
