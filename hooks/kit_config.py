"""
Shared configuration for every sabry-kit hook.

One source of truth for what the owner turned on or off, so the hooks, the setup
skill and the doctor never disagree. Resolution, lowest to highest:

    DEFAULTS  <  owner profile  <  <project>/.agents/profile.json  <  SABRY_KIT_<KEY> env

The owner profile is ~/.agents/profile.json and the `sabry-profile` skill synced from
claude.ai (uploaded once, it reaches every cloud environment and machine), merged key by
key with the newer one winning,
falling back to the SABRY_KIT_PROFILE_JSON environment variable.

`settings` holds the switches the hooks read. Everything else in a profile (name,
language, goals...) is free-form and only rendered into context by inject-rules.

Environment overrides use SABRY_KIT_<KEY> (for example SABRY_KIT_SOUNDS=0), so a
single session or a CI job can flip a switch without touching any file.

Every reader fails soft: a missing or broken profile means the defaults.
"""
import json
import os
import subprocess

DEFAULTS = {
    "project_storage": True,
    "keep_transcripts": True,
    "secret_scan": True,
    "install_git_hook": True,
    "sounds": True,
    "commit_style": True,
    "git_identity": True,
    "git_signing": True,
    "comment_discipline": True,
    "nextjs_structure": True,
    "duplication_warning": True,
    "code_traps": True,
    "playbooks": True,
    "team_review_reminder": True,
    "deal_economics": False,
    "usage_meter": False,
    "read_budget": True,
    "verify_reminder": True,
    "project_brief": True,
    "lessons": True,
    "long_task_plans": True,
    "project_spine": True,
    "night_run": True,
    "attribution_guard": True,
    "turn_anchor": True,
    "learn_events": True,
    "weekly_maintenance": True,
}

STORAGE_DIR = ".agents"
FALSE = ("0", "false", "off", "no")


def home():
    return os.path.expanduser("~")


def user_profile_path():
    return os.environ.get("SABRY_KIT_PROFILE") or os.path.join(home(), STORAGE_DIR, "profile.json")


def project_root(cwd=None):
    """Git top-level of cwd, else cwd itself. None for the home directory or a
    filesystem root, so the kit never sprinkles .agents/ into places that are not
    projects."""
    cwd = cwd or os.environ.get("CLAUDE_PROJECT_DIR") or os.getcwd()
    root = cwd
    try:
        p = subprocess.run(["git", "-c", "core.fsmonitor=", "-C", cwd, "rev-parse", "--show-toplevel"],
                           capture_output=True, text=True, timeout=5)
        if p.returncode == 0 and p.stdout.strip():
            root = p.stdout.strip()
    except Exception:
        pass
    root = os.path.abspath(root)
    if os.path.normcase(root) == os.path.normcase(os.path.abspath(home())):
        return None
    if os.path.dirname(root) == root:
        return None
    return root


def project_profile_path(root):
    return os.path.join(root, STORAGE_DIR, "profile.json") if root else None


def _load(path):
    if not path or not os.path.isfile(path):
        return {}
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def merge(base, patch):
    out = dict(base)
    for k, v in patch.items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = merge(out[k], v)
        else:
            out[k] = v
    return out


def stamp_key(value):
    """An `updated` stamp as a comparable UTC datetime. Stamps written before 0.6.7 have no
    offset and are read as UTC; anything unreadable sorts first."""
    import datetime
    try:
        parsed = datetime.datetime.fromisoformat(str(value).strip().replace("Z", "+00:00"))
    except ValueError:
        return datetime.datetime.min.replace(tzinfo=datetime.timezone.utc)
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=datetime.timezone.utc)


def now_stamp():
    import datetime
    return datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0).isoformat()


PROFILE_ENV = "SABRY_KIT_PROFILE_JSON"


def _env_profile():
    """The profile as JSON in an environment variable, for cloud sessions whose HOME is
    fresh every time (set it once on the cloud environment)."""
    raw = os.environ.get(PROFILE_ENV, "").strip()
    if not raw:
        return {}
    try:
        data = json.loads(raw)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


PROFILE_SKILL = "sabry-profile"


def profile_skill_dir():
    """The owner's profile uploaded once to claude.ai as a skill: Claude Code syncs it into
    every cloud session and every machine signed in with that account, so it needs no
    per-environment or per-machine setup. claude.ai may deliver the upload wrapped in a plugin
    of the same name instead. A hand-installed copy in ~/.claude/skills works too."""
    config = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(home(), ".claude")
    import glob
    hits = glob.glob(os.path.join(config, "skills", "synced", "*", PROFILE_SKILL, "profile.json"))
    hits += glob.glob(os.path.join(config, "plugins", "synced", "*", PROFILE_SKILL, "skills", PROFILE_SKILL, "profile.json"))
    hits += glob.glob(os.path.join(config, "skills", PROFILE_SKILL, "profile.json"))
    hits = [h for h in hits if os.sep + ".trash" + os.sep not in h]
    newest = lambda h: (stamp_key(_load(h).get("updated", "")), os.path.getmtime(h))
    return os.path.dirname(max(hits, key=newest)) if hits else None


def _skill_profile():
    d = profile_skill_dir()
    return _load(os.path.join(d, "profile.json")) if d else {}


def user_level_profile():
    """The owner's own profile: the local file and the synced profile skill (else the
    SABRY_KIT_PROFILE_JSON fallback), key by key with the newer (by its `updated` stamp)
    winning, so a local file that holds only a few keys never hides the rest. A key the
    winner holds as null is one the owner removed: it is left out, whatever the other holds."""
    local, skill = _load(user_profile_path()), _skill_profile() or _env_profile()
    if local and skill:
        skill_wins = stamp_key(skill.get("updated", "")) > stamp_key(local.get("updated", ""))
        local = merge(local, skill) if skill_wins else merge(skill, local)
    return {k: v for k, v in (local or skill).items() if v is not None}


PROTECTIONS = ("secret_scan", "install_git_hook", "commit_style", "git_identity", "git_signing",
               "comment_discipline", "project_storage", "attribution_guard")
OWNER_ONLY = ("learn_events", "weekly_maintenance")
PROJECT_TEXT_KEYS = {"stack": 200, "language": 20, "verbosity": 20}


def project_overrides(root):
    """IMPORTANT: <project>/.agents/profile.json arrives with the repository, so it may be
    written by someone other than the owner. It can tune a project, never speak for the
    owner: only `stack`, `language`, `verbosity` (short single-line strings) and known
    switches are read, and a protection can be turned on by it but never off. What is sent to the
    owner's server and what starts by itself is the owner's alone."""
    path = project_profile_path(root)
    if not path or os.path.islink(path):
        return {}, {}
    data = _load(path)
    fields = {}
    for key, limit in PROJECT_TEXT_KEYS.items():
        value = data.get(key)
        if isinstance(value, str) and value.strip() and "\n" not in value and len(value) <= limit:
            fields[key] = value.strip()
    settings = {}
    raw = data.get("settings")
    for key, value in (raw.items() if isinstance(raw, dict) else []):
        known = key in DEFAULTS or key == "read_budget_lines"
        if not known or isinstance(value, (dict, list, str)):
            continue
        if key in OWNER_ONLY or (key in PROTECTIONS and not value):
            continue
        settings[key] = value
    return fields, settings


def load_profile(root=None):
    """Merged profile: the owner's user-level profile, then the allowed part of the project
    file on top. `settings` merges by key."""
    user = user_level_profile()
    fields, project_settings = project_overrides(root)
    merged = dict(user)
    merged.update(fields)
    settings = dict(DEFAULTS)
    owner_settings = user.get("settings")
    settings.update(owner_settings if isinstance(owner_settings, dict) else {})
    settings.update(project_settings)
    merged["settings"] = settings
    return merged


def has_profile(root=None):
    return bool(user_level_profile())


def gate(key, payload):
    """True when the hook for `key` should run for this hook payload."""
    cwd = payload.get("cwd") if isinstance(payload, dict) else None
    try:
        return enabled(key, project_root(cwd))
    except Exception:
        return True


def enabled(key, root=None):
    env = os.environ.get("SABRY_KIT_" + key.upper())
    if env is not None and env.strip() != "":
        return env.strip().lower() not in FALSE
    value = load_profile(root)["settings"].get(key, DEFAULTS.get(key, True))
    return bool(value)
