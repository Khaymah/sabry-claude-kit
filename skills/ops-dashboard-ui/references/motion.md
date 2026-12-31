# Motion

Every motion the dashboard has. The numbers are fixed: a new motion reuses one of these rows or needs the owner's approval. `scripts/motion.mjs` measures the ones marked ✔ on a running app; `scripts/handoff.mjs` lists any motion in the code that is not from the kit.

## Rules

- **One curve:** `cubic-bezier(0.2, 0.8, 0.2, 1)` (`SWAP_EASE`). A row with another curve says so.
- **Only `transform` and `opacity`** (and `filter` on the table turn). The exceptions are marked ◆.
- **Nothing else moves while something moves:** no column width, table height or scrollbar changes during a motion.
- **Interruptible:** a second press cancels the first and starts from where things are.
- **Two switches:** the user's Motion setting (`html[data-d-motion='off']`) and `prefers-reduced-motion`. JavaScript motion asks `motionOff()` first; CSS motion is stopped in `index.css`.

## Table

| # | Where | Starts when | Exactly | Code |
|---|---|---|---|---|
| M1 ✔ | page change | another route, once its code is there (600ms at most) | crossfade of the content only, 280ms `cubic-bezier(0.4, 0, 0.2, 1)`; sidebar and toasts stay and take presses; nothing moves between the placeholder and the data. Without View Transitions: from 0.35 in 220ms | `SmoothRouter`, `crossFade` |
| M2 ✔ | dark/light | the mode switch, restore, undo | a circle from the pressed point to the farthest corner, 1000ms `ease-in-out`; from the keyboard, from the control's centre | `revealTheme(update, originOf(event))` |
| M3 ✔ | column order | drag the header, drag or arrows in the columns menu, pin, restore | each column slides from its old place, 380ms, the moved one on top; visible rows only. While a header is held its column follows the pointer and the others make room with the same 380ms | `useColumnSlide`, `useColumnDrag` |
| M4 ✔ | column hide/show | the checkbox | the others slide 380ms, the returning one fades in | `useColumnSlide` |
| M5 ✔ | list order | drag or arrows | rows make room 200ms in the columns menu, 240ms in `SortList` and in a table with `onMove`, where the held row is lifted as in `SortList`; the dropped row settles in 240ms | `useListSlide`, `useRowMove` |
| M6 ✔ | table turn | page, sort (a header press: one direction, the other, then none), grouping, page size | blur 4px and opacity 0.55 over 170ms, swap, back | `turn()` in `SmartTable`, `.turn-body` |
| M7 ✔ | sidebar fold | the menu button | 240px ↔ 64px, 300ms `cubic-bezier(0.32, 0.72, 0, 1)`; the page is laid out once and slid; labels fade 200ms ◆ width of the rail | `DashboardLayout` |
| M8 | phone drawer | the menu button | from the side, 200ms `ease-out` | `Sidebar` |
| M9 | active nav item | route change | the pill slides 320ms, its height 200ms ◆ | `.nav-pill` |
| M10 ✔ | sheet in/out | opening, closing | 320ms; desktop from the side (112%), phone from below (105%); scrim 300ms | `.sheet-panel` |
| M11 | sheet over sheet | a sheet opens from a sheet | the one below moves 34px (190px with "clear part"), scales 3%, darkens 12% (8%); phone 14px and 4% | `.sheet-panel` |
| M12 | sheet width | the width setting | 380ms ◆ | `.sheet-panel` |
| M13 | tabs | another tab | from 0.35 opacity, 200ms | `.tab-enter` with a `key` |
| M14 | popovers and menus | opening, closing | scale 0.96 and -4px with opacity, 160ms, from the trigger | `.popup` |
| M15 | org card drag | pressing a card (touch: hold 320ms) | lift 160ms, the empty slot opens 180ms, the dropped card and its neighbours settle 280ms, a refused drop returns 220ms ◆ height of the slot | `modules/org/useCardDrag.ts` |
| M16 | counting numbers | a tile appears or changes | old value to new in 700ms, cubic ease-out | `CountUp` |
| M17 | bars | a bar appears or changes | grows 700ms with 45ms between bars; width change 420ms ◆ | `Bars`, `.bar-fill` |
| M18 | notice above a list | bulk bar, new item, lost connection | -6px with opacity, 220ms | `.notice-enter` |
| M19 | expanding answers and rows | pressing a question, or a row's arrow | grid row 0fr ↔ 1fr, 240ms ◆ | `.faq-answer` in `modules/help`, `.row-reveal` with `Reveal` |
| M20 | live dot | while live | opacity 0.35, 1.6s loop | `.live-dot` |
| M21 | presence and edit lock | someone is with you, someone edits | `animate-ping` on the dot, `animate-pulse` on the pencil | `modules/live` |
| M22 | refresh | pressed | one turn, 500ms | `TopBar` |
| M23 | settings preview | a setting changes | 300ms | `SettingsPreview` |
| M24 | loading | first load, refetch | skeleton shimmer 1.4s; refetch: 2px line 1.1s, content at 0.55, data stays | `.skeleton`, `.refetch-bar` |
| M25 | buttons and items | hover, press | colour only, 150ms; a pressed button moves 1px | `transition-colors` |
| M26 | tooltip | 120ms on the element | no motion | `GlobalTooltip` |

M15 and M21 come with their modules (`org`, `live`), and the questions half of M19 with `help`; a project without the module does not have the motion.

## Traps already paid for

- **Order the FLIP right.** Call `mark()` before the state change; the hook plays after React commits. In RTL measure the right edge: text starts there.
- **A fixed layer inside `.page-view` is trapped** under the sidebar and the sheets, because `view-transition-name` makes a stacking context. Portal it to `document.body` (`ConfirmActionModal` does).
- **An element with a `view-transition-name` takes no presses** while the transition runs, and neither does the page under `::view-transition`. Only `.page-view` and the toasts have a name on a desktop, `::view-transition` lets presses through, and `crossFade` keeps a menu press that lands while the browser swaps the page. The sidebar has a name only under 768px, where it is a drawer.
- **Theme reveal needs the names off:** `html.theme-reveal` clears every `view-transition-name`, or the page and the sidebar escape the circle.
- **Holding column widths from the skeleton** makes the loaded table too wide. `DataTable` starts a new hold when loading ends, and lets go when the content outgrows it (“now” becomes “12 minutes ago”).
