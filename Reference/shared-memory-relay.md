# Shared memory and Relay

Two optional hooks that talk to a self-hosted shared-memory server. Both stay silent and do nothing until set up on the device.

## Shared memory (`hooks/shared_memory.py`)

- SessionStart fetches the server's preferences, stack and global lessons (1.5 s budget) and injects them next to the profile; a server that does not answer falls back to the local cached copy with its date.
- `lessons.py add --global` also queues the lesson for the server (`outbox.jsonl`, stable ids, safe to resend). Project lessons stay in the repo.
- The server must be https, except localhost. Redirects are not followed, so the token never reaches another host.

Per device, once, with the browser:

```bash
python3 hooks/relay.py login --url https://memory.example.com
```

It prints a link and a code and opens the browser. Sign in to the dashboard, type the code on the approve page, and the device gets its own token (scopes `context:read`, `lessons:write`, `relay:write`, `relay:read`; `--no-relay-read` drops the last). `--label NAME` names the device in the dashboard's accounts, `--no-browser` only prints the link. The token renews itself on use, so the device stays signed in while it is used at least once a month. `shared_memory.py login` does the same.

Without a browser, paste a token made in the dashboard (accounts, new token):

```bash
python3 hooks/shared_memory.py setup --url https://memory.example.com
python3 hooks/shared_memory.py status
```

Cloud sessions: make a "Claude cloud" token in the dashboard and paste its two env lines into the environment settings. Either way the token is kept in `~/.agents/shared-memory/token` (600). Off: `SABRY_KIT_SHARED_MEMORY=0` or `shared_memory: false`. `forget` removes the token, cache and outbox.

## Relay (`hooks/relay.py`)

Saves a Claude Code session to the server's Vault so it can be continued on another account after a usage limit. Choosing and switching the account stays manual.

What it saves:

- After each editing tool (PostToolUse, async): the new part of the transcript (whole lines) and a git snapshot of the working files. The snapshot uses a separate index and a ref under `refs/relay/`; the user's index and branch are untouched.
- On Stop, StopFailure, PreCompact and SessionEnd: the same, plus the auto memory, the last message and a checkpoint. StopFailure (a rate limit, for example) marks the checkpoint as interrupted with the error type.
- Never leaves the device: `.env*`, keys (`*.pem`, `*.key`, `id_rsa*` …), `*.tfvars`, `.npmrc`, `.git-credentials`, `credentials.json`, untracked files over 20 MB and anything in `.relayignore` (gitignore syntax, no `!` lines), staged or not.
- Secrets in the transcript (Anthropic, OpenAI, GitHub, AWS, Stripe, Slack, Google, JWT, Bearer, URL passwords, random-looking `*_KEY=` / `*_TOKEN=` / `PASSWORD=` values) become `[REDACTED:<kind>:<hash>]` before encryption.
- Encryption: by default the server encrypts each blob with its own key (AES-256-GCM, a key file outside its database and backups), so devices need no keys. With `SABRY_KIT_RELAY_RECIPIENTS` set (or `relay.py setup --recipient age1...`), the device encrypts with age instead and the server stores ciphertext only; the connector's `relay_resume` cannot read those sessions.
- A server that is down leaves items in `~/.agents/relay/sessions/<id>/outbox` until the next hook or `relay.py flush`.
- Read before it leaves (0.11.0, server-encrypted sessions only): every line the session adds, in the working files and in unpushed commits, goes through the kit's secret scanner and the known token shapes the transcript redactor masks, the whole line at once as in a commit; a line over 64 KB is read in pieces that overlap by 8 KB. A new line inside a private key block that was already committed counts as a hit. A file with a hit, or one that could not be read in time (8 seconds after a tool, 4 at a stop; text over 8 MB; a file that alone takes over 3 seconds), stays in the snapshot at its last committed version and is listed as kept out (`Secret`, `Unscanned`). A moved file is read against what it was at its old path; while it is held, the old path stays. The message of an unpushed commit is read too. A hit inside an unpushed commit stops the snapshot itself until that commit is pushed or amended; the transcript and the file list still go, and the session carries the reason. The tags that excuse a line in a commit excuse nothing here. A file kept out by name stays at its committed version too, so a restore does not delete it.
- What a session holds (0.11.0): the session's name (the first request), where it stands (the last reply, first 300 characters), its project, and the list of files changed against the last pushed commit (up to 2,000, with line counts, sizes and the reason for each file kept out: `Name`, `Size`, `Secret`, `Unscanned`). Sessions encrypted on the device send none of this.
- Read it without git (0.11.0, server-encrypted sessions only): beside the list goes git's own diff of the listed files against the same commit, one part a file, at most 2 MB in all and 256 KB a file, built in at most 4 seconds. A part leaves only when every line of it (added, removed and unchanged) passes the commit scanner, the token shapes and the transcript redactor; a binary file, a line over 2,000 bytes, a change of type, a submodule, a file whose name keeps it out of a snapshot (also inside an unpushed commit), a file that carries a private key before or after the change, and a held snapshot send none. The file still goes in the snapshot. The server keeps the newest diff only. When the time runs out, the files not reached wait for the session's next change.

See it: `python3 hooks/relay.py list` prints this machine's sessions (sent, waiting, failed, kept out) and the server's newest twenty when the token has `relay:read`; `relay.py list KEY` prints one session's files. From any Claude with the connector: `relay_sessions`, `relay_files`, `relay_file` (one file's diff) and `relay_transcript` (the conversation, 50 messages a call).

Per device, once: Relay is on as soon as the shared-memory server is configured (`shared_memory.py setup`, or `SABRY_KIT_SHARED_MEMORY_URL` and `SABRY_KIT_SHARED_MEMORY_TOKEN`) and the token has `relay:write`. `python3 hooks/relay.py status` shows the server and the encryption mode. Cloud sessions: set those two variables in the environment and allow the server's domain; nothing to install.

Without a token (0.6.5): when the account has the Shared_Memory connector connected with write or review access, the kit's `mcp_tool` hook calls `relay_claim` with the session id at every prompt, and `relay.py` trades the claim for an upload token at `POST /relay/claims/redeem` within 15 minutes. That token writes to that one session only, cannot read anything and lasts 30 days. The device then needs only the server URL: `SABRY_KIT_SHARED_MEMORY_URL`, or once for every session of the account, `kit_profile.py set '{"shared_memory_url":"https://mem.example.com"}'`, then `kit_profile.py bundle` and re-upload the `sabry-profile` skill. An environment with limited network access still needs the server's domain allowed. Two accounts claiming the same session get no token, and a new claim retires the session's older token. To refuse a claim made by someone else's account, put the fingerprint that `relay.py status` shows (`last claim …`) in the profile as `shared_memory_account`; all connections of one server user share it. Off: `SABRY_KIT_RELAY=0` or `relay: false`. `relay.py forget` clears the device; the server keeps its copy.

Continue on another account: ask the Claude there to continue the last session. The shared-memory connector's `relay_resume` returns the last checkpoint, the last message, the end of the conversation and the code state, plus the commands that restore it, behind a link valid for 15 minutes and 3 uses:

- `Restore.Steps` (0.11.0 server): one shell command that finds the kit on the machine, downloads the session to a temp file, runs `relay.py import <file> --worktree "$(git rev-parse --show-toplevel)"`, removes the file and exits with the failing step's code. With no kit on the machine it stops before downloading and says so. It brings the session's commits, its uncommitted changes and the conversation.
- `Restore.GitOnly` (when the session has a readable diff and a pushed commit under it): one command that needs only curl and git. It adds a worktree beside the checkout at the pushed commit (`<checkout>-relay-diff-<key>`) and stages the diff there. It fetches that commit from origin when the checkout lacks it, and stops before downloading when the commit cannot be had (exit 6) or the folder is already there (exit 5). Unpushed commits arrive as changes, not commits; files with no readable diff are named in `MissingPaths` and stay as they are in that commit; the conversation is not downloaded.
- A session encrypted on the device has `Session.Encrypted: true`, no git-only way, and its command asks for `SABRY_KIT_RELAY_IDENTITY` (the age identity file) before it downloads anything.

`--worktree` switches that checkout to a new branch `relay-resume-<key>` that holds the session's commits, with its uncommitted changes showing in `git status`. A checkout is left alone (0.11.0) when it has uncommitted or untracked files of its own, sits on commits that no branch holds, or holds an ignored file or folder the session would replace: the session goes to a new worktree beside it, `<checkout>-relay-<key>`, and a folder already in the way there stops the restore. A snapshot that starts from a pushed commit the checkout lacks makes the kit fetch the checkout's remotes once and then ask each remote for that commit by its id (`refs/relay-restore/base-<commit>`; with `--depth=1` in a shallow clone); a commit still missing is named. A branch in use by another worktree, or holding commits the session lacks, is never moved: the files are laid out with no branch. The transcript, `artifacts/` and `checkpoints.json` go to the system temp folder (`relay-<key>`), or to `--into DIR`. With a token that has `relay:read`, `relay.py restore <session-id> --into ./resume --clone <repo url>` does the same straight from the server. Sessions encrypted with age need `--identity <age key file>` in both commands.
