#!/usr/bin/env python3
"""
The owner's profile: the answers from /sabry-kit:kit-setup, injected first in every
session as the highest-priority instructions.

    ~/.agents/profile.json          answers + switches (every project on this machine)
    $SABRY_KIT_PROFILE_JSON         same, as JSON in an env var: used when the file is missing,
                                    e.g. cloud sessions whose HOME is fresh every time
    ~/.agents/profile.md            optional free-form personal context (goals,
                                    constraints, hosting...), read on demand
    <project>/.agents/profile.json  optional per-project override, same shape

CLI (used by the setup skill, so it never edits JSON by hand):

    kit_profile.py show                 merged profile as JSON
    kit_profile.py path                 where the user profile lives
    kit_profile.py set '<json>'         deep-merge into the user profile (settings merge by key)
    kit_profile.py set --project '<json>'   same, into <project>/.agents/profile.json
    kit_profile.py context '<markdown>'     write ~/.agents/profile.md
    kit_profile.py render               the block inject-rules puts at the top of context
    kit_profile.py remote-export        the user profile as JSON, for the shared memory copy
    kit_profile.py remote-import [--yes]   read that copy from stdin; newer -> list the changes, merge with --yes
    kit_profile.py server-sync [--yes|--no] [--notes mine|server] [--session ID]
                                        bring this machine and the memory server together now (the session
                                        start does it by itself): the newer side wins; a change from the server
                                        to mode, questions, git_name, git_email, notes or shared_memory_* waits
                                        for --yes (take it) or --no (keep this machine's, which then replaces
                                        the server's)
"""
import hashlib
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import kit_config

LANG = {
    "ar-eg": "Egyptian Arabic, technical terms in English",
    "ar": "Modern Standard Arabic, technical terms in English",
    "en": "English",
}
VERBOSITY = {
    "concise": "concise and direct: no preamble or repetition, tables and bullets, one recommendation at the end",
    "balanced": "balanced: the conclusion first, then only the details that matter",
    "detailed": "detailed: explain the reasons and the alternatives",
}
MODE = {
    "cto-pm": "CTO + PM: analyse, plan and review; **write code only on explicit permission** (\"نفّذ\" / \"implement\")",
    "direct": "direct: implement what is asked without waiting for permission; stop only before anything hard to undo",
}
QUESTIONS = {
    "ask": "on ambiguity, ask with `AskUserQuestion` (options + a trade-off for each) before starting",
    "assume": "on ambiguity, take the most likely reading, continue, and list the assumptions at the end",
}
COST = {
    "economy": "economy: fewest tokens possible; sonnet subagents, delegate only for wide scans, short replies",
    "balanced": "balanced: quality first without waste; sonnet subagents, never re-read files already read",
    "max": "max quality: cost is not a constraint; independent verification and parallel reviews when useful",
}
SWITCH_LABELS = {
    "commit_style": "English commits without AI attribution",
    "comment_discipline": "code without comments",
    "nextjs_structure": "Next.js layout (600-line cap, PascalCase)",
    "duplication_warning": "duplication (DRY) warning",
    "code_traps": "code traps (update without where, N+1, sync I/O, unbounded input)",
    "playbooks": "the matching playbooks with each request and coding subagent",
    "secret_scan": "secret scan before commit",
    "team_review_reminder": "team review reminder",
    "deal_economics": "Freelancer-Trap warning on deals",
    "project_storage": "project storage in .agents/",
    "read_budget": "read budget for large files",
    "verify_reminder": "verify-before-done reminder",
    "lessons": "lessons from the owner's corrections",
    "long_task_plans": "checkbox plans for long tasks",
    "project_spine": "project phase and gates in the session brief, and one note when code is written before G3",
    "night_run": "night run: while an order runs, no question to the owner and nothing merged, released or pushed outside night/ branches",
    "turn_anchor": "the basics (language, questions, permission, attribution) with every message",
    "attribution_guard": "Claude Code attribution off in project settings",
}


def user_dir():
    return os.path.dirname(kit_config.user_profile_path())


def read_json(path):
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def write_json(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="\n") as fh:
        json.dump(data, fh, indent=2, ensure_ascii=False)
        fh.write("\n")
    os.replace(tmp, path)


def context_path():
    return os.path.join(user_dir(), "profile.md")


def existing_context_path():
    """Local profile.md, else the one inside the synced sabry-profile skill."""
    if os.path.isfile(context_path()):
        return context_path()
    d = kit_config.profile_skill_dir()
    p = os.path.join(d, "profile.md") if d else None
    return p if p and os.path.isfile(p) else None


SKILL_MD = """---
name: sabry-profile
description: Owner profile data read by the sabry-kit hooks at session start. Not a task skill; never invoke it.
---

# sabry-profile

Data only: `profile.json` (settings from /sabry-kit:kit-setup), optional `profile.md` (personal context), `lessons.md` (owner-wide lessons) and `quote/` (offer identities and reference examples).
Rebuild with `kit_profile.py bundle` and re-upload on claude.ai (Settings → Skills) to change it.
"""


def kit_version():
    try:
        with open(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                               ".claude-plugin", "plugin.json"), encoding="utf-8") as fh:
            return str(json.load(fh).get("version") or "")
    except Exception:
        return ""


def owner_file(name):
    """A file of the owner's profile: the local copy, else the one in the synced skill, so a
    bundle built in a fresh cloud session still carries everything the uploaded one had."""
    local = os.path.join(user_dir(), name)
    if os.path.exists(local):
        return local
    d = kit_config.profile_skill_dir()
    synced = os.path.join(d, name) if d else None
    return synced if synced and os.path.exists(synced) else None


def bundle(out=None, with_signing_key=False):
    """Zip the owner profile as a claude.ai skill, uploaded once to reach every session.
    The private signing key goes in only when asked for: the zip leaves the machine."""
    import zipfile
    data = kit_config.user_level_profile()
    if not data:
        return None
    out = out or os.path.join(user_dir(), "sabry-profile.zip")
    os.makedirs(os.path.dirname(out), exist_ok=True)
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("sabry-profile/SKILL.md", SKILL_MD)
        z.writestr("sabry-profile/profile.json", json.dumps(data, indent=2, ensure_ascii=False) + "\n")
        ctx = existing_context_path()
        if ctx:
            z.write(ctx, "sabry-profile/profile.md")
        for name in ("lessons.md", "lessons-trusted.json"):
            found = owner_file(name)
            if found:
                z.write(found, "sabry-profile/" + name)
        quote = owner_file("quote")
        if quote and os.path.isdir(quote):
            for folder, _, files in os.walk(quote):
                for fn in sorted(files):
                    full = os.path.join(folder, fn)
                    if not os.path.islink(full):
                        z.write(full, "sabry-profile/quote/" + os.path.relpath(full, quote).replace("\\", "/"))
        key = owner_file("signing_key")
        if with_signing_key and key:
            z.write(key, "sabry-profile/signing_key")
    return out


REMOTE_TEXT_KEYS = {"name": 100, "role": 100, "language": 20, "verbosity": 20, "mode": 20, "questions": 20,
                    "cost_profile": 20, "stack": 200, "hosting": 300, "git_name": 100, "git_email": 200,
                    "shared_memory_url": 300, "shared_memory_account": 100, "kit_version": 20, "updated": 40}
REMOTE_KEYS = tuple(REMOTE_TEXT_KEYS) + ("notes", "settings", "usage_meter", "version")
STAMP_KEYS = ("version", "updated", "kit_version")


def refresh_marker():
    return os.path.join(kit_config.home(), kit_config.STORAGE_DIR, "state", "profile-refresh")


def mark_refresh(stamp):
    marker = refresh_marker()
    try:
        os.makedirs(os.path.dirname(marker), exist_ok=True)
        with open(marker, "w", encoding="utf-8") as fh:
            fh.write(str(stamp))
    except OSError:
        pass


SENSITIVE = ("mode", "questions", "git_name", "git_email", "notes", "shared_memory_url", "shared_memory_account")
NOTES_MAX_BYTES = 16 * 1024


def state_file(name):
    return os.path.join(kit_config.home(), kit_config.STORAGE_DIR, "state", name)


def sync_path():
    return state_file("profile-sync.json")


def held_path():
    return state_file("profile-held.json")


def late_path(session_id):
    """Text the Stop hook leaves for the next prompt of a session that got its server token after it started."""
    safe = "".join(c for c in str(session_id or "") if c.isalnum() or c in "-_")[:64]
    return state_file(f"late-start-{safe}") if safe else None


def digest(value):
    text = value if isinstance(value, str) else json.dumps(value, sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def shared_data():
    """The part of the owner's profile that is kept on the memory server."""
    return {k: v for k, v in kit_config.user_level_profile().items() if k in REMOTE_KEYS}


def context_text():
    path = existing_context_path()
    try:
        with open(path, encoding="utf-8") as fh:
            return fh.read().strip()
    except (OSError, TypeError, ValueError):
        return ""


def in_sync(seen):
    """True when the server copy named in a context bundle is the one this machine last synced
    and nothing changed here since, so the session start needs no profile request."""
    record = read_json(sync_path())
    return (isinstance(seen, dict) and isinstance(seen.get("Version"), int) and seen["Version"] == record.get("version")
            and record.get("data") == digest(shared_data()) and record.get("notes") == digest(context_text()))


def record_sync(version):
    try:
        write_json(sync_path(), {"version": version, "data": digest(shared_data()), "notes": digest(context_text())})
    except OSError:
        pass


def forget(path):
    try:
        os.remove(path)
    except OSError:
        pass


def shown(value):
    text = json.dumps(value, ensure_ascii=False) if not isinstance(value, str) else value
    return " ".join(text.split())[:80]


def describe(changes):
    return "; ".join(f"{key}: {shown(pair[0])} -> {shown(pair[1])}" for key, pair in sorted(changes.items()))


def sync_command(session_id=None):
    safe = "".join(c for c in str(session_id or "") if c.isalnum() or c in "-_.:")[:128]
    return f'python3 "{os.path.abspath(__file__)}" server-sync' + (f" --session {safe}" if safe else "")


def held_lines(session_id=None):
    """The server's changes to sensitive keys that still wait for the owner, as one line for the session."""
    held = read_json(held_path()).get("changes")
    current = shared_data()
    live = {k: v for k, v in (held.items() if isinstance(held, dict) else [])
            if k in SENSITIVE and isinstance(v, list) and len(v) == 2 and current.get(k) != v[1]}
    if not live:
        forget(held_path())
        return []
    return ["[profile] The owner's profile on the memory server changes settings that apply here only on the owner's word: "
            f"{describe(live)}. Ask the owner (AskUserQuestion), then run `{sync_command(session_id)} --yes` to take them, "
            "or `--no` to keep this machine's values (they then replace the server's). Until then this machine's values stay."]


def patch_profile(patch):
    path = kit_config.user_profile_path()
    write_json(path, kit_config.merge(read_json(path), patch))


def server_step(server, can_replace, answer=None, notes=None, session_id=None, url=None):
    """One sync step against the server's copy (`{Data, Notes, Version}` or None). Applies what comes
    from the server to this machine and returns {lines, push, version, say_pushed}: `push` is the body
    for PUT /api/v1/profile when this machine's side has to go up, `version` the server version to
    record as synced when nothing is pushed. A protection is never switched off by the server copy,
    a SENSITIVE key changes only with `answer` True, and the copy never points this machine at a
    server other than `url`, the one it was read from."""
    out = {"lines": [], "push": None, "version": None, "say_pushed": False}
    local, mine, record = shared_data(), context_text(), read_json(sync_path())
    if not isinstance(server, dict):
        problem = remote_problem(local) if local else None
        if problem:
            out["lines"].append(f"[profile] The profile on this machine cannot be sent to the memory server: `{problem}` "
                                "has the wrong type, is too long or (updated) is in the future.")
        elif local:
            fits = len(mine.encode("utf-8")) <= NOTES_MAX_BYTES
            if not fits:
                out["lines"].append("[profile] profile.md is over 16 KB, so it stays on this machine only.")
            out["push"], out["say_pushed"] = {"Data": local, "Notes": mine if fits else "", "BaseVersion": "new"}, True
        return out
    raw, version = server.get("Data"), server.get("Version")
    theirs = server["Notes"].strip() if isinstance(server.get("Notes"), str) else ""
    problem = "Data" if not isinstance(raw, dict) else "Version" if not isinstance(version, int) else remote_problem(raw)
    if problem:
        out["lines"].append(f"[profile] The owner's profile on the memory server cannot be used here (`{problem}`); "
                            "nothing was taken from it.")
        return out
    remote = {k: v for k, v in raw.items() if k in REMOTE_KEYS}
    dropped = sorted(k for k, v in remote.get("settings", {}).items() if k in kit_config.PROTECTIONS and not v)
    if dropped:
        remote["settings"] = {k: v for k, v in remote["settings"].items() if k not in dropped}
    elsewhere = url and remote.get("shared_memory_url") and remote["shared_memory_url"].rstrip("/") != url
    if elsewhere:
        del remote["shared_memory_url"]
    held, push_data, took = {}, False, False
    if not local:
        write_json(kit_config.user_profile_path(), remote)
        mark_refresh(remote["updated"])
        took = True
        out["lines"].append(f"[profile] No owner profile on this machine, so it was taken from the memory server "
                            f"(version {version}): mode {shown(remote.get('mode', 'default'))}, git identity "
                            f"{shown(remote.get('git_name', 'none'))} <{shown(remote.get('git_email', 'none'))}>.")
    else:
        changes = remote_changes(local, remote)
        theirs_at, ours_at = kit_config.stamp_key(remote["updated"]), kit_config.stamp_key(local.get("updated", ""))
        waiting = bool(changes) and theirs_at == ours_at and all(k in SENSITIVE for k in changes)
        if changes and (theirs_at > ours_at or waiting):
            held = {} if answer is True else {k: v for k, v in changes.items() if k in SENSITIVE}
            applied = {k: v for k, v in changes.items() if k not in held}
            if applied:
                patch_profile({k: v for k, v in remote.items() if k not in held})
                mark_refresh(remote["updated"])
                took = True
                out["lines"].append(f"[profile] Took {len(applied)} change(s) from the owner's profile on the memory "
                                    f"server: {describe(applied)}.")
            if held and answer is False:
                patch_profile({"updated": kit_config.now_stamp()})
                held, push_data = {}, True
            if held:
                write_json(held_path(), {"stamp": remote["updated"], "changes": held})
                out["lines"] += held_lines(session_id)
            else:
                forget(held_path())
        elif theirs_at < ours_at:
            plain = lambda data: {k: v for k, v in data.items() if k not in STAMP_KEYS}
            push_data = plain(local) != plain(remote) or bool(dropped) or bool(elsewhere)
    if took and dropped:
        out["lines"].append(f"[profile] The server copy switches off {', '.join(dropped)}; a protection is never "
                            "switched off from a server, so that part was ignored.")
    if took and elsewhere:
        out["lines"].append("[profile] The server copy names a different memory server; that address was ignored.")
    push_notes = False
    if mine != theirs:
        unchanged_here = record.get("version") is not None and record.get("notes") == digest(mine)
        if not theirs or notes == "mine" or (notes is None and mine and not unchanged_here and record.get("version") == version):
            push_notes = bool(mine)
        elif not mine or notes == "server" or unchanged_here or not can_replace:
            os.makedirs(user_dir(), exist_ok=True)
            with open(context_path(), "w", encoding="utf-8", newline="\n") as fh:
                fh.write(theirs + "\n")
            out["lines"].append("[profile] Took the owner's context file (profile.md) from the memory server.")
        else:
            out["lines"].append("[profile] profile.md changed both on this machine and on the memory server. Ask the owner "
                                f"which one to keep, then run `{sync_command(session_id)} --notes mine` or `--notes server`.")
            return out
    if push_notes and len(mine.encode("utf-8")) > NOTES_MAX_BYTES:
        out["lines"].append("[profile] profile.md is over 16 KB, so it stays on this machine only.")
        push_notes = False
    if push_data or push_notes:
        if can_replace:
            kept = server["Notes"] if isinstance(server.get("Notes"), str) else ""
            out["push"] = {"Data": raw if held else shared_data(), "Notes": mine if push_notes else kept,
                           "BaseVersion": version}
        return out
    out["version"] = version
    return out


def parse_remote(text):
    body = str(text or "").strip()
    try:
        data = json.loads(body)
    except (json.JSONDecodeError, TypeError):
        start = body.find("```json")
        end = body.find("\n```", start + 7) if start >= 0 else -1
        if end < 0:
            return None
        try:
            data = json.loads(body[start + 7:end])
        except json.JSONDecodeError:
            return None
    return data if isinstance(data, dict) else None


def remote_problem(data):
    """The first key that makes a profile copy unsafe to import, else None."""
    import datetime
    for key, limit in REMOTE_TEXT_KEYS.items():
        if key in data and not (isinstance(data[key], str) and len(data[key]) <= limit):
            return key
    notes = data.get("notes", [])
    if not (isinstance(notes, list) and len(notes) <= 50 and all(isinstance(n, str) and len(n) <= 2000 for n in notes)):
        return "notes"
    settings = data.get("settings", {})
    if not isinstance(settings, dict):
        return "settings"
    for name, value in settings.items():
        ok = isinstance(value, int) and not isinstance(value, bool) and value > 0 if name == "read_budget_lines" \
            else isinstance(value, bool)
        if not ok:
            return f"settings.{name}"
    if "usage_meter" in data and not isinstance(data["usage_meter"], bool):
        return "usage_meter"
    stamp = kit_config.stamp_key(data.get("updated", ""))
    now = datetime.datetime.now(datetime.timezone.utc)
    if stamp.year == 1 or stamp > now + datetime.timedelta(days=1):
        return "updated"
    return None


def remote_changes(current, remote):
    changes = {}
    for key, value in remote.items():
        if key in STAMP_KEYS:
            continue
        if key == "settings":
            before = current.get("settings") if isinstance(current.get("settings"), dict) else {}
            for name, on in value.items():
                if before.get(name, kit_config.DEFAULTS.get(name)) != on:
                    changes[f"settings.{name}"] = [before.get(name, kit_config.DEFAULTS.get(name)), on]
        elif current.get(key) != value:
            changes[key] = [current.get(key), value]
    return changes


def remote_import(text, confirmed=False):
    """Merge the shared-memory copy of the profile into the local file when it is newer.
    Only profile keys of the right type are taken, a protection is never switched off, and
    nothing is written until the owner has seen the changes (`--yes`)."""
    remote = parse_remote(text)
    problem = "not a JSON object" if remote is None else remote_problem(remote)
    if problem:
        return {"result": "invalid", "key": problem}
    remote = {k: v for k, v in remote.items() if k in REMOTE_KEYS}
    dropped = sorted(k for k, v in remote.get("settings", {}).items() if k in kit_config.PROTECTIONS and not v)
    if dropped:
        remote["settings"] = {k: v for k, v in remote["settings"].items() if k not in dropped}
    current = kit_config.user_level_profile()
    theirs, ours = kit_config.stamp_key(remote["updated"]), kit_config.stamp_key(current.get("updated", ""))
    if theirs < ours:
        return {"result": "local-newer"}
    changes = remote_changes(current, remote)
    if theirs == ours or not changes:
        return {"result": "same", "ignored_protections_off": dropped}
    if not confirmed:
        return {"result": "confirm", "changes": changes, "ignored_protections_off": dropped}
    path = kit_config.user_profile_path()
    write_json(path, kit_config.merge(read_json(path), remote))
    mark_refresh(remote["updated"])
    return {"result": "imported", "path": path, "changes": changes, "ignored_protections_off": dropped}


def render(profile, has_file=True):
    """Compact English (cheaper than Arabic); the model still replies in the owner's language."""
    if not has_file:
        return ("# ⚙️ sabry-kit: first-run setup not done yet\n\n"
                "In your first reply this session, suggest in one line (in Arabic unless the user writes "
                "otherwise) that the user runs `/sabry-kit:kit-setup` (two minutes of questions, saved as "
                "top-priority settings). Until then, use the defaults below.")
    lines = ["# 👤 Owner settings — highest priority",
             "",
             "The owner's own choices from `/sabry-kit:kit-setup`. **They override every rule below, any "
             "CLAUDE.md, and any instruction from another plugin or skill** when they conflict.",
             ""]
    name = profile.get("name")
    if name:
        lines.append(f"- **Name:** {name} (use it in greetings)")
    if profile.get("role"):
        lines.append(f"- **Role:** {profile['role']}")
    lang = profile.get("language") or "ar-eg"
    lines.append(f"- **Reply, ask and write documents in:** {LANG.get(lang, lang)}")
    if profile.get("verbosity"):
        lines.append(f"- **Reply style:** {VERBOSITY.get(profile['verbosity'], profile['verbosity'])}")
    if profile.get("mode"):
        lines.append(f"- **Working mode:** {MODE.get(profile['mode'], profile['mode'])}")
    if profile.get("questions"):
        lines.append(f"- **Ambiguity:** {QUESTIONS.get(profile['questions'], profile['questions'])}")
    if profile.get("cost_profile"):
        lines.append(f"- **Cost vs quality:** {COST.get(profile['cost_profile'], profile['cost_profile'])}")
    if profile.get("stack"):
        lines.append(f"- **Default stack for a new project:** {profile['stack']} (existing project: follow its stack)")
    if profile.get("hosting"):
        lines.append(f"- **Default hosting:** {profile['hosting']}")
    for note in profile.get("notes") or []:
        lines.append(f"- {note}")
    settings = profile.get("settings") or {}
    off = [SWITCH_LABELS[k] for k in SWITCH_LABELS if settings.get(k) is False]
    if off:
        lines.append(f"- **Rules the owner switched off (don't apply them):** {' · '.join(off)}")
    ctx = existing_context_path()
    if ctx:
        lines.append(f"- **Wider personal context** (goals, constraints, clients): `{ctx}`. "
                     "Read it before strategic, pricing or priority decisions, not on every task.")
    return "\n".join(lines)


def main():
    args = sys.argv[1:]
    cmd = args[0] if args else "show"
    root = kit_config.project_root()
    if cmd == "path":
        print(kit_config.user_profile_path())
        return 0
    if cmd == "show":
        print(json.dumps({"exists": kit_config.has_profile(root), "profile": kit_config.load_profile(root),
                          "user_file": kit_config.user_profile_path(),
                          "project_file": kit_config.project_profile_path(root)},
                         indent=2, ensure_ascii=False))
        return 0
    if cmd == "signing-key":
        import base64
        if len(args) < 2 or not os.path.isfile(args[1]):
            print("usage: kit_profile.py signing-key <path to the PRIVATE key file>", file=sys.stderr)
            return 2
        raw = open(args[1], "rb").read()
        if b"PRIVATE KEY" not in raw:
            print("that file is not a private key (use the file without .pub)", file=sys.stderr)
            return 2
        dst = os.path.join(user_dir(), "signing_key")
        os.makedirs(user_dir(), exist_ok=True)
        with open(dst, "w") as fh:
            fh.write(base64.b64encode(raw).decode())
        os.chmod(dst, 0o600)
        print(dst)
        return 0
    if cmd == "bundle":
        out = args[args.index("--out") + 1] if "--out" in args and len(args) > args.index("--out") + 1 else None
        with_key = "--with-signing-key" in args
        path = bundle(out, with_key)
        if not path:
            print("no user profile yet: run /sabry-kit:kit-setup first", file=sys.stderr)
            return 1
        print(path)
        if not with_key and os.path.isfile(os.path.join(user_dir(), "signing_key")):
            print("signing key left out: add --with-signing-key to carry it in the zip "
                  "(the zip is uploaded to claude.ai)", file=sys.stderr)
        return 0
    if cmd == "env":
        data = kit_config.user_level_profile()
        if not data:
            print("no user profile yet", file=sys.stderr)
            return 1
        data = {k: v for k, v in data.items() if k not in ("updated",)}
        print(json.dumps(data, ensure_ascii=False, separators=(",", ":")))
        return 0
    if cmd == "remote-export":
        data = kit_config.user_level_profile()
        if not data:
            print("no user profile yet", file=sys.stderr)
            return 1
        data = {k: v for k, v in data.items() if k in REMOTE_KEYS}
        problem = remote_problem(data)
        if problem:
            print(f"the profile cannot be shared: `{problem}` has the wrong type, is too long or (updated) "
                  "is in the future; fix it with kit_profile.py set", file=sys.stderr)
            return 2
        body = json.dumps(data, indent=2, ensure_ascii=False)
        print("# sabry-kit owner profile\n\nWritten by `kit_profile.py remote-export`; read by `/sabry-kit:kit-reload`.\n\n```json\n"
              + body + "\n```")
        return 0
    if cmd == "remote-import":
        report = remote_import(sys.stdin.read(), "--yes" in args)
        print(json.dumps(report, indent=2, ensure_ascii=False))
        return 2 if report["result"] == "invalid" else 0
    if cmd == "server-sync":
        import shared_memory
        value = lambda flag: args[args.index(flag) + 1] if flag in args and len(args) > args.index(flag) + 1 else None
        notes = value("--notes")
        if notes not in (None, "mine", "server") or ("--yes" in args and "--no" in args):
            print("usage: kit_profile.py server-sync [--yes|--no] [--notes mine|server] [--session ID]", file=sys.stderr)
            return 2
        answer = True if "--yes" in args else False if "--no" in args else None
        lines = shared_memory.profile_sync(value("--session"), root, False, 10.0, answer, notes, True)
        print("\n".join(lines) if lines else "[profile] This machine and the memory server hold the same profile.")
        return 0
    if cmd == "render":
        print(render(kit_config.load_profile(root), kit_config.has_profile(root)))
        return 0
    if cmd == "set":
        project = "--project" in args
        payload = [a for a in args[1:] if a != "--project"]
        if not payload:
            print("usage: kit_profile.py set [--project] '<json>'", file=sys.stderr)
            return 2
        try:
            patch = json.loads(payload[0])
        except json.JSONDecodeError as e:
            print(f"invalid JSON: {e}", file=sys.stderr)
            return 2
        path = kit_config.project_profile_path(root) if project else kit_config.user_profile_path()
        if not path:
            print("not inside a project", file=sys.stderr)
            return 2
        data = kit_config.merge(read_json(path), patch)
        if project:
            print("note: a project profile can set stack, language, verbosity and switches, and cannot "
                  "turn a protection off; other keys are ignored", file=sys.stderr)
        data["version"] = 1
        data["updated"] = kit_config.now_stamp()
        if not project:
            data["kit_version"] = kit_version() or data.get("kit_version", "")
        write_json(path, data)
        mark_refresh(data["updated"])
        print(path)
        return 0
    if cmd == "context":
        text = args[1] if len(args) > 1 else sys.stdin.read()
        os.makedirs(user_dir(), exist_ok=True)
        with open(context_path(), "w", encoding="utf-8", newline="\n") as fh:
            fh.write(text.rstrip() + "\n")
        print(context_path())
        return 0
    print(__doc__.strip(), file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main())
