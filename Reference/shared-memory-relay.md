# Shared memory and Relay

Two optional hooks that talk to a self-hosted shared-memory server. Both stay silent and do nothing until set up on the device.

## Shared memory (`hooks/shared_memory.py`)

- SessionStart fetches the server's preferences, stack and global lessons (1.5 s budget) and injects them next to the profile; a server that does not answer falls back to the local cached copy with its date.
- `lessons.py add --global` also queues the lesson for the server (`outbox.jsonl`, stable ids, safe to resend). Project lessons stay in the repo.
- The server must be https, except localhost. Redirects are not followed, so the token never reaches another host.

Per device, once:

```bash
python3 hooks/shared_memory.py setup --url https://memory.example.com
python3 hooks/shared_memory.py status
```

The token is read without echo and kept in `~/.agents/shared-memory/token` (600). Off: `SABRY_KIT_SHARED_MEMORY=0` or `shared_memory: false`. `forget` removes the token, cache and outbox.

## Relay (`hooks/relay.py`)

Saves a Claude Code session to the server's Vault so it can be continued on another account after a usage limit. Choosing and switching the account stays manual.

What it saves:

- After each editing tool (PostToolUse, async): the new part of the transcript (whole lines) and a git snapshot of the working files. The snapshot uses a separate index and a ref under `refs/relay/`; the user's index and branch are untouched.
- On Stop, StopFailure, PreCompact and SessionEnd: the same, plus the auto memory, the last message and a checkpoint. StopFailure (a rate limit, for example) marks the checkpoint as interrupted with the error type.
- Never leaves the device: `.env*`, keys (`*.pem`, `*.key`, `id_rsa*` …), `*.tfvars`, `.npmrc`, `.git-credentials`, `credentials.json`, untracked files over 20 MB and anything in `.relayignore` (gitignore syntax, no `!` lines), staged or not.
- Secrets in the transcript (Anthropic, OpenAI, GitHub, AWS, Stripe, Slack, Google, JWT, Bearer, URL passwords, random-looking `*_KEY=` / `*_TOKEN=` / `PASSWORD=` values) become `[REDACTED:<kind>:<hash>]` before encryption.
- Everything is encrypted with age on the device; the server stores ciphertext only. A server that is down leaves items in `~/.agents/relay/sessions/<id>/outbox` until the next hook or `relay.py flush`.

Per device, once (needs `age`; the token needs `relay:write` and `relay:read`):

```bash
age-keygen -o ~/.agents/relay-identity.txt
age-keygen -y ~/.agents/relay-identity.txt
python3 hooks/relay.py setup --recipient age1...
python3 hooks/relay.py status
```

Use one age key on every device and keep the private file somewhere safe: without it the Vault cannot be decrypted. Cloud sessions: set `SABRY_KIT_SHARED_MEMORY_URL`, `SABRY_KIT_SHARED_MEMORY_TOKEN` and `SABRY_KIT_RELAY_RECIPIENTS`, install `age` in the setup script and allow the server's domain. Off: `SABRY_KIT_RELAY=0` or `relay: false`. `relay.py forget` clears the device; the server keeps its copy.

Restore on another account:

```bash
python3 hooks/relay.py restore <session-id> --identity ~/.agents/relay-identity.txt --into ./resume --clone <repo url>
```

`./resume/worktree` is the repo on the same branch with the uncommitted changes showing in `git status`; `transcript.jsonl`, `artifacts/` and `checkpoints.json` sit next to it. The session id is the transcript file name under `~/.claude/projects/`; a command that lists sessions comes in the next phase.
