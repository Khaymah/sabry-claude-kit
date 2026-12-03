# Bulk selection and actions

- **Situation:** checkboxes on a list with an action bar: "select all and archive", bulk assign, bulk status change, bulk delete, "select all 12,000 matching", shift-click to select a range, "it said done but some were not changed", "I selected on page 1 and page 3, what happens".
- **Skip when:** the list has no action that applies to several rows at once.
- **Decision:** selection has two modes: explicit ids (a `Set`, up to the API's 1,000) or "all matching this filter", which sends the filter, gets the server's `{ Count, ConfirmToken }`, and confirms into a background job (`backend/workflows/bulk-operations.md`); the result always shows succeeded and failed items with reasons, and failed ones stay selected for retry. The client never sends tens of thousands of ids, never decides which items are allowed, and confirms destructive actions with the server's count. The project's bulk API shape, limits and codes win over the defaults below; per-item server rules, the tenant filter and confirmation of destructive actions stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One page of rows, explicit ids, a few actions |
| Standard | Selection across pages, "select all matching", per-item failures, keyboard users |
| Advanced | Large jobs with progress, cancel and undo, many bulk action types |

## Rules

### Minimum — always, never cut

- Explicit mode sends ids only, deduplicated, at most the API's cap (default 1,000); past it the UI offers "select all matching" instead of sending more.
- Show the server's per-item result: "46 archived, 4 not archived" with each failed row and its reason (`INVALID_TRANSITION`, `IN_USE`, `NOT_FOUND`). Never a bare "Done" on a partial result.
- Destructive actions (delete, cancel, refund) open a confirmation dialog stating the action and the exact count; the safe button has focus (`frontend/accessibility.md`).
- Action buttons reflect the user's permissions from the server (`frontend/permission-aware-ui.md`); the server still checks each item.
- Selection lives in memory for the current scope only: cleared on tenant or branch switch and on logout, never in `localStorage`.

### Standard — adds

- Header checkbox has three states (none, some, all on this page); "some" sets the native `indeterminate` property so screen readers announce "mixed".
- After selecting a full page, a banner offers "Select all 12,430 matching"; that switches to filter mode, which calls the preview endpoint for `{ Count, ConfirmToken }` and shows the server's count, not the loaded rows.
- In filter mode, unchecking a row adds it to `ExcludedIds`, sent with the confirm call (at most 1,000, `backend/workflows/bulk-operations.md`); past 1,000 exclusions the UI asks for a narrower filter or explicit ids. An API without exclusions returns to explicit mode with the loaded rows minus that one and says so.
- Selection survives paging by id and shows "N selected" in a sticky action bar; changing a filter clears it with a visible notice, since selected rows may no longer match.
- Shift+click selects the range between the last clicked and this row among the rows on screen; Space toggles the focused row's checkbox; each checkbox has an accessible name ("Select order 1043").
- One idempotency key per confirmed action, reused on retry (`backend/reliability/idempotency.md`); the button is disabled while the request is pending.
- After success, invalidate the list's queries; failed ids stay selected with their reasons and a "Retry failed" button.

### Advanced — adds

- Filter-mode jobs show progress from `GET` polling (2 s, backing off to 10 s) with Cancel; the page can be left and the job is listed in a "Background tasks" menu.
- `409 BULK_IN_PROGRESS` opens the running operation's progress instead of an error.
- Undo after archive or delete restores the rows tagged with the operation id, offered for the time the backend keeps it (`backend/workflows/trash-undo-restore.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| 50 selected, 4 are `Shipped` and cannot be archived | `200` with 46 succeeded and 4 failed `INVALID_TRANSITION`; the 4 stay selected with the reason under each |
| User selects 1,200 rows across pages | At 1,000 the checkbox stops adding, a notice offers "select all matching"; nothing above the cap is sent |
| "Select all 12,430 matching", 50 new rows arrive before confirm | The server's `ConfirmToken` bounds the set; the result reports at most 12,430; new rows are untouched |
| Filter changed after selecting rows | Selection cleared with "Selection cleared because the filter changed" |
| User switches company with 30 rows selected | Selection cleared; the action bar disappears; no id from the old company is sent from the new one |
| Attacker adds ids of another tenant to the request | Those ids come back as `NOT_FOUND`, same as ids that never existed; nothing about them is revealed |
| Cashier sees "Delete" through a stale permission list | Server answers per item or `403`; the UI refreshes permissions and hides the action |
| Twice / parallel: Confirm clicked twice | One request (disabled while pending, same idempotency key); a second different operation of the same type gets `409 BULK_IN_PROGRESS` and shows the running one |
| Data at 100×: 10,000 ids selected in explicit mode on a virtual list | Not reachable (cap 1,000); with 1,000 selected, a `Set` and per-row selectors keep a toggle to one row re-render |
| Network drops after confirm | Retry with the same key returns the same result or `OperationId`; nothing applied twice |
| Keyboard user selects a range | Shift+Space on the focused row extends the selection like Shift+click |

## Example — Standard, Next.js + TanStack Query

```tsx
"use client"

import { useEffect, useRef } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"

type TSelection = { Mode: "Ids"; Ids: Set<string> } | { Mode: "Filter"; Filter: TOrderFilters; Count: number; ConfirmToken: string }

const MaxIds = 1000

export function Toggle(S: TSelection, Id: string, Loaded: string[]): TSelection {
  if (S.Mode === "Filter") return { Mode: "Ids", Ids: new Set(Loaded.filter((X) => X !== Id).slice(0, MaxIds)) }
  const Ids = new Set(S.Ids)
  if (Ids.has(Id)) Ids.delete(Id)
  else if (Ids.size < MaxIds) Ids.add(Id)
  return { Mode: "Ids", Ids }
}

export function HeaderCheckbox({ Selected, PageIds, OnChange }: THeaderProps) {
  const Ref = useRef<HTMLInputElement>(null)
  const OnPage = PageIds.filter((Id) => Selected.has(Id)).length
  useEffect(() => {
    if (Ref.current) Ref.current.indeterminate = OnPage > 0 && OnPage < PageIds.length
  }, [OnPage, PageIds.length])
  return <input ref={Ref} type="checkbox" aria-label={Labels.SelectPage} checked={OnPage > 0 && OnPage === PageIds.length} onChange={(E) => OnChange(E.target.checked)} />
}

export function useBulkArchive(Scope: TScope) {
  const Client = useQueryClient()
  return useMutation({
    mutationFn: ({ S, Key }: { S: TSelection; Key: string }) =>
      S.Mode === "Ids" ? PostBulkArchive({ Ids: [...S.Ids] }, Key) : PostBulkArchiveConfirm({ ConfirmToken: S.ConfirmToken }, Key),
    onSettled: () => Client.invalidateQueries({ queryKey: Keys.Orders.All(Scope) }),
  })
}
```

The action bar renders `Succeeded` and `Failed` from the response (`200 { Succeeded, Failed: [{ Id, Code }] }` for ids, `202 { OperationId }` for a filter) and resets the selection to the failed ids. The confirmation dialog creates the key once when it opens (`useState(() => crypto.randomUUID())`) and passes it with every Confirm and Retry, so a retry reuses it and the next action gets a new one. Other stacks: TanStack Table's row selection state works if it stores ids, not row indexes.

## Verify

- [ ] `[M]` A partial failure shows both counts and each failed row's reason.
- [ ] `[M]` A destructive action asks for confirmation with the count and focuses Cancel.
- [ ] `[M]` Switching company clears the selection (no old ids in the next request).
- [ ] `[S]` "Select all matching" shows the server count and sends a token, not ids (network tab).
- [ ] `[S]` Header checkbox is announced as "mixed" when some rows are selected.
- [ ] `[A]` A filter job shows progress, can be cancelled, and appears in background tasks after navigating away.

## Pitfalls

- **Selection stored as row indexes** → paging or sorting selects the wrong rows → ids.
- **"Select all" sending every id** → 50,000-element body, timeouts → filter mode with a token.
- **Toast "Done" on a partial result** → users believe everything changed → per-item result.
- **Selection kept after a filter change** → hidden rows get archived → clear with notice.
- **Client filters out "not allowed" items and sends the rest** → stale rules decide → server decides per item.

## Related

`backend/workflows/bulk-operations.md` · `frontend/tables-large-data.md` · `frontend/client-state.md` · `frontend/permission-aware-ui.md` · `backend/reliability/idempotency.md` · `backend/workflows/trash-undo-restore.md`
