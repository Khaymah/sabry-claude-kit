#!/usr/bin/env python3
"""
Keeps Claude Code's own commit and PR attribution off, and removes the GitHub workflow
older kit versions installed.

    attribution-guard.py            SessionStart: in a project whose `origin` is on GitHub,
                                    sets `attribution` in .claude/settings.json (the official
                                    switch, read in cloud sessions too) and deletes
                                    .github/workflows/no-ai-attribution.yml when the kit wrote
                                    it. Says once what changed, so it gets committed.
    attribution-guard.py status     What is in place, for kit-doctor and for people.

The workflow was removed because it failed to start on GitHub (`startup_failure`) and
spent Actions minutes on every PR, issue and comment. A workflow file the kit did not
write (no kit marker in it) is never touched. `github_owners` in the profile limits this
to those owners or organisations; empty means every GitHub repository the owner opens.

What this cannot change: the line a cloud session's platform appends to a PR body after
the request leaves the session, and GitHub's "with Claude" badge on timeline events.

Switch: `"attribution_guard": false` or SABRY_KIT_ATTRIBUTION_GUARD=0. Exit 0 on failure.
"""
import json
import os
import re
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import kit_config

MARKER = "sabry-kit:no-ai-attribution"
WORKFLOW = ".github/workflows/no-ai-attribution.yml"
ATTRIBUTION = {"commit": "", "pr": "", "sessionUrl": False}
GITHUB = re.compile(r"github\.com[:/]([^/\s]+)/([^/\s]+?)(?:\.git)?/?$", re.I)


def git(root, *args):
    try:
        p = subprocess.run(["git", "-c", "core.fsmonitor=", "-C", root] + list(args),
                           capture_output=True, text=True, timeout=5)
        return p.stdout.strip() if p.returncode == 0 else ""
    except Exception:
        return ""


def github_repo(root):
    m = GITHUB.search(git(root, "remote", "get-url", "origin"))
    return (m.group(1), m.group(2)) if m else None


def allowed(owner, profile):
    owners = profile.get("github_owners")
    if not isinstance(owners, list) or not owners:
        return True
    return owner.lower() in {str(o).lower() for o in owners}


def read(path):
    try:
        with open(path, encoding="utf-8") as fh:
            return fh.read()
    except (OSError, ValueError):
        return None


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(text)
    os.replace(tmp, path)


def kit_wrote(text):
    return bool(text) and MARKER in text.split("\n", 1)[0]


def remove_workflow(root):
    path = os.path.join(root, *WORKFLOW.split("/"))
    real_root = os.path.realpath(root)
    if os.path.islink(path) or os.path.dirname(os.path.realpath(path)) != os.path.join(real_root, ".github", "workflows"):
        return None
    if not kit_wrote(read(path)):
        return None
    os.remove(path)
    return "removed"


def ensure_settings(root):
    path = os.path.join(root, ".claude", "settings.json")
    if os.path.islink(path):
        return None
    raw = read(path)
    data = {}
    if raw is not None:
        try:
            data = json.loads(raw)
        except ValueError:
            return None
        if not isinstance(data, dict):
            return None
    current = data.get("attribution") if isinstance(data.get("attribution"), dict) else {}
    wanted = dict(current, **ATTRIBUTION)
    if wanted == data.get("attribution"):
        return None
    data["attribution"] = wanted
    write(path, json.dumps(data, indent=2, ensure_ascii=False) + "\n")
    return "set"


def status(root):
    repo = github_repo(root) if root else None
    path = os.path.join(root, *WORKFLOW.split("/")) if root else ""
    current = read(path) if root else None
    settings = read(os.path.join(root, ".claude", "settings.json")) if root else None
    try:
        attribution = json.loads(settings).get("attribution") if settings else None
    except Exception:
        attribution = None
    return {"github_repo": "/".join(repo) if repo else None,
            "workflow": "missing" if current is None else "kit" if kit_wrote(current) else "not the kit's",
            "settings_attribution_off": attribution == dict(attribution or {}, **ATTRIBUTION) if attribution else False}


def emit(event, text):
    print(json.dumps({"hookSpecificOutput": {"hookEventName": event, "additionalContext": text}},
                     ensure_ascii=False))


def start(payload, root):
    repo = github_repo(root)
    if not repo or not allowed(repo[0], kit_config.load_profile(root)):
        return
    workflow, settings = remove_workflow(root), ensure_settings(root)
    if not workflow and not settings:
        return
    parts = []
    if workflow:
        parts.append(f"`{WORKFLOW}` (installed by an older kit version) was removed")
    if settings:
        parts.append("`.claude/settings.json` now turns Claude Code's own commit and PR attribution off")
    emit("SessionStart", "[attribution-guard] " + " and ".join(parts) + ". Tell the owner in one line, then "
         "commit the change with the next commit (or on their go-ahead).")


def main():
    if sys.argv[1:2] == ["status"]:
        print(json.dumps(status(kit_config.project_root()), indent=2, ensure_ascii=False))
        return 0
    if "--after" in sys.argv[1:]:
        return 0
    try:
        payload = json.load(sys.stdin) if not sys.stdin.isatty() else {}
    except Exception:
        return 0
    if not isinstance(payload, dict):
        return 0
    root = kit_config.project_root(payload.get("cwd"))
    if not root or not kit_config.enabled("attribution_guard", root):
        return 0
    start(payload, root)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:
        sys.exit(0)
