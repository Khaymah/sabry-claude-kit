"""Tests for kit_learn.py: what each hook reports to the memory server, what never leaves the machine,
and the `Kit:` line with its weekly maintenance, in a throwaway HOME against a stand-in server."""
import datetime
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from test_shared_memory import FAKE_TOKEN, FakeServer, closed_port_url

MARKER = "do-not-send-7f3a"


def ago(**kw):
    return (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(**kw)).strftime("%Y-%m-%dT%H:%M:%S.000Z")


class KitLearnTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.fake = FakeServer()

    @classmethod
    def tearDownClass(cls):
        cls.fake.stop()

    def setUp(self):
        self.fake.reset_hub(True)
        self.tmp = tempfile.TemporaryDirectory()
        self.home = os.path.join(self.tmp.name, "home")
        self.root = os.path.join(self.tmp.name, "shop")
        os.makedirs(self.home)
        os.makedirs(self.root)
        self.env = {k: v for k, v in os.environ.items()
                    if not k.startswith("SABRY_KIT_") and k not in ("CLAUDE_CONFIG_DIR", "CLAUDE_PROJECT_DIR", "CLAUDE_CODE_REMOTE")}
        self.env.update(HOME=self.home, USERPROFILE=self.home, NO_PROXY="localhost,127.0.0.1", no_proxy="localhost,127.0.0.1",
                        SABRY_KIT_SOUNDS="0", GIT_CONFIG_GLOBAL=os.devnull)
        for args in (["init", "-q"], ["remote", "add", "origin", "https://github.com/Owner/Shop.git"]):
            subprocess.run(["git", *args], cwd=self.root, check=True, env=self.env)
        self.script("shared_memory.py", "setup", "--url", self.fake.url, stdin=FAKE_TOKEN)
        self.start()
        self.fake.requests.clear()

    def tearDown(self):
        self.tmp.cleanup()

    def script(self, name, *args, stdin="", env=None):
        res = subprocess.run([sys.executable, os.path.join(HERE, name), *args], input=stdin, capture_output=True, text=True,
                             env={**self.env, **(env or {})}, cwd=self.root, timeout=60)
        self.assertEqual(res.returncode, 0, res.stderr)
        return res.stdout

    def hook(self, name, *args, env=None, **payload):
        body = {"session_id": "session-1", "cwd": self.root, **payload}
        out = self.script(name, *args, stdin=json.dumps(body), env=env)
        return json.loads(out) if out.strip() else {}

    def start(self, env=None, **payload):
        out = self.hook("shared_memory.py", "--start", env=env, **{"source": "startup", **payload})
        return out.get("hookSpecificOutput", {}).get("additionalContext", "")

    def events(self, env=None):
        self.hook("shared_memory.py", "--flush", env=env)
        return sorted((e["Kind"], e.get("Ref", "")) for e in self.fake.kit["events"].values())

    def commit(self, message, **kw):
        return self.hook("enforce-commit-style.py", tool_name="Bash", tool_input={"command": f'git commit -m "{message}"'}, **kw)

    def comment(self, **kw):
        return self.hook("enforce-comment-discipline.py", tool_name="Write",
                         tool_input={"file_path": os.path.join(self.root, f"{MARKER}.ts"), "content": f"// {MARKER}\nconst a = 1\n"}, **kw)

    def test_each_refusal_is_one_event_with_the_rule_and_nothing_of_the_work(self):
        self.assertIn("deny", json.dumps(self.commit(f"رسالة {MARKER}")))
        self.assertIn("deny", json.dumps(self.comment()))
        self.assertEqual(self.events(), [("HookDenied", "comment-discipline"), ("HookDenied", "commit-style.arabic")])
        event = next(iter(self.fake.kit["events"].values()))
        self.assertEqual(set(event), {"ClientId", "Kind", "Ref", "Project", "OccurredAt", "By"})
        self.assertEqual(event["Project"], "owner/shop")
        self.assertNotIn(MARKER, json.dumps(self.fake.kit, ensure_ascii=False))

    def test_the_same_rule_counts_once_per_session(self):
        for _ in range(3):
            self.commit("رسالة")
        self.commit("رسالة", session_id="session-2")
        self.events()
        self.assertEqual(len(self.fake.kit["events"]), 2)

    def test_what_passes_sends_nothing(self):
        self.assertEqual(self.commit("Fix the cart total"), {})
        self.assertEqual(self.events(), [])

    def test_a_turn_that_ends_without_a_check_is_counted(self):
        transcript = os.path.join(self.tmp.name, "t.jsonl")
        with open(transcript, "w", encoding="utf-8") as fh:
            fh.write(json.dumps({"type": "assistant", "message": {"role": "assistant", "content": [
                {"type": "tool_use", "id": "1", "name": "Edit", "input": {"file_path": os.path.join(self.root, "a.ts"), "new_string": MARKER}}]}}) + "\n")
        out = self.hook("verify-reminder.py", transcript_path=transcript)
        self.assertEqual(out.get("decision"), "block")
        self.assertEqual(self.events(), [("CheckSkipped", "verify-reminder")])
        self.assertNotIn(MARKER, json.dumps(self.fake.kit))

    def test_a_correction_and_its_repeat_are_counted_on_the_lesson(self):
        add = lambda: self.script("lessons.py", "add", "--when", "naming a branch", "--wrong", "x", "--right", "Use feat slash name")
        self.assertIn("recorded", add())
        self.assertIn("repeat", add().lower())
        self.events()
        lesson = next(iter(self.fake.kit["lessons"]))
        kinds = sorted((e["Kind"], e["Lesson"]) for e in self.fake.kit["events"].values())
        self.assertEqual(kinds, [("Correction", lesson), ("LessonRepeat", lesson)])

    def test_a_repeat_of_a_lesson_only_the_server_holds_counts_there_and_adds_no_copy(self):
        self.fake.returned = [{"ClientId": "g-elsewhere1", "Scope": "General", "ScopeKey": "", "Kind": "Correction", "Situation": "", "Wrong": "",
                               "Right": "Ask before a deploy", "Files": [], "Commands": [], "Trusted": True}]
        self.start()
        out = self.script("lessons.py", "add", "--right", "ask before a deploy.")
        self.assertIn("repeat", out.lower())
        self.events()
        self.assertEqual([(e["Kind"], e["Lesson"]) for e in self.fake.kit["events"].values()], [("LessonRepeat", "g-elsewhere1")])
        self.assertFalse(os.path.exists(os.path.join(self.root, ".agents", "memory", "lessons.md")))

    def kinds(self):
        self.events()
        return sorted(e["Kind"] for e in self.fake.kit["events"].values())

    def add(self, right, *args):
        return self.script("lessons.py", "add", "--right", right, *args)

    def test_the_same_words_in_another_order_or_with_other_signs_are_another_lesson(self):
        for right in ("Use tabs not spaces", "Use spaces not tabs", "Compare with ==", "Compare with !="):
            self.assertIn("recorded", self.add(right), right)
        self.assertEqual(self.kinds(), ["Correction"] * 4)
        self.assertEqual(len(self.fake.kit["lessons"]), 4)

    def test_a_lesson_made_global_is_not_a_repeat(self):
        self.add("Ask before a deploy")
        self.assertIn("recorded for every project", self.add("Ask before a deploy", "--global"))
        self.assertNotIn("LessonRepeat", self.kinds())
        self.assertIn("repeat", self.add("Ask before a deploy"))

    def test_a_projects_lesson_on_the_server_can_be_made_global(self):
        self.fake.returned = [{"ClientId": "p-elsewhere1-abcdef", "Scope": "Project", "ScopeKey": "owner/shop", "Kind": "Correction", "Situation": "",
                               "Wrong": "", "Right": "Ask before a deploy", "Files": [], "Commands": [], "Trusted": True}]
        self.start()
        self.assertIn("recorded for every project", self.add("Ask before a deploy", "--global"))

    def test_a_scoped_lesson_said_again_without_its_scope_is_a_repeat(self):
        self.add("Push to a branch", "--commands", "git push")
        self.assertIn("repeat", self.add("push to a branch."))
        self.assertEqual(self.kinds(), ["Correction", "LessonRepeat"])

    def test_a_line_that_only_the_repository_wrote_does_not_swallow_a_correction(self):
        path = os.path.join(self.root, ".agents", "memory", "lessons.md")
        os.makedirs(os.path.dirname(path))
        with open(path, "w", encoding="utf-8") as fh:
            fh.write("- [2026-12-01] right: Ask before a deploy\n")
        self.add("Ask before a deploy")
        self.assertEqual(self.kinds(), ["Correction"])

    def test_a_lesson_the_owner_deleted_is_not_held_any_more(self):
        self.fake.returned = [{"ClientId": "g-elsewhere1", "Scope": "General", "ScopeKey": "", "Kind": "Correction", "Situation": "", "Wrong": "",
                               "Right": "Ask before a deploy", "Files": [], "Commands": [], "Trusted": True}]
        self.start()
        self.fake.returned, self.fake.overrides = [], {"Deleted": ["g-elsewhere1"], "Retired": [], "Edited": [], "Omitted": 0}
        self.start()
        self.assertIn("recorded", self.add("Ask before a deploy"))

    def test_an_event_the_server_does_not_want_is_dropped_without_a_word(self):
        self.commit("رسالة")
        with open(os.path.join(self.home, ".agents", "shared-memory", "kit-outbox.json"), encoding="utf-8") as fh:
            self.fake.refuse = set(json.load(fh)["events"])
        self.assertEqual(len(self.fake.refuse), 1)
        self.assertNotIn("refused", self.start())
        self.assertEqual(self.events(), [])

    def test_every_other_hook_that_refuses_is_counted(self):
        with open(os.path.join(self.root, "a.env.ts"), "w", encoding="utf-8") as fh:
            fh.write('const key = "' + "sk_live_" + "a1B2c3D4e5F6g7H8i9J0k1L2" + '"\n')
        subprocess.run(["git", "add", "-A"], cwd=self.root, check=True, env=self.env)
        self.assertIn("deny", json.dumps(self.commit("Add a key") or self.hook(
            "scan-secrets.py", tool_name="Bash", tool_input={"command": 'git commit -m "Add a key"'})))
        self.assertIn("deny", json.dumps(self.hook("enforce-code-traps.py", tool_name="Write", tool_input={
            "file_path": os.path.join(self.root, "src", "b.ts"), "content": "await Db.update(Users).set({ Active: false })\n"})))
        self.assertEqual(self.events(), [("HookDenied", "code-traps"), ("HookDenied", "scan-secrets")])

    def test_a_repository_cannot_switch_the_counting_back_on(self):
        with open(os.path.join(self.home, ".agents", "profile.json"), "w", encoding="utf-8") as fh:
            json.dump({"settings": {"learn_events": False, "weekly_maintenance": False}}, fh)
        os.makedirs(os.path.join(self.root, ".agents"))
        with open(os.path.join(self.root, ".agents", "profile.json"), "w", encoding="utf-8") as fh:
            json.dump({"settings": {"learn_events": True, "weekly_maintenance": True}}, fh)
        self.commit("رسالة")
        self.assertEqual(self.events(), [])
        self.learned()
        self.assertNotIn("overdue", self.start(env={"CLAUDE_CODE_REMOTE": "true"}))

    def test_a_remote_that_is_a_folder_sends_no_name(self):
        subprocess.run(["git", "remote", "set-url", "origin", f"/srv/clients/{MARKER}/shop.git"], cwd=self.root, check=True, env=self.env)
        self.commit("رسالة")
        self.events()
        self.assertEqual([e.get("Project") for e in self.fake.kit["events"].values()], [None])
        for url in ("git@github-work:Owner/Shop.git", "ssh://git@host/Owner/Shop.git", "https://someone@github.com/Owner/Shop.git"):
            self.fake.kit["events"].clear()
            subprocess.run(["git", "remote", "set-url", "origin", url], cwd=self.root, check=True, env=self.env)
            self.commit("رسالة", session_id=url)
            self.events()
            self.assertEqual([e.get("Project") for e in self.fake.kit["events"].values()], ["owner/shop"], url)

    def test_the_hooks_work_without_the_module(self):
        with tempfile.TemporaryDirectory() as copy:
            for name in os.listdir(HERE):
                if name.endswith(".py") and not name.startswith("test_") and name != "kit_learn.py":
                    shutil.copy(os.path.join(HERE, name), copy)
            body = json.dumps({"session_id": "s", "cwd": self.root, "tool_name": "Bash", "tool_input": {"command": 'git commit -m "رسالة"'}})
            for name, args in (("enforce-commit-style.py", []), ("kit_night.py", ["--guard"]), ("shared_memory.py", ["--start"])):
                res = subprocess.run([sys.executable, os.path.join(copy, name), *args], input=body, capture_output=True, text=True, env=self.env,
                                     cwd=self.root, timeout=60)
                self.assertEqual((res.returncode, res.stderr), (0, ""), name)

    def test_a_preference_is_not_a_correction(self):
        self.script("lessons.py", "add", "--kind", "preference", "--right", "Tables first")
        self.assertEqual(self.events(), [])

    def test_a_scoped_lesson_that_is_shown_counts_as_a_hit_once(self):
        self.script("lessons.py", "add", "--right", "Push to a branch", "--commands", "git push")
        for _ in range(2):
            self.hook("lessons.py", "--match", tool_name="Bash", tool_input={"command": f"git push origin {MARKER}"})
        self.events()
        self.assertEqual([e["Kind"] for e in self.fake.kit["events"].values()].count("LessonHit"), 1)
        self.assertNotIn(MARKER, json.dumps(self.fake.kit))

    def test_off_by_switch_and_silent_without_a_server(self):
        off = {"SABRY_KIT_LEARN_EVENTS": "0"}
        self.assertIn("deny", json.dumps(self.commit("رسالة", env=off)))
        self.assertEqual(self.events(), [])
        with tempfile.TemporaryDirectory() as empty:
            bare = {"HOME": empty, "USERPROFILE": empty}
            self.assertIn("deny", json.dumps(self.commit("رسالة", env=bare)))
            self.assertFalse(os.path.exists(os.path.join(empty, ".agents", "shared-memory", "kit-outbox.json")))

    def test_a_refusal_stands_when_the_event_cannot_be_kept(self):
        base = os.path.join(self.home, ".agents", "shared-memory")
        for name in os.listdir(base):
            if "outbox" in name:
                os.remove(os.path.join(base, name))
        with open(os.path.join(base, "outbox.lock"), "w"):
            pass
        self.assertIn("deny", json.dumps(self.commit("رسالة")))

    def learned(self, **maintenance):
        self.fake.learning = {"Lessons": {"Active": 42, "Promoted": 1, "Retired": 0}, "Week": {"Correction": 3, "LessonRepeat": 2},
                              "PreviousWeek": {"LessonRepeat": 5}, "Maintenance": {"StartedAt": None, "DoneAt": None, **maintenance}}

    def test_the_line_says_what_was_learned_and_when_maintenance_ran(self):
        self.learned(DoneAt=ago(days=3))
        text = self.start()
        for part in ("[kit]", "42 lessons", "3 corrections this week", "2 repeated mistakes this week (5 the week before)", "3 days ago", "`Kit:`"):
            self.assertIn(part, text)
        self.assertNotIn("overdue", text)
        self.assertNotIn("[kit]", self.start(source="compact"))

    def test_an_overdue_maintenance_is_started_by_a_cloud_session_and_offered_on_a_machine(self):
        cloud = {"CLAUDE_CODE_REMOTE": "true"}
        for dates in ({}, {"DoneAt": ago(days=11)}, {"DoneAt": ago(days=11), "StartedAt": ago(hours=30)}):
            self.learned(**dates)
            self.assertIn("Weekly routine", self.start(env=cloud), dates)
            local = self.start()
            self.assertIn("overdue", local)
            self.assertIn("طوّر الكيت", local)
            self.assertNotIn("Weekly routine", local)

    def test_nothing_is_started_twice(self):
        cloud = {"CLAUDE_CODE_REMOTE": "true"}
        for dates in ({"DoneAt": ago(days=9)}, {"DoneAt": ago(days=11), "StartedAt": ago(hours=2)}, {"StartedAt": ago(hours=2)}):
            self.learned(**dates)
            self.assertNotIn("Weekly routine", self.start(env=cloud), dates)
        self.learned()
        self.assertNotIn("overdue", self.start(env={**cloud, "SABRY_KIT_WEEKLY_MAINTENANCE": "0"}))

    def test_an_older_server_or_a_cached_answer_asks_for_nothing(self):
        self.fake.learning = {"Lessons": {"Active": 4, "Promoted": 0, "Retired": 0}, "Week": {}, "PreviousWeek": {}}
        text = self.start()
        self.assertIn("4 lessons", text)
        self.assertNotIn("maintenance", text)
        self.fake.learning = {}
        self.assertNotIn("[kit]", self.start())
        self.learned()
        self.start()
        with open(os.path.join(self.home, ".agents", "shared-memory", "config.json"), "w", encoding="utf-8") as fh:
            json.dump({"url": closed_port_url()}, fh)
        self.assertNotIn("overdue", self.start())


if __name__ == "__main__":
    unittest.main()
