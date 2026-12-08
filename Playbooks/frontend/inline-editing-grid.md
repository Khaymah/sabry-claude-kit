# Inline editing grid

- **Situation:** a spreadsheet-like table where users edit cells in place: price list, stock counts, product catalogue, grades sheet, timesheet, "edit like Excel", paste a block from Excel, "my edit disappeared", "two people edited the same row", "the grid lags when typing".
- **Skip when:** each record has many related fields or rules that need context (use a form or a side panel, `frontend/forms.md`), or the table is read-only (`frontend/tables-large-data.md`).
- **Decision:** a cell edit commits on Enter, Tab or blur as one `PATCH` with only that field and the row's `Version` (`backend/api/partial-updates.md`); edits to the same row run one after another and each uses the `Version` the previous save returned; a failed save keeps the typed value in the cell with the error, never a silent revert; a pasted block is one batch request that applies all rows or none (`backend/data/batch-edits.md`). Which cells are editable comes from the server per field. The project's grid component, PATCH shape and codes win over the defaults below; server validation, field permissions and the tenant filter stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few editable columns, one editor at a time, under ~200 rows |
| Standard | Shared data, money or quantity cells, keyboard-heavy users, paste from Excel |
| Advanced | Thousands of rows, live edits by several people, undo, formulas |

## Rules

### Minimum — always, never cut

- Validate the cell with the field's schema from the shared contracts package before sending; the server validates again and its `400 VALIDATION_FAILED` `Details` land on the cell.
- A cell shows its save state: editing, saving, saved, failed with the message. Failed keeps the user's text so nothing typed is lost.
- Escape cancels the edit and restores the value from before editing; it never sends a request.
- Cells the user may not edit are read-only from the server's field permissions; the server still refuses with `403 FIELD_FORBIDDEN`. Fields the user may not see (cost, margin) are not in the response at all.
- Money and quantity cells parse Arabic digits and separators like forms (`frontend/forms.md`) and send integers in minor units; totals and computed cells are taken from the server's response, never trusted from the client.

### Standard — adds

- Keyboard follows the ARIA grid pattern: arrows move between cells, Enter or F2 starts editing, Enter commits and moves down, Tab commits and moves to the next cell in reading order (start to end in RTL), Escape cancels. One cell is in the tab order (roving `tabindex`).
- Saves on the same row share a mutation `scope` (`row-<Id>`), so they reach the server in order; the `mutationFn` reads the row's current `Version` from the cache when it runs, and `onSuccess` writes back the row the server returned.
- `409 EDIT_CONFLICT`: if the returned current value equals what the user sent, treat it as saved (a retried request that had committed); otherwise mark the cell conflicted, show "changed by X to Y" with Keep mine and Use theirs.
- Paste: parse the clipboard's tab-separated text, map to the visible columns from the focused cell, validate every cell, show the invalid ones, and send one batch with each row's `Version`; cap at the batch API's limit (default 500 rows) and say so.
- Leaving the page with cells still saving or failed shows the unsaved-changes guard (`frontend/forms.md`).
- Pasted values starting with `=`, `+`, `-` or `@` are stored as plain text; the export side neutralises them (`security/csv-formula-injection.md`).

### Advanced — adds

- Virtualise rows and columns; keep editing state in a map keyed by `RowId:Field` so a keystroke re-renders one cell.
- Live updates from other editors invalidate only the changed rows by SSE hint; a row being edited is not overwritten while the cell is open, the conflict shows on commit.
- Undo is a new PATCH back to the previous value with the current `Version`, bounded to the session.

## Edge cases

| Case | Expected behaviour |
|---|---|
| User edits Price then Quantity on the same row within a second | Second save waits for the first and uses the `Version` the first returned; both apply, no self-conflict |
| Request times out but had committed, client retries | `409 EDIT_CONFLICT` with the current value equal to the sent one; cell shows saved, no conflict dialog |
| Another user changed the same cell meanwhile | `409 EDIT_CONFLICT`; cell marked conflicted with their value; nothing overwritten silently |
| User types `١٢٫٥` in a price cell | Shown as `12.50`, sent as `1250` minor units |
| Value fails the server rule (price below cost) | Cell keeps the typed value, shows the server message; the row's other cells stay saved |
| Cashier tries to edit the Cost column through devtools | `403 FIELD_FORBIDDEN`; the Cost values were never in the cashier's response |
| Attacker patches a row id from another tenant | `404`; no detail about the row |
| Paste of 40 rows where 3 cells are invalid | Invalid cells highlighted before sending; nothing sent until fixed or removed; the batch then applies all rows or none |
| Paste of 3,000 rows from Excel | First 500 pasted and validated; a message says the limit and offers import (`frontend/import-export-ui.md`) |
| Twice / parallel: Enter pressed and blur fires for the same edit | One commit: the cell leaves edit mode once; the value is compared to the last saved value and sent once |
| Data at 100×: 10,000 rows × 20 columns | Server pages of 100 rows; rows and columns virtualised; typing re-renders one cell; scroll stays above 50 fps |
| Value unchanged after editing (typed and restored) | No request |

## Example — Standard, Next.js + TanStack Query

```tsx
"use client"

import { useMutation, useQueryClient, type QueryKey } from "@tanstack/react-query"
import { ProductPatchFields } from "@acme/contracts"

export function useCellSave(ListKey: QueryKey, RowId: string) {
  const Client = useQueryClient()
  return useMutation({
    scope: { id: `row-${RowId}` },
    mutationFn: async ({ Field, Value }: TCellEdit): Promise<TProductRow> => {
      const Row = FindRow(Client.getQueryData<TPage>(ListKey), RowId)
      if (!Row) throw new ApiError("ROW_NOT_FOUND")
      try {
        return await PatchProduct(RowId, { [Field]: Value, Version: Row.Version })
      } catch (E) {
        if (E instanceof ApiError && E.Code === "EDIT_CONFLICT" && E.Current?.[Field] === Value) return E.Current
        throw E
      }
    },
    onSuccess: (Saved) => Client.setQueryData<TPage>(ListKey, (P) => P && ReplaceRow(P, Saved)),
  })
}

export function EditableCell({ ListKey, RowId, Field, Saved, CanEdit }: TCellProps) {
  const Save = useCellSave(ListKey, RowId)
  const Commit = (Raw: string) => {
    const Parsed = ProductPatchFields[Field].safeParse(Raw)
    if (!Parsed.success) return SetCellError(RowId, Field, Parsed.error.issues[0].message)
    if (Parsed.data === Saved) return
    Save.mutate({ Field, Value: Parsed.data })
  }
  return <CellEditor Value={Saved} ReadOnly={!CanEdit} OnCommit={Commit} Busy={Save.isPending} Error={CellErrorText(Save.error)} />
}
```

`CellEditor` commits once per edit (a ref flag guards Enter followed by blur) and keeps the typed text on error. Other stacks: AG Grid or TanStack Table with editable cells follow the same commit, scope and conflict rules.

## Verify

- [ ] `[M]` Edit a cell, reload: the value persists; the request body has only that field and `Version`.
- [ ] `[M]` A server rejection leaves the typed value in the cell with the message.
- [ ] `[M]` A read-only role cannot edit the Cost column and the response has no cost values.
- [ ] `[S]` Two quick edits on one row both apply with no `409`.
- [ ] `[S]` Arrow, Enter, Tab and Escape work without the mouse, also in RTL.
- [ ] `[S]` Pasting a 10 × 3 block from Excel sends one batch request.
- [ ] `[A]` 10,000 rows scroll and edit without dropped frames on a mid-range laptop.

## Pitfalls

- **Sending the whole row on each cell edit** → overwrites another user's change to a different field → only the changed field.
- **Reusing the `Version` from page load for every edit** → the second edit of the row conflicts with the user's own first → read the latest from the cache in a row scope.
- **Reverting the cell on error** → the user's input is lost → keep it with the message.
- **Computing totals in the browser and saving them** → tampered or float-rounded totals → server computes.
- **Each paste row as its own request** → half-applied paste on a failure → one batch.

## Related

`backend/api/partial-updates.md` · `backend/data/batch-edits.md` · `backend/data/concurrency.md` · `frontend/tables-large-data.md` · `frontend/forms.md` · `frontend/number-currency-inputs.md` · `frontend/accessibility.md` · `security/csv-formula-injection.md`
