"""Tests for playbook-route.py: requests reach the right playbooks, ordinary requests get none,
a playbook is not repeated in one session, and coding subagents get the playbooks of their brief."""
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "playbook-route.py")
KIT = os.path.dirname(HERE)


class RouteTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("SABRY_KIT_")}
        self.env.update(HOME=self.tmp.name, USERPROFILE=self.tmp.name,
                        CLAUDE_CONFIG_DIR=os.path.join(self.tmp.name, ".claude"))

    def tearDown(self):
        self.tmp.cleanup()

    def run_hook(self, payload, *args, **env):
        payload = dict({"session_id": "s1", "cwd": self.tmp.name}, **payload)
        p = subprocess.run([sys.executable, SCRIPT, *args], input=json.dumps(payload, ensure_ascii=False),
                           capture_output=True, text=True, encoding="utf-8", env=dict(self.env, **env), timeout=30)
        self.assertEqual(p.returncode, 0, p.stderr)
        return json.loads(p.stdout)["hookSpecificOutput"]["additionalContext"] if p.stdout.strip() else ""

    def prompt(self, text, **env):
        return self.run_hook({"hook_event_name": "UserPromptSubmit", "prompt": text}, **env)

    def test_requests_reach_their_playbooks(self):
        cases = {
            "في الـ flash sale بعنا 9 قطع من منتج المخزون بتاعه كان 5": "backend/data/concurrency.md",
            "فيه آلاف محاولات تسجيل دخول فاشلة من IPs كتير": "backend/reliability/rate-limit.md",
            "صدّر كل الطلبات لملف CSV يفتح في إكسيل بالأسامي العربي": "backend/files/import-export.md",
            "عايز أعمل نسيت كلمة السر في الـ API": "backend/auth/password-reset.md",
            "Add a Paymob webhook that marks the order paid": "backend/reliability/idempotency.md",
            "عميل فتح مشروع شركة تانية في الـ SaaS": "backend/data/multi-tenancy.md",
            "العميل عايز يفعّل موديول المخازن على نسخة الـ on-prem بتاعته": "onprem/module-system.md",
            "انتهى الترخيص بتاع العميل، السيستم يعمل إيه؟": "onprem/license-enforcement.md",
            "Ship an offline update bundle to a client on an air-gapped network": "onprem/update-delivery-signing.md",
        }
        for text, rel in cases.items():
            with self.subTest(text):
                self.assertIn(f"Playbooks/{rel}", self.prompt(text))

    def test_ordinary_requests_get_nothing(self):
        for text in ("اشرحلي الفرق بين let و const", "rename this variable", "الافتراضات المنطقية اذكرها",
                     "اكتب README للمشروع", "```ts\nexport async function Stock() {}\n```\nراجع ده"):
            with self.subTest(text):
                self.assertEqual(self.prompt(text), "")

    def test_agent_reports_and_notifications_get_nothing(self):
        for text in ("<agent-message from=\"a1\">\n[Subagent hand-back] wrote the inventory and refund playbooks",
                     "[SYSTEM NOTIFICATION - NOT USER INPUT]\n<task-notification>المخزون بيتباع أكتر</task-notification>",
                     "<task-notification><summary>payment webhook agent finished</summary></task-notification>"):
            with self.subTest(text[:30]):
                self.assertEqual(self.prompt(text), "")

    def test_injection_stays_small(self):
        text = self.prompt("webhook الدفع من Paymob بيخصم مرتين والسعر والكوبون والضريبة غلط")
        self.assertLessEqual(text.count("### "), 3)
        self.assertLess(len(text), 4000 + 1600)

    def test_repeated_playbook_is_named_not_repeated(self):
        first = self.prompt("المخزون بيتباع أكتر من الموجود")
        again = self.prompt("لسه المخزون بيتباع أكتر")
        self.assertIn("Decision", first)
        self.assertNotIn("Decision", again)
        self.assertIn("given earlier this session", again)

    def test_coding_subagent_gets_its_brief_playbooks(self):
        brief = {"hook_event_name": "PreToolUse", "tool_name": "Agent",
                 "tool_input": {"subagent_type": "sabry-kit:senior-engineer", "description": "fix",
                                "prompt": "Fix the oversell race on stock in purchase()"}}
        self.assertEqual(self.run_hook(brief, "--agent"), "")
        text = self.run_hook({"hook_event_name": "SubagentStart", "agent_type": "sabry-kit:senior-engineer"}, "--subagent")
        self.assertIn("Playbooks/backend/data/concurrency.md", text)
        self.assertEqual(self.run_hook({"hook_event_name": "SubagentStart", "agent_type": "sabry-kit:proposal-writer"},
                                       "--subagent"), "")

    def transcript(self, *entries):
        path = os.path.join(self.tmp.name, "t.jsonl")
        with open(path, "w", encoding="utf-8") as fh:
            for e in entries:
                fh.write(json.dumps(e, ensure_ascii=False) + "\n")
        return path

    def stop(self, path, **extra):
        p = subprocess.run([sys.executable, SCRIPT, "--stop"], capture_output=True, text=True, encoding="utf-8",
                           input=json.dumps(dict({"session_id": "s1", "cwd": self.tmp.name, "transcript_path": path,
                                                  "hook_event_name": "Stop"}, **extra)),
                           env=self.env, timeout=30)
        return json.loads(p.stdout) if p.stdout.strip() else None

    def test_stop_turns_edge_cases_into_tests_once(self):
        self.prompt("المخزون بيتباع أكتر من الموجود")
        edit = {"type": "assistant", "message": {"content": [{"type": "tool_use", "name": "Edit",
                                                              "input": {"file_path": "/p/Src/Shop.Service.ts"}}]}}
        path = self.transcript({"type": "user", "message": {"content": "صلح المخزون"}}, edit)
        out = self.stop(path)
        self.assertEqual(out["decision"], "block")
        self.assertIn("Playbooks/backend/data/concurrency.md", out["reason"])
        self.assertIn("100", out["reason"])
        self.assertIsNone(self.stop(path))
        self.assertIsNone(self.stop(path, stop_hook_active=True))

    def test_stop_is_quiet_when_a_test_was_written(self):
        self.prompt("المخزون بيتباع أكتر من الموجود")
        steps = [{"type": "user", "message": {"content": "صلح المخزون"}}]
        for path in ("/p/Src/Shop.Service.ts", "/p/Tests/Shop.test.ts"):
            steps.append({"type": "assistant", "message": {"content": [{"type": "tool_use", "name": "Edit",
                                                                       "input": {"file_path": path}}]}})
        self.assertIsNone(self.stop(self.transcript(*steps)))

    def test_stop_counts_bash_writes_and_asks_for_a_short_answer(self):
        self.prompt("المخزون بيتباع أكتر من الموجود")
        write = {"type": "assistant", "message": {"content": [{"type": "tool_use", "name": "Bash", "input": {
            "command": "cat > Src/Shop.Service.ts <<'EOF'\nexport const A = 1\nEOF"}}]}}
        out = self.stop(self.transcript({"type": "user", "message": {"content": "صلح المخزون"}}, write))
        self.assertEqual(out["decision"], "block")
        self.assertIn("at most three lines", out["reason"])
        self.assertNotIn("one line per case", out["reason"])

    def test_stop_is_quiet_without_code_edits_or_playbooks(self):
        self.prompt("المخزون بيتباع أكتر من الموجود")
        doc = {"type": "assistant", "message": {"content": [{"type": "tool_use", "name": "Write",
                                                             "input": {"file_path": "/p/README.md"}}]}}
        self.assertIsNone(self.stop(self.transcript({"type": "user", "message": {"content": "x"}}, doc)))
        self.prompt("اشرحلي الفرق بين let و const")
        edit = {"type": "assistant", "message": {"content": [{"type": "tool_use", "name": "Edit",
                                                              "input": {"file_path": "/p/a.ts"}}]}}
        self.assertIsNone(self.stop(self.transcript({"type": "user", "message": {"content": "x"}}, edit)))

    def test_compaction_restores_the_latest_playbooks(self):
        self.prompt("المخزون بيتباع أكتر من الموجود")
        self.prompt("ضيف تصدير CSV للطلبات")
        restored = self.run_hook({"hook_event_name": "SessionStart", "source": "compact"}, "--compact")
        self.assertIn("Playbooks/backend/data/concurrency.md", restored)
        self.assertIn("Playbooks/backend/files/import-export.md", restored)
        self.assertIn("Decision", restored)
        self.assertEqual(self.run_hook({"hook_event_name": "SessionStart", "source": "startup"}, "--compact"), "")

    def test_routes_point_at_real_files(self):
        with open(os.path.join(KIT, "Playbooks", "routes.json"), encoding="utf-8") as fh:
            routes = json.load(fh)
        for rel in routes:
            if not rel.startswith("_"):
                self.assertTrue(os.path.isfile(os.path.join(KIT, "Playbooks", rel)), rel)

    def test_routing_stays_fast_with_every_route(self):
        import time
        started = time.monotonic()
        self.prompt("add pagination to the products list with a date filter and a loyalty points balance")
        self.assertLess(time.monotonic() - started, 1.0)

    def test_substring_shortcut_keeps_the_same_matches(self):
        import importlib.util
        import re
        spec = importlib.util.spec_from_file_location("playbook_route", SCRIPT)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        def slow(text, keyword):
            if mod.ARABIC.search(keyword):
                pattern = f"(?<![{mod.AR}]){mod.AR_PREFIX}{re.escape(keyword)}{mod.AR_SUFFIX}(?![{mod.AR}])"
            else:
                pattern = r"(?<![a-z0-9])" + re.escape(keyword) + r"(?:s|es)?(?![a-z0-9])"
            return len(re.findall(pattern, text))

        text = mod.normalise("عايز فاتورة ضريبية والفواتير بالتقسيط، add pagination, refunds and two invoices for orders")
        for keyword in ("فاتوره", "تقسيط", "pagination", "refund", "invoice", "order", "voice", "طلب", "cart"):
            self.assertEqual(mod.hits(text, keyword), slow(text, keyword), keyword)

    def test_switch_off_and_bad_input(self):
        self.assertEqual(self.prompt("المخزون بيتباع أكتر", SABRY_KIT_PLAYBOOKS="0"), "")
        p = subprocess.run([sys.executable, SCRIPT], input="not json", capture_output=True, text=True, timeout=30)
        self.assertEqual((p.returncode, p.stdout), (0, ""))

    def test_lean_excerpt_by_default_for_every_model(self):
        text = "المخزون بيتباع أكتر من الموجود"
        full = self.prompt(text, SABRY_KIT_PLAYBOOKS_LEAN="0")
        self.tmp.cleanup()
        self.setUp()
        lean = self.run_hook({"hook_event_name": "UserPromptSubmit", "prompt": text, "model": "claude-sonnet-5-5"})
        self.assertIn("Playbooks/backend/data/concurrency.md", lean)
        self.assertIn("Cases to cover:", lean)
        self.assertIn("Precedence:", lean)
        self.assertLess(len(lean), len(full))
        self.assertIn("Cases to cover:", full)
        self.assertIn("Minimum:", full)
        self.assertNotIn("Minimum:", lean)

    def test_three_playbooks_share_one_budget(self):
        text = self.prompt("webhook الدفع من Paymob بيخصم مرتين والمخزون بيتباع أكتر والكوبون غلط")
        body = text.split("Always, whatever the playbook")[0]
        self.assertLessEqual(len(body), 4000 + 1200)


if __name__ == "__main__":
    unittest.main()
