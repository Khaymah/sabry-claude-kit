#!/usr/bin/env python3
"""
What the kit learns from its own work. A hook that refuses something, a turn that ends with no check
run, a correction from the owner, a lesson shown or repeated: each is one small event for the owner's
memory server, sent with the next flush (shared_memory.py). The server counts them per week, and
/sabry-kit:self-maintain starts from those counts.

An event is its kind, the rule's name, the repository's name and the time. Never code, a command, a
path or anything the owner wrote. The same rule counts once per session. The rule names are a fixed
list on the server too (KitRules in server/src/kit/learning.ts): a new one is counted there as
"unlisted" until it is added.

It also writes the `Kit:` line of a session start from the counts the server returns, and says when the
weekly maintenance is overdue. The server knows the last run, whichever Claude account it ran on: a
cloud session starts it again, a machine offers it.

Switches: "learn_events": false (nothing is sent) · "weekly_maintenance": false (never asked for).
No failure here ever reaches the hook that called.
"""
import datetime
import hashlib
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
try:
    import kit_config
except Exception:
    kit_config = None

OVERDUE_DAYS = 10
RETRY_HOURS = 24


def on(switch, root):
    return bool(kit_config.enabled(switch, root)) if kit_config else True


def now():
    return datetime.datetime.now(datetime.timezone.utc)


def record(kind, ref="", payload=None, root=None, lesson=None, once=None):
    """Queues one event. `once` names what may count only once; by default this session."""
    try:
        sys.stdout.flush()
        payload = payload or {}
        root = root or (kit_config.project_root(payload.get("cwd")) if kit_config else None)
        import shared_memory
        if not on("learn_events", root) or not shared_memory.hub_known(root):
            return
        at = now()
        once = once or payload.get("session_id") or at.strftime("%Y-%m-%d")
        name = "e-" + hashlib.sha256(f"{once}|{kind}|{ref}|{lesson or ''}".encode("utf-8")).hexdigest()[:32]
        event = {"ClientId": name, "Kind": kind, "OccurredAt": at.strftime("%Y-%m-%dT%H:%M:%SZ")}
        event.update({k: v for k, v in (("Ref", ref), ("Lesson", lesson), ("Project", shared_memory.repo_name(root))) if v})
        shared_memory.kit_queue("events", name, event)
    except Exception:
        pass


def parsed(stamp):
    try:
        at = datetime.datetime.fromisoformat(str(stamp).replace("Z", "+00:00"))
        return at if at.tzinfo else None
    except ValueError:
        return None


def plural(count, word):
    return f"{count} {word}{'' if count == 1 else 's'}"


def session_line(learning, root=None):
    """The `Kit:` line for a session start, from the server's `Learning`. Empty when it has none."""
    if not isinstance(learning, dict) or not isinstance(learning.get("Lessons"), dict):
        return ""
    count = lambda part, kind: int((learning.get(part) or {}).get(kind) or 0)
    before = count("PreviousWeek", "LessonRepeat")
    facts = [plural(count("Lessons", "Active"), "lesson"), plural(count("Week", "Correction"), "correction") + " this week",
             plural(count("Week", "LessonRepeat"), "repeated mistake") + " this week" + (f" ({before} the week before)" if before else "")]
    dates, order = learning.get("Maintenance"), ""
    if isinstance(dates, dict) and on("weekly_maintenance", root):
        done, started = parsed(dates.get("DoneAt")), parsed(dates.get("StartedAt"))
        days = (now() - done).days if done else None
        facts.append("last kit maintenance " + ("never" if days is None else "today" if days == 0 else plural(days, "day") + " ago"))
        waiting = started and (not done or started > done) and now() - started < datetime.timedelta(hours=RETRY_HOURS)
        if (days is None or days >= OVERDUE_DAYS) and not waiting:
            order = overdue()
    return ("[kit] " + " · ".join(facts) + ".\nPut this in your greeting as one line that starts with `Kit:`, in the owner's "
            "language. The counts are a minimum: a mistake nobody recorded is not in them." + order)


def overdue():
    if os.environ.get("CLAUDE_CODE_REMOTE", "").lower() != "true":
        return ("\nThe weekly maintenance is overdue. Say so in the same line, and that `طوّر الكيت` runs it.")
    skill = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "skills", "self-maintain", "SKILL.md")
    return ("\nThe weekly maintenance is overdue. The owner's standing order is that it runs on whichever account they use: once "
            f"their request is answered, follow \"Weekly routine\" in `{skill.replace(os.sep, '/')}`, without asking, and say in one "
            "line what you did. Not in a session that is itself running the maintenance or a night order.")
