# Before a page is done

## Run

1. `tsc`, lint, tests, build.
2. `audit-ui.mjs`: opens every nav link, tab, first row, `aria-haspopup="dialog"` control and nested sheet, on each width, language and mode. Give a button that opens a sheet or a confirm dialog `aria-haspopup="dialog"` so the audit finds it.
3. `motion.mjs`. It also walks every page of the menu: `pages hold still` fails when a list or a block moves by more than a pixel between the placeholder and the data, `a press during a page change counts` when a press is lost. Run it on a build (`vite build`, `vite preview`): the dev server loads code differently.
   Both scripts take the address the app opens on. Under a basename that is `http://localhost:5173/admin/`; `--list`, `--routes` and `--offline` take paths with the basename or without it.
4. Your own eyes on the pictures (`--shots`).

| Audit says | Means | Usual fix |
|---|---|---|
| `OVERLAP` | two texts or controls on top of each other | a fixed width that does not fit; let it wrap or scroll |
| `CLIP-X`, `CLIP-Y` | content cut by its box | remove the fixed height, add `min-w-0` |
| `CUT` | an ellipsis on a phone | shorter wording or `short`, not a smaller font |
| `OFFSCREEN`, `PAGE-WIDE` | outside the window | one row that scrolls |
| `LETTERS` | a word stacked letter by letter | the column has no room; change the grid |
| `SQUASH`, `SMALL`, `BTN-WRAP` | a control too narrow, too low or on two lines | `shrink-0`, `min-h-8` |
| `TEXT`, `UNTRANSLATED` | `undefined`, `NaN`, or a raw key on screen | a missing value or locale key |

## Look

- **Scrollbars visible.** Test desktop with real scrollbars: headless Chromium hides them, Windows shows a thick one. The scripts pass `ignoreDefaultArgs: ['--hide-scrollbars']`; so must yours.
- 1100, 1440 and 1920 wide: no stretched tile, no half-empty last row, no card taller than its content beside a fuller one.
- Long names, zero rows, one row, 500 rows, a value that is missing (`—`, never `0`).

## Use

- Add, edit and delete one item on every page that shows items. Then undo or restore it if the page promises that.
- Search, then change page, then change a filter: the page number goes back to 1 and the selection clears.
- Reload: column order, density and mode are still there, and the list is back to newest first.
- Back and forward buttons, also with a half-filled form: Back asks first, “stay” keeps every word, “leave” goes back once.
- A confirm dialog opened from inside a sheet is above it.
- Delete half of a selection with the server failing on some: the failed ones stay selected.
- Stop the server with a page open, then open another: bar over the data, state on the empty page, nobody signed out. Start it: both leave by themselves and the data refreshes.
- Save a form while the server is stopped: the sheet stays open with what was typed.
- Go offline, then open a page not visited yet: the connection state, no route error, no reload; it loads by itself when back. In the audit: `--offline /a,/b`, on a build (`VITE_DEMO=1`, `vite preview`).
- Each sign-out reason shows its sentence on the sign-in screen, and signing in returns to the same page.
- In the kit, `?connection=offline` or `unreachable` (add `-later` to load the data first) shows these states in `npm run dev`; `?connection=ok` ends it. Run the audit once with one of each.

## Words

- Arabic: simple Modern Standard Arabic. No dialect in anything the user reads.
- One term for one thing across the product. Write the list once in the handoff document.
- Counts through plural keys, never `${n} items`.
- A hint says something the label does not, or it is deleted.
