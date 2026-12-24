---
name: kit-reload
description: Updates the installed sabry-kit in a running container to the latest version on GitHub, without restarting the container, and says what works now and what needs a new session. Use on `/sabry-kit:kit-reload`, or when the owner says "حدّث الكيت", "اعمل reload للكيت", "الكيت قديم", "update the kit", "reload sabry-kit", or asks why a merged kit change is not in this session.
---

# kit-reload

Reply in the owner's language (profile; default Egyptian Arabic).

The kit folder is two levels above this skill's base directory. Invoking this skill is the go-ahead to reload; ask nothing before step 2.

1. Check what is installed against GitHub `main`:

```bash
python3 "<kit>/hooks/kit_reload.py" --check
```

2. Up to date → say so in one line and stop. Newer → reload:

```bash
python3 "<kit>/hooks/kit_reload.py"
```

   The owner named a branch or tag → add `--ref <name>`. Going back to an older version needs `--force` and the owner's explicit ask.

3. Report in at most six lines:
   - the version before and after, and the changelog items printed between them;
   - **works now:** hooks, rules and skill bodies run from the new files from the next tool call;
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
- The owner profile (`sabry-profile`) is a separate plugin and is not touched.
- Don't edit files inside the installed folder by hand; change the repository and reload.
