# Handoff document

Every dashboard ships with one. It lets another session, or another team, move the interface into production without changing how it looks.

```bash
node "<skill>/scripts/handoff.mjs" <project> --lang ar|en --name "<project>" --out HANDOFF.md
```

The script reads the code, so names, line numbers and values are real. Run it again after every change; never edit the generated tables.

| Generated | Written by you, where the file shows ✍️ |
|---|---|
| motions and where they live, motion that is not from the kit | stack differences between the prototype and production, and how each is solved |
| colours in both modes | who sees which page, when permissions are not in the code |
| pages, tables, sheets, user preferences | business rules and their default values |
| functions that need an API | anything approved to look different |
| shared files that differ from the skill | |

## Moving a prototype into production

1. **Copy, do not rewrite.** `components`, `lib`, `hooks`, `preferences` and `index.css` move as they are.
2. In pages, only the data source changes. Keep function names, so the diff shows imports and data calls and nothing else.
3. Before each PR run `diff -r` between the two copies of the shared folders. An unexpected line is a bug.
4. Leave behind what only a prototype needs: sample data, role switchers, "try it" boxes, simulated colleagues.

## Accepting a page

1. Picture beside picture with the same data: 1440 and 360, dark and light. Any difference that is not data is fixed.
2. The text is identical in every language.
3. `motion.mjs` passes. Durations are measured, not judged by eye.
4. `audit-ui.mjs` is clean at 1440, 360 and 320.
5. Tab, Escape and the arrow keys behave the same.
6. Every function of the source is there.
