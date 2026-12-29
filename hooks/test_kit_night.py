"""Tests for kit_night.py: an order is obeyed only after `start` on this machine, a running
order refuses a question to the owner and every command that leaves the night branches or
publishes work, the stop hook sends the model to the next task and gives up without progress
or past a limit, a message typed by the owner ends the night, the report must cover every
task before the order closes, and the order travels on its own branch without touching the
working tree."""
import datetime
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "kit_night.py")
BRIEF = os.path.join(HERE, "project-brief.py")
PROJECT = os.path.join(HERE, "kit_project.py")
sys.path.insert(0, HERE)
import kit_night

TASKS = ("- [ ] N1 SCOPE-03: refuse a double booking — answers: unique on doctor and slot\n"
         "- [ ] N2 SCOPE-05: the daily list\n"
         "- [~] N3 CR-02: Excel export — parked: is the price approved?\n")


def stamp(hours):
    when = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=hours)
    return when.isoformat(timespec="minutes")


class NightTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = os.path.join(self.tmp.name, "home")
        self.proj = os.path.join(self.tmp.name, "proj")
        self.origin = os.path.join(self.tmp.name, "origin.git")
        os.makedirs(self.home)
        self.env = {k: v for k, v in os.environ.items()
                    if not k.startswith(("SABRY_KIT_", "GIT_")) and k not in ("CLAUDE_CONFIG_DIR", "CLAUDE_PROJECT_DIR")}
        self.env.update(HOME=self.home, USERPROFILE=self.home, GIT_CONFIG_NOSYSTEM="1")
        self.git(self.tmp.name, "init", "-q", "--bare", "-b", "main", self.origin)
        self.git(self.tmp.name, "init", "-q", "-b", "main", self.proj)
        for key, value in (("user.name", "Owner"), ("user.email", "owner@example.com"), ("commit.gpgsign", "false")):
            self.git(self.proj, "config", key, value)
        os.makedirs(os.path.join(self.proj, "src"))
        with open(os.path.join(self.proj, "src", "app.ts"), "w", encoding="utf-8") as fh:
            fh.write("export const app = 1\n")
        self.git(self.proj, "add", "-A")
        self.git(self.proj, "commit", "-q", "-m", "Start the project")
        self.git(self.proj, "remote", "add", "origin", self.origin)
        self.git(self.proj, "push", "-q", "-u", "origin", "main")

    def tearDown(self):
        self.tmp.cleanup()

    def git(self, cwd, *args):
        p = subprocess.run(["git", "-C", cwd, *args], capture_output=True, text=True, timeout=60, env=self.env)
        self.assertEqual(p.returncode, 0, f"git {' '.join(args)}: {p.stderr}")
        return p.stdout.strip()

    def run_cmd(self, *args, cwd=None, env=None):
        return subprocess.run([sys.executable, SCRIPT, *args], cwd=cwd or self.proj, env=env or self.env,
                              capture_output=True, text=True, timeout=60)

    def hook(self, mode, payload, env=None):
        payload = dict({"cwd": self.proj, "session_id": "s1"}, **payload)
        p = subprocess.run([sys.executable, SCRIPT, mode], cwd=self.proj, env=env or self.env,
                           input=json.dumps(payload), capture_output=True, text=True, encoding="utf-8", timeout=60)
        self.assertEqual(p.returncode, 0, p.stderr)
        return json.loads(p.stdout) if p.stdout.strip() else {}

    def order_path(self):
        base = os.path.join(self.proj, ".agents", "night")
        return os.path.join(base, sorted(os.listdir(base))[-1], "order.md")

    def read(self, path=None):
        with open(path or self.order_path(), encoding="utf-8") as fh:
            return fh.read()

    def write(self, text, path=None):
        with open(path or self.order_path(), "w", encoding="utf-8") as fh:
            fh.write(text)

    def edit(self, old, new):
        text = self.read()
        self.assertIn(old, text)
        self.write(text.replace(old, new))

    def draft(self, until=None):
        p = self.run_cmd("new", "--until", until or stamp(6), "--base", "main")
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        text = "\n".join(line for line in self.read().splitlines() if not line.startswith("> "))
        self.write(text.replace("- [ ] N1 TBD\n", TASKS).replace("- TBD", "- G4: the UAT signature") + "\n")

    def start(self):
        self.draft()
        p = self.run_cmd("start")
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)

    def refused(self, tool, **inp):
        out = self.hook("--guard", {"tool_name": tool, "tool_input": inp})
        return (out.get("hookSpecificOutput") or {}).get("permissionDecisionReason", "")

    def test_new_writes_a_draft_that_check_refuses_until_it_is_filled(self):
        p = self.run_cmd("new", "--until", stamp(6))
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        text = self.read()
        self.assertIn("- Status: draft", text)
        self.assertIn("- Base: main", text)
        p = self.run_cmd("check")
        self.assertEqual(p.returncode, 1)
        self.assertIn("`TBD` is still in the order", p.stdout)
        self.assertIn("template note", p.stdout)
        self.assertEqual(self.git(self.proj, "status", "--porcelain"), "")
        self.assertEqual(self.run_cmd("new", "--until", stamp(6)).returncode, 1)

    def test_start_needs_a_time_ahead_a_clean_tree_a_base_and_a_remote(self):
        self.draft(until=stamp(-1))
        self.assertIn("in the past", self.run_cmd("start").stdout)
        self.edit(self.read().split("- Until: ")[1].split("\n")[0], "2026-12-31T07:00")
        self.assertIn("an offset", self.run_cmd("check").stdout)
        self.edit("2026-12-31T07:00", stamp(40))
        self.assertIn("more than 24 hours", self.run_cmd("check").stdout)
        self.edit("- Base: main", "- Base: nowhere")
        self.assertIn("base branch `nowhere`", self.run_cmd("check").stdout)
        with open(os.path.join(self.proj, "src", "app.ts"), "a", encoding="utf-8") as fh:
            fh.write("export const more = 2\n")
        self.assertIn("uncommitted changes", self.run_cmd("check").stdout)
        self.git(self.proj, "remote", "remove", "origin")
        self.assertIn("no `origin` remote", self.run_cmd("check").stdout)
        self.assertIn("- Status: draft", self.read())

    def test_an_order_is_obeyed_only_after_start_on_this_machine(self):
        self.draft()
        self.edit("- Status: draft", "- Status: running")
        self.assertEqual(self.refused("AskUserQuestion", questions=[]), "")
        self.assertEqual(self.hook("--stop", {}), {})
        self.assertIn("not started on this machine", kit_night_brief(self.proj, self.env))
        self.edit("- Status: running", "- Status: draft")
        self.assertEqual(self.run_cmd("start").returncode, 0)
        self.assertIn("The owner is asleep", self.refused("AskUserQuestion", questions=[]))

    def test_a_linked_order_file_is_not_read(self):
        self.start()
        path = self.order_path()
        outside = os.path.join(self.tmp.name, "outside.md")
        os.replace(path, outside)
        os.symlink(outside, path)
        self.assertEqual(self.refused("AskUserQuestion", questions=[]), "")

    def test_the_guard_refuses_what_leaves_the_night_branches(self):
        self.start()
        date = os.path.basename(os.path.dirname(self.order_path()))
        branch = f"night/{date}/n1"
        for command in ("git push origin main", "git push", "git commit -m work", "git merge feature",
                        "git push origin HEAD:main", f"git push -f origin {branch}",
                        f"git push origin +{branch}", f"git push origin :{branch}", "git push --tags",
                        "gh pr merge 4 --squash", "gh pr create --title Work", "gh pr ready 4",
                        "gh api repos/o/r/pulls -f title=Work -f head=h -f base=main",
                        "gh api repos/o/r/pulls/4/merge -X PUT", "gh api -X PUT repos/o/r/pulls/4/ccr/auto_merge",
                        "gh release create v1", "ssh deploy@example.com uptime",
                        "cd app && sudo systemctl restart app", "bun test && git push origin main"):
            self.assertTrue(self.refused("Bash", command=command), command)
        for command in (f"git checkout -b {branch} && git commit -m work", f"git push -u origin {branch}",
                        "git checkout main", "git pull", "bun test", "echo 'ssh is not run here'",
                        "gh pr create --draft --title Work",
                        f"gh api repos/o/r/pulls -f title=Work -f head={branch} -f base=main -F draft=true",
                        "gh api repos/o/r/pulls/4", "gh api repos/o/r/pulls/4/comments -f body=note"):
            self.assertEqual(self.refused("Bash", command=command), "", command)
        self.git(self.proj, "checkout", "-q", "-b", branch)
        self.assertEqual(self.refused("Bash", command='git commit -m "fix; git push origin main"'), "")
        self.assertEqual(self.refused("Bash", command="git push"), "")
        self.assertTrue(self.refused("Bash", command="git checkout main && git merge " + branch))

    def test_the_guard_reads_repository_tools_too(self):
        self.start()
        self.assertTrue(self.refused("mcp__github__merge_pull_request", pullNumber=4))
        self.assertTrue(self.refused("mcp__github__create_pull_request", title="Work", draft=False))
        self.assertTrue(self.refused("mcp__github__create_pull_request", title="Work"))
        self.assertEqual(self.refused("mcp__github__create_pull_request", title="Work", draft=True), "")
        self.assertTrue(self.refused("mcp__github__push_files", branch="main"))
        self.assertEqual(self.refused("mcp__github__push_files", branch="night/2026-12-30/n1"), "")
        self.assertEqual(self.refused("mcp__github__add_issue_comment", body="note"), "")

    def test_the_switch_turns_the_hooks_off(self):
        self.start()
        env = dict(self.env, SABRY_KIT_NIGHT_RUN="0")
        out = self.hook("--guard", {"tool_name": "AskUserQuestion", "tool_input": {}}, env=env)
        self.assertEqual(out, {})

    def test_stop_sends_the_model_to_the_next_task_and_gives_up_without_progress(self):
        self.start()
        for _ in range(kit_night.MAX_NUDGES):
            out = self.hook("--stop", {"stop_hook_active": True})
            self.assertEqual(out.get("decision"), "block")
            self.assertIn("Next: N1 SCOPE-03", out["reason"])
        self.assertEqual(self.hook("--stop", {}), {})
        self.edit("- [ ] N1 SCOPE-03", "- [x] N1 SCOPE-03")
        self.assertIn("Next: N2 SCOPE-05", self.hook("--stop", {})["reason"])

    def test_stop_asks_for_the_report_at_a_limit_or_when_nothing_is_left(self):
        self.start()
        self.edit("- Max tasks: 12", "- Max tasks: 1")
        self.edit("- [ ] N1 SCOPE-03", "- [x] N1 SCOPE-03")
        reason = self.hook("--stop", {})["reason"]
        self.assertIn("the limit of 1 tasks is reached", reason)
        self.assertIn("report", reason)
        self.edit("- Max tasks: 1", "- Max tasks: 12")
        self.edit("- [ ] N2 SCOPE-05", "- [!] N2 SCOPE-05")
        self.assertIn("no task is left", self.hook("--stop", {})["reason"])
        self.edit(self.read().split("- Until: ")[1].split("\n")[0], stamp(-1))
        self.assertIn("the time limit", self.hook("--stop", {})["reason"])

    def test_three_failures_in_a_row_end_the_night(self):
        order = kit_night.parse_text("- Status: running\n- Until: " + stamp(5) + "\n- [!] N1 a\n- [~] N2 b\n"
                                     "- [!] N3 c\n- [!] N4 d\n- [ ] N5 e\n")
        self.assertIn("failed in a row", kit_night.limit(order))
        order = kit_night.parse_text("- Status: running\n- Until: " + stamp(5) + "\n- [!] N1 a\n- [!] N2 b\n"
                                     "- [x] N3 c\n- [!] N4 d\n- [ ] N5 e\n")
        self.assertEqual(kit_night.limit(order), "")

    def test_a_message_from_the_owner_ends_the_night_and_a_notification_does_not(self):
        self.start()
        out = self.hook("--prompt", {"prompt": "وصلنا فين؟"})
        self.assertIn("the night is over", out["hookSpecificOutput"]["additionalContext"])
        for prompt in ("<task-notification>\n<task-id>x</task-id>", "[SYSTEM NOTIFICATION - NOT USER INPUT]\nx",
                       "[night-wake] continue the order", "This session's worker process was restarted."):
            self.assertEqual(self.hook("--prompt", {"prompt": prompt}), {}, prompt)

    def test_the_report_must_cover_every_task_before_the_order_closes(self):
        self.start()
        self.edit("- [ ] N1 SCOPE-03: refuse a double booking",
                  "- [x] N1 SCOPE-03: refuse a double booking — PR: https://github.com/o/r/pull/41")
        p = self.run_cmd("report")
        self.assertEqual(p.returncode, 1)
        report = os.path.join(os.path.dirname(self.order_path()), "report.md")
        text = self.read(report)
        for needle in ("N1 SCOPE-03", "N2 SCOPE-05", "N3: is the price approved?", "https://github.com/o/r/pull/41",
                       "G4: the UAT signature", "not started"):
            self.assertIn(needle, text)
        self.assertEqual(self.run_cmd("close").returncode, 1)
        self.assertIn("- Status: running", self.read())
        text = "\n".join(line for line in text.splitlines() if not line.startswith("> ")).replace("TBD", "decided")
        self.write(text, report)
        self.assertIn("N1 has no `path:line`", self.run_cmd("report").stdout)
        self.write(text.replace("- Start here: decided", "- Start here: `src/booking/create.ts:48`: the lock"), report)
        self.assertEqual(self.run_cmd("report").returncode, 0)
        p = self.run_cmd("close")
        self.assertEqual(p.returncode, 0, p.stdout)
        self.assertIn("- Status: closed", self.read())
        self.assertEqual(self.refused("AskUserQuestion", questions=[]), "")
        self.assertEqual(self.hook("--stop", {}), {})
        self.assertIn("report →", kit_night_brief(self.proj, self.env))

    def test_close_can_be_forced_when_the_owner_is_back(self):
        self.start()
        self.assertEqual(self.run_cmd("close", "--force").returncode, 0)
        self.assertEqual(self.refused("AskUserQuestion", questions=[]), "")

    def test_save_puts_the_order_on_its_own_branch_and_leaves_the_tree_alone(self):
        self.start()
        date = os.path.basename(os.path.dirname(self.order_path()))
        p = self.run_cmd("save")
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertEqual(self.git(self.proj, "symbolic-ref", "--short", "HEAD"), "main")
        self.assertEqual(self.git(self.proj, "status", "--porcelain"), "")
        ref = f"refs/heads/night/{date}/order"
        saved = self.git(self.origin, "show", f"{ref}:.agents/night/{date}/order.md")
        self.assertIn("- Status: running", saved)
        self.assertIn("src/app.ts", self.git(self.origin, "ls-tree", "-r", "--name-only", ref))
        self.assertEqual(self.git(self.origin, "log", "-1", "--format=%an|%s", ref),
                         f"Owner|Night run {date}: order and report")
        self.assertIn("Nothing new", self.run_cmd("save").stdout)
        self.edit("- [ ] N1 SCOPE-03", "- [x] N1 SCOPE-03")
        self.assertEqual(self.run_cmd("save").returncode, 0)
        self.assertEqual(self.git(self.origin, "rev-list", "--count", ref), "3")

    def test_resume_restores_a_running_order_on_a_new_machine(self):
        self.start()
        self.assertEqual(self.run_cmd("save").returncode, 0)
        other = os.path.join(self.tmp.name, "other")
        home = os.path.join(self.tmp.name, "home2")
        os.makedirs(home)
        env = dict(self.env, HOME=home, USERPROFILE=home)
        self.git(self.tmp.name, "clone", "-q", self.origin, other)
        self.assertEqual(self.run_cmd("status", cwd=other, env=env).stdout.strip(),
                         "There is no night order in this project.")
        p = self.run_cmd("resume", cwd=other, env=env)
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertIn("Restored the order", p.stdout)
        out = subprocess.run([sys.executable, SCRIPT, "--guard"], cwd=other, env=env, capture_output=True, text=True,
                             input=json.dumps({"cwd": other, "tool_name": "AskUserQuestion", "tool_input": {}}))
        self.assertIn("The owner is asleep", out.stdout)
        self.assertEqual(self.git(other, "status", "--porcelain"), "")

    def test_resume_finds_nothing_once_the_order_is_closed(self):
        self.start()
        self.assertEqual(self.run_cmd("close", "--force").returncode, 0)
        self.assertEqual(self.run_cmd("save").returncode, 0)
        other = os.path.join(self.tmp.name, "other")
        self.git(self.tmp.name, "clone", "-q", self.origin, other)
        p = self.run_cmd("resume", cwd=other)
        self.assertEqual(p.returncode, 1)
        self.assertIn("No running night order", p.stdout)

    def test_status_and_the_session_brief_follow_the_order(self):
        self.draft()
        self.assertIn("draft order", kit_night_brief(self.proj, self.env))
        self.assertEqual(self.run_cmd("start").returncode, 0)
        line = kit_night_brief(self.proj, self.env)
        self.assertIn("is running · 0 done · 1 parked · 0 failed · 2 open · next → N1 SCOPE-03", line)
        data = json.loads(self.run_cmd("status", "--json").stdout)
        self.assertEqual(data["counts"], {"open": 2, "done": 0, "parked": 1, "failed": 0})
        self.assertEqual(data["waiting"], ["G4: the UAT signature"])
        self.assertEqual(data["tasks"][2]["reason"], "is the price approved?")
        p = subprocess.run([sys.executable, BRIEF], cwd=self.proj, env=self.env, capture_output=True, text=True,
                           input=json.dumps({"cwd": self.proj, "session_id": "s1", "source": "startup"}), timeout=60)
        self.assertIn("- Night: order", p.stdout)

    def test_collect_lists_gate_items_approved_changes_and_plan_tasks(self):
        p = subprocess.run([sys.executable, PROJECT, "init", "--type", "client", "--level", "standard", "--name",
                            "Clinic"], cwd=self.proj, env=self.env, capture_output=True, text=True, timeout=60)
        self.assertEqual(p.returncode, 0, p.stderr)
        plan = os.path.join(self.proj, "Plan", "Project", "03-plan.md")
        os.makedirs(os.path.dirname(plan), exist_ok=True)
        with open(plan, "w", encoding="utf-8") as fh:
            fh.write("# Plan\n\n| Id | By | What | Lines | Price | Date | Status |\n|---|---|---|---|---|---|---|\n"
                     "| CR-01 | client | Excel export | SCOPE-02 | 6h | +2d | Approved |\n"
                     "| CR-02 | client | Dark mode | SCOPE-04 | 9h | +3d | Proposed |\n")
        tasks = os.path.join(self.proj, ".agents", "plans", "booking", "plan.md")
        os.makedirs(os.path.dirname(tasks), exist_ok=True)
        with open(tasks, "w", encoding="utf-8") as fh:
            fh.write("# Booking\n- Status: active\n\n## SCOPE-03 booking\n- [x] the form\n- [ ] the double booking\n")
        found = json.loads(self.run_cmd("collect", "--json").stdout)
        sources = {item["source"].split()[0] for item in found}
        self.assertEqual(sources, {"gate", "approved", "plan"})
        texts = " | ".join(item["text"] for item in found)
        self.assertIn("CR-01 Excel export", texts)
        self.assertNotIn("Dark mode", texts)
        self.assertIn("the double booking", texts)
        self.assertNotIn("the form", texts)

    def test_the_guard_is_not_fooled_by_comments_redirections_and_shell_forms(self):
        self.start()
        date = os.path.basename(os.path.dirname(self.order_path()))
        branch = f"night/{date}/n1"
        self.git(self.proj, "checkout", "-q", "-b", branch)
        for command in ("# run the tests\nbun test\ngit push origin main", "bun test # quick\ngit push origin main",
                        "if true; then git push origin main; fi", "for i in 1; do git push origin main; done",
                        "{ git push origin main; }", "timeout 60 git push origin main", "nice git push origin main",
                        "sudo -u deploy ssh example.com", "env -i ssh example.com", "gh pr -R o/r merge 4",
                        "gh api repos/o/r/git/refs/heads/main -X PATCH -f sha=abc",
                        "gh api repos/o/r/contents/a.txt -X PUT -f branch=main -f content=eA==",
                        "gh api graphql -f query='mutation { mergePullRequest(input: {}) { clientMutationId } }'",
                        "git checkout main && git commit -m work", "git checkout origin/main && git commit -m work",
                        "git switch - && git commit -m work", "git push origin HEAD 2>&1 && git push origin main",
                        "bash -c 'git push origin main'", "bash <<EOF\ngit push origin main\nEOF",
                        "cat <<EOF | sh\ngit push origin main\nEOF"):
            self.assertTrue(self.refused("Bash", command=command), command)
        for command in (f"git push -u origin {branch} 2>&1 | tail -5", f"git push origin {branch} >/dev/null",
                        "git push origin HEAD 2>&1", "bun test 2>&1 | tee out.txt",
                        "gh pr create --draft --title Work --body \"$(cat <<'EOF'\nThe 5\" screen; git push origin "
                        "main is refused\nEOF\n)\"",
                        "cat > notes.md <<EOF\ngit checkout main\nEOF\ngit commit -m notes",
                        "gh api repos/o/r/issues/4/comments -f body='see the /releases page and auto_merge'",
                        f"gh api repos/o/r/git/refs/heads/{branch} -X PATCH -f sha=abc",
                        f"gh api repos/o/r/contents/a.txt -X PUT -f branch={branch} -f content=eA==",
                        "gh api graphql -f query='query { viewer { login } }'", "gh pr create --draft=true --title W",
                        "echo \"heredocs look like <<EOF\"\ngit status"):
            self.assertEqual(self.refused("Bash", command=command), "", command)

    def test_a_branch_switch_counts_only_when_the_next_step_is_chained_to_it(self):
        self.start()
        self.assertEqual(self.refused("Bash", command="git checkout -b night/x/n1 && git add -A && git commit -m w"), "")
        for command in ("git checkout -b night/x/n1 || git commit -m work",
                        "git checkout -b night/x/n1; git commit -m work",
                        "git checkout -b night/x/n1\ngit commit -m work",
                        "git checkout -b night/x/n1 && bun test; git push"):
            self.assertTrue(self.refused("Bash", command=command), command)
        other = os.path.join(self.tmp.name, "elsewhere")
        self.git(self.tmp.name, "init", "-q", "-b", "main", other)
        self.git(self.proj, "checkout", "-q", "-b", "night/x/n1")
        self.assertTrue(self.refused("Bash", command=f"git -C {other} commit -m work"))
        self.assertTrue(self.refused("Bash", command=f"cd {other} && git commit -m work"))
        self.assertEqual(self.refused("Bash", command="git commit -m work"), "")

    def test_the_guard_holds_inside_a_linked_worktree(self):
        self.start()
        tree = os.path.join(self.tmp.name, "tree")
        self.git(self.proj, "worktree", "add", "-q", "-b", "night/x/n2", tree)
        out = self.hook("--guard", {"cwd": tree, "tool_name": "Bash", "tool_input": {"command": "git push origin main"}})
        self.assertIn("a push to `main`", out["hookSpecificOutput"]["permissionDecisionReason"])
        out = self.hook("--guard", {"cwd": tree, "tool_name": "Bash", "tool_input": {"command": "git commit -m w"}})
        self.assertEqual(out, {})
        self.assertEqual(self.hook("--stop", {"cwd": tree}).get("decision"), "block")

    def test_repository_tools_that_merge_or_run_a_workflow_are_refused(self):
        self.start()
        for tool in ("mcp__github__enable_pr_auto_merge", "mcp__github__actions_run_trigger",
                     "mcp__github__create_deployment"):
            self.assertTrue(self.refused(tool, pullNumber=4), tool)

    def test_an_arabic_task_reaches_a_console_that_is_not_utf8(self):
        self.start()
        self.edit("N1 SCOPE-03: refuse a double booking", "N1 SCOPE-03: منع الحجز المكرر")
        env = dict(self.env, PYTHONIOENCODING="cp1252")
        out = self.hook("--stop", {}, env=env)
        self.assertEqual(out.get("decision"), "block")
        self.assertIn("منع الحجز المكرر", out["reason"])
        self.assertIn("asleep", self.hook("--guard", {"tool_name": "AskUserQuestion", "tool_input": {}}, env=env)
                      ["hookSpecificOutput"]["permissionDecisionReason"])
        self.assertEqual(self.run_cmd("status", env=env).returncode, 0)

    def test_only_the_session_that_runs_the_night_is_sent_to_the_next_task(self):
        self.start()
        self.assertEqual(self.hook("--stop", {"session_id": "night"}).get("decision"), "block")
        self.assertEqual(self.hook("--stop", {"session_id": "second-window"}), {})
        self.assertIn("This session carries it on", self.run_cmd("resume").stdout)
        self.assertEqual(self.hook("--stop", {"session_id": "after-restart"}).get("decision"), "block")
        self.assertEqual(self.hook("--stop", {"session_id": "night"}), {})
        out = self.hook("--guard", {"session_id": "second-window", "tool_name": "AskUserQuestion", "tool_input": {}})
        self.assertIn("asleep", out["hookSpecificOutput"]["permissionDecisionReason"])

    def test_an_order_nobody_closed_stops_holding_the_project(self):
        self.start()
        self.edit(self.read().split("- Until: ")[1].split("\n")[0], stamp(-kit_night.GRACE_HOURS - 1))
        self.assertEqual(self.refused("AskUserQuestion", questions=[]), "")
        self.assertEqual(self.hook("--stop", {}), {})
        self.assertIn("ran past its limit", kit_night_brief(self.proj, self.env))
        self.assertEqual(self.run_cmd("close", "--force").returncode, 0)
        self.assertIn("- Status: closed", self.read())

    def test_close_takes_the_order_started_here_over_a_newer_one_that_was_not(self):
        self.start()
        started = self.order_path()
        planted = os.path.join(self.proj, ".agents", "night", "2999-01-01", "order.md")
        os.makedirs(os.path.dirname(planted))
        self.write(self.read(started), planted)
        self.assertEqual(self.run_cmd("close", "--force").returncode, 0)
        self.assertIn("- Status: closed", self.read(started))
        self.assertIn("- Status: running", self.read(planted))
        self.assertEqual(self.refused("AskUserQuestion", questions=[]), "")

    def test_a_report_written_before_a_task_finished_does_not_close_the_order(self):
        self.start()
        self.assertEqual(self.run_cmd("report").returncode, 1)
        report = os.path.join(os.path.dirname(self.order_path()), "report.md")
        text = "\n".join(line for line in self.read(report).splitlines() if not line.startswith("> "))
        self.write(text.replace("TBD", "decided"), report)
        self.assertEqual(self.run_cmd("report").returncode, 0)
        self.edit("- [ ] N1 SCOPE-03: refuse a double booking",
                  "- [x] N1 SCOPE-03: refuse a double booking — PR: https://github.com/o/r/pull/41")
        p = self.run_cmd("close")
        self.assertEqual(p.returncode, 1)
        self.assertIn("N1 has no `path:line`", p.stdout)
        self.assertIn("the count line under the title must read 1 done", p.stdout)
        self.write(self.read(report) + "\n### N1\n- `src/booking/create.ts:48`: the lock\n", report)
        self.assertIn("pull request link is not in the report", self.run_cmd("close").stdout)

    def test_save_goes_on_after_another_machine_saved_the_same_order(self):
        self.start()
        date = os.path.basename(os.path.dirname(self.order_path()))
        self.assertEqual(self.run_cmd("save").returncode, 0)
        other, home = os.path.join(self.tmp.name, "other"), os.path.join(self.tmp.name, "home2")
        os.makedirs(home)
        env = dict(self.env, HOME=home, USERPROFILE=home)
        self.git(self.tmp.name, "clone", "-q", self.origin, other)
        for key, value in (("user.name", "Owner"), ("user.email", "owner@example.com"), ("commit.gpgsign", "false")):
            self.git(other, "config", key, value)
        self.assertEqual(self.run_cmd("resume", cwd=other, env=env).returncode, 0)
        path = os.path.join(other, ".agents", "night", date, "order.md")
        self.write(self.read(path).replace("- [ ] N2 SCOPE-05", "- [x] N2 SCOPE-05"), path)
        self.assertEqual(self.run_cmd("save", cwd=other, env=env).returncode, 0)
        self.edit("- [ ] N1 SCOPE-03", "- [x] N1 SCOPE-03")
        p = self.run_cmd("save")
        self.assertEqual(p.returncode, 0, p.stdout)
        saved = self.git(self.origin, "show", f"refs/heads/night/{date}/order:.agents/night/{date}/order.md")
        self.assertIn("- [x] N1 SCOPE-03", saved)
        self.assertEqual(self.git(self.origin, "rev-list", "--count", f"refs/heads/night/{date}/order"), "4")

    def test_resume_leaves_an_order_whose_time_ran_out(self):
        self.start()
        self.edit(self.read().split("- Until: ")[1].split("\n")[0], stamp(-1))
        self.assertEqual(self.run_cmd("save").returncode, 0)
        other = os.path.join(self.tmp.name, "other")
        self.git(self.tmp.name, "clone", "-q", self.origin, other)
        p = self.run_cmd("resume", cwd=other)
        self.assertEqual(p.returncode, 1)
        self.assertIn("it is not resumed", p.stdout)
        self.assertFalse(os.path.exists(os.path.join(other, ".agents", "night")))


def kit_night_brief(root, env):
    code = "import sys, kit_night; print(kit_night.brief_line(sys.argv[1]))"
    p = subprocess.run([sys.executable, "-c", code, root], cwd=HERE, env=env, capture_output=True, text=True,
                       timeout=60)
    return p.stdout.strip()


if __name__ == "__main__":
    unittest.main()
