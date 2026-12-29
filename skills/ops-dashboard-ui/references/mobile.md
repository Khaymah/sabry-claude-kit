# Phones

Phone = under 768px (`usePhone()`). Very small = under 340px. Check every page and every sheet at 360 and 320.

| On desktop | On a phone |
|---|---|
| table | cards (`SmartCards`, automatic in `SmartTable`). Never a table that scrolls sideways |
| toolbar | search + icon buttons in one row: filters, select, view |
| filters popover | a bottom sheet with "Show results" |
| columns, sort, grouping, page size | the view sheet |
| main action in the toolbar | a floating button at the bottom (`PhoneAction`, the `action` prop) |
| bulk bar above the table | fixed at the bottom |
| side sheet | bottom sheet, up to `92dvh`, footer buttons share the width |
| KPI tiles | one row that scrolls (`.metric-strip`) for 3 or 5, else two columns |
| sidebar | drawer; `inert` while closed |

## Card layout

Set `card` on each column: `title` (default: the first), `badge` (the status), `contact` (icons beside the title), `fact` (a labelled value, up to 6), `wide` (a full row: long text, progress), `hide`. `short` is a shorter label for the card.

## Rules

1. **Buttons and chips never wrap to a second line.** They sit in one row that scrolls: `ScrollRow`, or `.row-scroll`. `data-wrap` opts a container out.
2. **Nothing is cut.** Long names wrap; labels get a shorter wording, not an ellipsis.
3. **Inputs are 16px** or iOS zooms the page (already in `index.css`).
4. **Tap targets:** 40px for controls, 44px for sheet footers, 24px at the very least.
5. **Heights in `dvh`**, with `env(safe-area-inset-*)` on fixed bars.
6. The page itself never scrolls sideways.
