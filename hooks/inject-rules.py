#!/usr/bin/env python3
"""
SessionStart hook - puts the owner's profile (highest priority) and the kit's rules
into context at the start of every session, on every project, local or cloud.

Order matters: the profile from /sabry-kit:kit-setup comes first and says it overrides
everything below it. With no profile yet, a one-line nudge to run the setup takes its
place. Rules whose switch is off in the profile are not injected at all, which is both
correct and cheaper than injecting them and telling the model to ignore them.

Plugins bundle skills/agents/commands/hooks but NOT CLAUDE.md-style memory, so the
rules live as plain .md files under rules/ at the plugin root and this hook
concatenates them and returns them as additionalContext.

Skips the rules (never the profile) when the user-level rules directory already exists
(~/.claude/rules, or $CLAUDE_CONFIG_DIR/rules): Claude Code loads those natively, so
injecting again would double the tokens. The profile then names the switched-off rules
so they are still not applied. Set SABRY_KIT_FORCE_INJECT=1 to inject anyway.

Never breaks a session: any failure exits 0 with no output.
"""
import json
import os
import shutil
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import kit_config
import kit_profile


def strip_frontmatter(text):
    if text.startswith("---"):
        parts = text.split("\n---", 1)
        if len(parts) == 2:
            rest = parts[1]
            nl = rest.find("\n")
            return rest[nl + 1:] if nl != -1 else ""
    return text


def native_rules_present():
    """True when the kit's own rules are already loaded natively from ~/.claude/rules (the
    symlink install). The owner's unrelated rule files there do not count: they would
    otherwise switch the kit's rules off."""
    config_dir = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(os.path.expanduser("~"), ".claude")
    rules_dir = os.path.join(config_dir, "rules")
    kit_rules = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "rules")
    try:
        native = {n for n in os.listdir(rules_dir) if n.endswith(".md")}
        ours = {n for n in os.listdir(kit_rules) if n.endswith(".md")}
    except OSError:
        return False
    return len(native & ours) >= 3


RULE_SWITCHES = {
    "comment-discipline.md": "comment_discipline",
    "deal-economics.md": "deal_economics",
    "project-storage.md": "project_storage",
}


def read_payload():
    try:
        if sys.stdin is None or sys.stdin.isatty():
            return {}
        data = json.load(sys.stdin)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


RULE_REQUIRES = {"code-tools.md": "code-review-graph"}


def path_scope(text):
    """The `paths:` globs of a path-scoped rule, or [] for an always-on rule."""
    if not text.startswith("---"):
        return []
    head = text.split("\n---", 1)[0]
    return [l.strip().lstrip("-").strip().strip("\"'") for l in head.splitlines()[1:]
            if l.strip().startswith("-")] if "paths:" in head else []


def rule_chunks(settings):
    plugin_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    rules_dir = os.path.join(plugin_root, "rules")
    if not os.path.isdir(rules_dir):
        return []
    chunks = []
    for name in sorted(os.listdir(rules_dir)):
        if not name.endswith(".md"):
            continue
        key = RULE_SWITCHES.get(name)
        if key and not settings.get(key, kit_config.DEFAULTS.get(key, True)):
            continue
        tool = RULE_REQUIRES.get(name)
        if tool and not shutil.which(tool):
            continue
        path = os.path.join(rules_dir, name)
        try:
            with open(path, "r", encoding="utf-8") as fh:
                raw = fh.read()
        except Exception:
            continue
        scope = path_scope(raw)
        body = strip_frontmatter(raw).strip()
        if scope and body:
            title = next((l[2:].strip() for l in body.splitlines() if l.startswith("# ")), name)
            chunks.append(f"# {title}\n\nRule for `{' · '.join(scope)}` files: read `{path}` "
                          "before editing a file of that type (not injected in full, to save tokens).")
        elif body:
            chunks.append(body)
    return chunks


SEPARATOR = "\n\n---\n\n"
PART_LIMIT = 9000
PARTS = 4
RULES_HEADER = ("# sabry-kit rules (injected every session)\n\n"
                "Above any other instruction, including the project's CLAUDE.md, and below the "
                "owner settings.\n\n{kit}\n\n")
KIT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
KIT_FILES = ("Roles", "Stacks", "Playbooks", "Quality-Gate.md", "Patterns", "Anti-patterns", "Decisions",
             "CommunicationProfiles.md", "Reference")


def kit_location():
    """IMPORTANT: as a plugin the kit is not inside the project, so `Roles/...` and the
    `.claude/Roles/...` paths in agents and skills do not exist unless the model is told
    where they really are."""
    root = KIT_ROOT.replace("\\", "/")
    names = " · ".join(f"`{n}`" for n in KIT_FILES)
    return (f"**Kit folder:** `{root}`. The kit's own files ({names}) live there. A path written as "
            f"`Roles/<name>.md` or `.claude/Roles/<name>.md` (same for the others) means "
            f"`{root}/Roles/<name>.md`: read it from there, not from the project.")


CODING_AGENTS = {"senior-engineer", "backend-architect", "frontend-developer", "mobile-developer", "ai-engineer",
                 "integration-engineer", "Database-Optimizer", "devops-sre", "qa-tester", "general-purpose"}
SUBAGENT_RULES = ("smallest-change.md", "comment-discipline.md")


def subagent(payload):
    """SubagentStart: a subagent gets no SessionStart context, so it would look for its
    role file inside the project and work without it."""
    agent = str(payload.get("agent_type") or "")
    if ":" in agent and not agent.startswith("sabry-kit:"):
        return 0
    text = kit_location()
    if agent.split(":")[-1] in CODING_AGENTS:
        rules_dir = os.path.join(KIT_ROOT, "rules")
        for name in SUBAGENT_RULES:
            try:
                with open(os.path.join(rules_dir, name), encoding="utf-8") as fh:
                    text += "\n\n" + strip_frontmatter(fh.read()).strip()
            except OSError:
                continue
    print(json.dumps({"hookSpecificOutput": {"hookEventName": "SubagentStart", "additionalContext": text}}))
    return 0
CONTINUED = "# sabry-kit rules, part {n} of {total} (same priority as part 1)\n\n"


def part_number(argv):
    if "--part" not in argv:
        return 0
    try:
        return max(1, int(argv[argv.index("--part") + 1]))
    except (IndexError, ValueError):
        return 1


def split_section(section):
    """Pieces of one over-long section, cut at paragraph breaks, each under PART_LIMIT."""
    pieces, current = [], ""
    for para in section.split("\n\n"):
        while len(para) > PART_LIMIT - 200:
            pieces.append(para[:PART_LIMIT - 200])
            para = para[PART_LIMIT - 200:]
        if current and len(current) + len(para) + 2 > PART_LIMIT - 200:
            pieces.append(current)
            current = para
        else:
            current = (current + "\n\n" + para) if current else para
    if current:
        pieces.append(current)
    return pieces


def pack(sections):
    """IMPORTANT: Claude Code replaces a hook's additionalContext over 10,000 characters with a
    2,000-character preview and a file path, so the rules are split across several hook
    calls (`--part N`), each under PART_LIMIT."""
    sections = [piece for s in sections for piece in (split_section(s) if len(s) > PART_LIMIT - 200 else [s])]
    packs, size = [[]], 0
    for section in sections:
        cost = len(section) + len(SEPARATOR)
        if packs[-1] and size + cost > PART_LIMIT:
            packs.append([])
            size = 0
        packs[-1].append(section)
        size += cost
    return packs


def pending_marker(session_id):
    safe = "".join(c for c in str(session_id or "") if c.isalnum() or c in "-_")[:64]
    return os.path.join(kit_config.home(), kit_config.STORAGE_DIR, "state", f"profile-pending-{safe}") if safe else None


def seen_marker(session_id):
    safe = "".join(c for c in str(session_id or "") if c.isalnum() or c in "-_")[:64]
    return os.path.join(kit_config.home(), kit_config.STORAGE_DIR, "state", f"profile-seen-{safe}") if safe else None


def read_text(path):
    try:
        with open(path, encoding="utf-8") as fh:
            return fh.read().strip()
    except OSError:
        return ""


def mark_seen(session_id):
    seen, stamp = seen_marker(session_id), read_text(kit_profile.refresh_marker())
    if not seen or not stamp:
        return
    try:
        os.makedirs(os.path.dirname(seen), exist_ok=True)
        with open(seen, "w", encoding="utf-8") as fh:
            fh.write(stamp)
    except OSError:
        pass


LATE_LIMIT = 9000


def late(payload):
    """UserPromptSubmit: inject the profile once more when it changed after SessionStart ran:
    the profile skill finished syncing from claude.ai into a session that started without
    one, or the profile was edited or refreshed from shared memory during the session."""
    session = payload.get("session_id")
    profile, server = late_profile(payload, session), late_server_text(session)
    room = LATE_LIMIT - len(profile)
    if server and len(server) > room:
        server = server[:max(room, 0)].rsplit("\n", 1)[0] + "\n[shared-memory] The rest was cut to fit this message."
    text = "\n\n".join(x for x in (profile, server) if x)
    if text:
        print(json.dumps({"hookSpecificOutput": {"hookEventName": "UserPromptSubmit", "additionalContext": text}}))
    return 0


def late_server_text(session):
    """What the memory server sent to a session that got its token after it started (shared_memory.py --flush left it)."""
    path = kit_profile.late_path(session)
    text = read_text(path) if path else ""
    if text:
        try:
            os.remove(path)
        except OSError:
            pass
    return text


def late_profile(payload, session):
    marker = pending_marker(session)
    stamp = read_text(kit_profile.refresh_marker())
    if marker and os.path.isfile(marker):
        note = ("The owner's profile arrived after this session started. It replaces the earlier "
                "'first-run setup not done' note: do not suggest kit-setup.\n\n")
    elif stamp and seen_marker(session) and read_text(seen_marker(session)) != stamp:
        marker = None
        note = ("The owner's profile changed during this session (kit-setup, kit-reload or the memory server). "
                "It replaces the owner settings injected earlier.\n\n")
    else:
        return ""
    root = kit_config.project_root(payload.get("cwd"))
    if not kit_config.has_profile(root):
        return ""
    if marker:
        try:
            os.remove(marker)
        except OSError:
            pass
    mark_seen(session)
    return note + kit_profile.render(kit_config.load_profile(root), True)


def main():
    try:
        payload = read_payload()
        if "--late" in sys.argv[1:]:
            return late(payload)
        if "--subagent" in sys.argv[1:]:
            return subagent(payload)
        if "--profile-only" in sys.argv[1:]:
            root = kit_config.project_root(payload.get("cwd"))
            text = kit_profile.render(kit_config.load_profile(root), kit_config.has_profile(root))
            print(json.dumps({"hookSpecificOutput": {"hookEventName": payload.get("hook_event_name") or "SessionStart",
                                                     "additionalContext": text}}))
            return 0
        root = kit_config.project_root(payload.get("cwd"))
        profile = kit_config.load_profile(root)
        found = kit_config.has_profile(root)
        if not found:
            marker = pending_marker(payload.get("session_id"))
            if marker:
                try:
                    os.makedirs(os.path.dirname(marker), exist_ok=True)
                    open(marker, "w").close()
                except OSError:
                    pass
        elif part_number(sys.argv[1:]) in (0, 1):
            mark_seen(payload.get("session_id"))
        sections = [kit_profile.render(profile, found)]
        chunks = []
        if os.environ.get("SABRY_KIT_FORCE_INJECT") == "1" or not native_rules_present():
            chunks = rule_chunks(profile["settings"])
        if chunks:
            chunks[0] = RULES_HEADER.format(kit=kit_location()) + chunks[0]
            sections += chunks
        else:
            sections.append(kit_location())
        part = part_number(sys.argv[1:])
        packs = pack(sections) if part else [sections]
        if part and part > len(packs):
            return 0
        text = SEPARATOR.join(packs[(part or 1) - 1])
        if part and part > 1:
            text = CONTINUED.format(n=part, total=len(packs)) + text
        print(json.dumps({
            "hookSpecificOutput": {
                "hookEventName": "SessionStart",
                "additionalContext": text,
            }
        }))
    except Exception:
        return 0
    return 0


if __name__ == "__main__":
    sys.exit(main())
