#!/usr/bin/env python3
"""
SessionStart hook: tells an owner who already has a profile what a kit update changed.

An existing profile needs no migration. It stores only what the owner chose; every other
switch comes from DEFAULTS at read time, so a switch added by an update is on from the
first session and nothing the owner set is touched. What an update cannot do by itself:

  - tell the owner the new switches exist, so they can turn one off knowingly;
  - refresh the copies `kit_install.py` wrote into other tools (Codex, Kimi, OpenCode,
    Kilo Code, Cline): those are static until the command runs again.

So, once per kit version, this hook asks the agent to say in a few lines what is new,
which switches were added and which installs are stale, then records the version in the
local profile as `kit_version` (without touching `updated`, which decides whether the
local or the synced profile wins).

Quiet when there is no profile (kit-setup handles that), when the version was already
announced, and when the profile exists only as the synced `sabry-profile` skill: a cloud
container cannot remember the announcement, and repeating it in every session would be
noise. `kit_update.py status` prints the same information on demand.

Switch: SABRY_KIT_UPDATE_NOTICE=0. Exit 0 on any failure.
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
try:
    import kit_config
    import kit_profile
except Exception:
    sys.exit(0)

KIT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BEFORE_TRACKING = "0.2.0"
WHATS_NEW = {
    "0.16.0": {
        "summary": [
            "the kit counts what it refuses and what is repeated, on your memory server: rule names and numbers only, never code, commands or your words",
            "each session starts with a `Kit:` line: lessons, corrections, repeated mistakes, and when the kit was last maintained",
            "the weekly maintenance starts from those counts and opens a pull request with its evidence; you merge",
            "the server knows the last maintenance, so a session on a new Claude account starts it again when it is overdue",
        ],
        "switches": ["learn_events", "weekly_maintenance"],
    },
    "0.11.0": {
        "summary": [
            "`python3 hooks/relay.py list` shows what each saved session holds: its name, the files it changed, what went, what waits and what was kept out and why",
            "a snapshot is read before it leaves: a file with a line that reads like a secret stays at its last committed version, and an unpushed commit that carries one holds the snapshot until it is pushed or amended",
            "a file kept out by its name (`.env.example`, `.relayignore`) is no longer deleted when a session is restored",
            "restoring a session into a checkout that has work in it no longer stops: the session goes to a new worktree beside it, and a missing pushed commit is fetched or named",
            "`python3 hooks/relay.py delete KEY` deletes one saved session from the server and this machine; nothing is deleted on a timer",
            "the commit secret scan no longer stalls on a long line: a minified or generated file is read in milliseconds, with the same findings",
            "a session's changes can be read without git: the connector's `relay_file` shows one file's diff and `relay_transcript` pages through the conversation; a diff leaves only when every line of it passes the secret scanners",
        ],
        "switches": [],
    },
    "0.10.0": {
        "summary": [
            "the kit lives on your memory server: your profile, every lesson and preference, where each project stands and each night run are kept there by the hooks, for every machine and cloud session",
            "run `python3 hooks/shared_memory.py login` once on each machine, so its token gets the kit scopes; until then everything works as before",
            "a change to the working mode, the git identity or your notes that comes from the server waits for your yes; name, language, style and stack apply by themselves with a line that says what changed",
            "`kit_project.py board` lists every project with its gate and its last night; a server that is down costs nothing, everything waits and goes out later",
        ],
        "switches": [],
    },
    "0.9.0": {
        "summary": [
            "/sabry-kit:kit-project runs a whole project through six gates (Go/No-Go, Scope, Technical, Release, Production, Closure), for client projects and your own products",
            "one state file per project, a template for every document, and a line in the session brief with the phase and what the next gate still needs",
            "each SCOPE line is followed through the plans to G4 (`kit_project.py coverage`), and one note appears when code is written before the technical gate",
            "`pdf` makes the client's copy of the scope, the UAT acceptance or the handover record",
            "plain sentences run it: \"the client signed\" is recorded, a feature outside the scope becomes a change request, no command to remember",
            "a project with no state gets one brief line offering init; nothing else changes until you run it",
            "/sabry-kit:kit-night: say you are going to sleep, answer every question once, and wake up to draft pull requests with a review map each; nothing is merged or deployed without you",
        ],
        "switches": ["project_spine", "night_run"],
    },
    "0.4.0": {
        "summary": [
            "122 playbooks (billing, inventory, booking, payments in Egypt, security, frontend, DevOps, AI): the 1 to 3 that match a request are injected with it, and your project's conventions always win over them",
            "Opus and Fable get a short version: the decision and the edge cases only",
            "the kit blocks the end of a turn once when code changed and no test or typecheck ran",
        ],
        "switches": ["playbooks", "code_traps"],
    },
    "0.3.1": {
        "summary": [
            "replies stay in your language for the whole session: a short reminder with every message, and a correction during and at the end of a turn when a reply drifts to English",
            "a scope table (what changes, what stays) before changes across repos or shared API fields, and approval before code",
            "files sent to you as .md or .pdf with the key content repeated in the reply",
        ],
        "switches": ["turn_anchor"],
    },
    "0.3.0": {
        "summary": [
            "lessons: your corrections are recorded and shown again in later sessions",
            "long-task plans: a checkbox plan that survives session ends and compaction",
            "/sabry-kit:kit-orchestrate and eight new agents",
            "injected rules are about 40% shorter and now reach the model in full",
        ],
        "switches": ["lessons", "long_task_plans"],
    },
}


def parse(version):
    """(major, minor, patch, final): a pre-release such as 0.3.0-rc1 sorts before 0.3.0."""
    core, _, pre = str(version or "").strip().lstrip("vV").partition("-")
    out = []
    for part in core.split(".")[:3]:
        digits = "".join(c for c in part if c.isdigit())
        out.append(int(digits) if digits else 0)
    return tuple(out + [0] * (3 - len(out))) + (0 if pre else 1,)


def current_version():
    try:
        with open(os.path.join(KIT, ".claude-plugin", "plugin.json"), encoding="utf-8") as fh:
            return str(json.load(fh).get("version") or "")
    except Exception:
        return ""


def read_json(path):
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def stale_installs(current):
    manifest = read_json(os.path.join(kit_config.home(), kit_config.STORAGE_DIR, "sabry-kit-install.json"))
    return sorted(t for t, entry in manifest.items()
                  if isinstance(entry, dict) and parse(entry.get("version")) < parse(current))


def changes(seen, current):
    summary, switches = [], []
    for version in sorted(WHATS_NEW, key=parse):
        if parse(seen) < parse(version) <= parse(current):
            summary += WHATS_NEW[version]["summary"]
            switches += WHATS_NEW[version]["switches"]
    return summary, switches


def status():
    current = current_version()
    local = read_json(kit_config.user_profile_path())
    seen = local.get("kit_version") or (BEFORE_TRACKING if local else "")
    summary, switches = changes(seen or BEFORE_TRACKING, current)
    chosen = local.get("settings") if isinstance(local.get("settings"), dict) else {}
    off = [s for s in switches if chosen.get(s) is False]
    return {"kit": current, "profile_saved_with": seen or None, "new": summary,
            "new_switches": switches, "switched_off_by_owner": off, "stale_installs": stale_installs(current)}


def stamp(path, data, current):
    data["kit_version"] = current
    try:
        kit_profile.write_json(path, data)
        return True
    except OSError:
        return False


def notice():
    if os.environ.get("SABRY_KIT_UPDATE_NOTICE", "").strip().lower() in kit_config.FALSE:
        return ""
    current = current_version()
    path = kit_config.user_profile_path()
    local = read_json(path)
    if not current or not local:
        return ""
    seen = local.get("kit_version") or BEFORE_TRACKING
    if parse(seen) >= parse(current):
        return ""
    summary, switches = changes(seen, current)
    stale = stale_installs(current)
    if not stamp(path, local, current):
        return ""
    if not summary and not stale:
        return ""
    script = os.path.join(KIT, "hooks", "kit_install.py").replace("\\", "/")
    lines = [f"[kit-update] sabry-kit is now {current}; the owner's profile was saved with {seen}. Their own "
             "choices are unchanged. In your first reply, tell the owner in at most four short lines, in "
             "their language:"]
    if summary:
        lines.append("- New: " + " · ".join(summary) + ".")
    if switches:
        lines.append("- New switches, on by default: " + ", ".join(f"`{s}`" for s in switches)
                     + ". `/sabry-kit:kit-setup` turns any of them off.")
    if stale:
        lines.append("- Installed copies in other tools are older and need a refresh: "
                     + " · ".join(f'`python3 "{script}" --target {t}`' for t in stale) + ".")
    lines.append("Say it once; this note does not repeat for this version.")
    return "\n".join(lines)


def main():
    if sys.argv[1:2] == ["status"]:
        print(json.dumps(status(), indent=2, ensure_ascii=False))
        return 0
    text = notice()
    if text:
        print(json.dumps({"hookSpecificOutput": {"hookEventName": "SessionStart", "additionalContext": text}},
                         ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:
        sys.exit(0)
