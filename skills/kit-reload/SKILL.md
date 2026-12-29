---
name: kit-reload
description: Updates the installed sabry-kit in a running container to the latest version on GitHub and refreshes the owner profile from their shared memory, without restarting the container or opening a new session, and says what works now and what needs a new session. Use on `/sabry-kit:kit-reload`, or when the owner says "حدّث الكيت", "اعمل reload للكيت", "الكيت قديم", "update the kit", "reload sabry-kit", or asks why a merged kit change is not in this session.
---

# kit-reload

Reply in the owner's language (profile; default Egyptian Arabic).

The kit folder is two levels above this skill's base directory. Invoking this skill is the go-ahead to reload; ask nothing before step 2.

1. Check what is installed against GitHub `main`:

```bash
python3 "<kit>/hooks/kit_reload.py" --check
```

2. Up to date → note it and go on to step 3. Newer → reload:

```bash
python3 "<kit>/hooks/kit_reload.py"
```

   The owner named a branch or tag → add `--ref <name>`. Going back to an older version needs `--force` and the owner's explicit ask.

3. **Profile.** The uploaded `sabry-profile` reaches a container only when it starts; the copy on the owner's memory server reaches it now. Ask the server first:

   ```bash
   python3 "<kit>/hooks/kit_profile.py" server-sync
   ```

   Add `--session <id>` when a `[profile]` line earlier in this session named one (a cloud session uses its own token). Read the `[profile]` lines it prints:
   - "hold the same profile", "Took N change(s)", "taken from the memory server" or "now on the memory server" → that is the profile result; skip the connector steps below.
   - settings that "change here only on the owner's word" → show every one of them in full as a table (key · here · server) and ask with `AskUserQuestion`. The line ends with the two commands to run, each with a code that names exactly the differences it printed: yes → the `--yes <code>` one, no → the `--no <code>` one (this machine's values then replace the server's). Never run one without the code from the line you showed. "Too long for this message" → run the `--show` command it names and show that output; when even that has no code, the owner edits the profile until the two match.
   - "profile.md differs … and both changed" → the server's text is saved next to it as `profile.md.server`: show the owner how the two differ, ask which copy to keep, then run the `--notes mine <code>` or `--notes server <code>` command from the line (the replaced text is kept in `profile.md.bak`).
   - "cannot be used here" → the server copy has a value this kit refuses. Ask the owner; if this machine's profile is the right one, the `--replace-server` command in the line puts it over the server's.
   - "cannot replace the profile on the memory server" → a cloud session cannot change the server copy; say the change stays in this session until a registered machine sends it.
   - "No memory server is set up" or "did not answer" → use the connector copy instead, as follows.

   With the `Shared_Memory` connector (`memory_read`, `memory_write`):
   - `memory_read` path `/owner/kit-profile.md`. Found → write its `Content` with the Write tool to `.agents/scratch/kit-profile.md` in the current project (any scratch folder outside a project), then:

     ```bash
     python3 "<kit>/hooks/kit_profile.py" remote-import < "<that file>"
     ```

     - `confirm`: show `changes` as a table (key · here · shared copy) and ask with `AskUserQuestion` whether to apply them; changes to `notes`, `mode`, `git_*` or `shared_memory_*` are named first. Yes → run the same command with `--yes` (result `imported`: the kit injects the new profile with the next message). No → leave both copies as they are.
     - `same`: nothing to do. `local-newer`: go to the next bullet.
     - `invalid`: say the shared copy is unreadable (name its `key`) and stop the profile step; never overwrite it without the owner's ask.
     - `ignored_protections_off` not empty: say those protections stay on; only `/sabry-kit:kit-setup` turns one off.
   - Not found or `local-newer` → `python3 "<kit>/hooks/kit_profile.py" remote-export` and `memory_write` its output to `/owner/kit-profile.md` (`if_version`: the version `memory_read` returned, else `new`). Nothing printed (no profile here) → skip. Exit 2 → quote the key it names; the owner fixes it with `/sabry-kit:kit-setup`.
   - No connector → say the profile was not refreshed: it updates only when the container restarts after the zip upload.
   - The signing key is never written to shared memory; it travels only in the zip.

4. Report in at most six lines:
   - the kit version before and after, and the changelog items printed between them; the profile result (taken from the server · sent to the server · imported · same · saved to shared memory · not refreshed);
   - **works now:** hooks, rules and skill bodies run from the new files from the next tool call; an imported profile applies from the next message;
   - **needs a new session:** whatever the script lists under "needs a new session" (new or removed skills, agents and commands, changed skill descriptions, changed hook registration). Nothing listed → say the reload is complete;
   - undo: `python3 "<kit>/hooks/kit_reload.py" --undo` puts the previous folder back.

## Errors

| Exit | Meaning | Say |
|---|---|---|
| 2, "git checkout" | The kit runs from a clone (local development) | Run `git pull` in that folder |
| 2, other | The download is not a sabry-kit tree, or is unsafe | Quote the error; nothing was changed |
| 3 | `gh` failed: no GitHub access in this session, or the network refused | Quote the error; nothing was changed |
| 1 on `--undo` | No backup from an earlier reload | Nothing to undo |

## Notes

- The next container start replaces the folder with the copy claude.ai synced, which is the same version or newer. A reload does not need to be undone first.
- The `sabry-profile` plugin folder is never edited: the refresh merges into `~/.agents/profile.json`, which wins while it is newer.
- Don't edit files inside the installed folder by hand; change the repository and reload.
