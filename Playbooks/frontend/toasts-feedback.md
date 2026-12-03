# Toasts and feedback messages

- **Situation:** "show a message after save", success and error toasts, Undo after delete, a message after a redirect, too many toasts stacking up, errors that vanish before anyone reads them, choosing between toast, inline error, banner and dialog, "the toast says something the server never said".
- **Skip when:** the action already navigates to a page that shows the result (the new order page is the confirmation). Announcement roles and minimum duration: `frontend/accessibility.md`; Error and stale states of a data view: `frontend/four-states.md`.
- **Decision:** the channel follows the consequence: field and form errors inline, short confirmations of finished actions in a toast, conditions that last (offline, stale data, trial ending) in a persistent banner, choices in a dialog; an error the user must act on is never only in an auto-dismissing toast. One toaster (sonner by default) is mounted once at the root with the page direction, text comes from the message catalog by error code, and success is shown only after the server confirmed. The project's toast component, positions and copy win over the defaults below; text from codes, never from URLs or raw server messages, stays absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Success and error feedback on every mutation |
| Standard | Dedupe, Undo, messages across redirects, bulk summaries |
| Advanced | Notification center for finished background jobs, throttled live-event feedback |

## Rules

### Minimum — always, never cut

- Success appears after the server answered, never on click (optimistic actions follow `frontend/optimistic-ui.md`).
- Every failed mutation produces visible feedback; no `catch {}` that leaves the button idle and the user guessing.
- Text comes from the catalog by `Error.Code`; an unknown code shows the generic message plus the request id. Never print `Error.Message` from a provider, SQL or a stack.
- Never render text taken from the URL (`?toast=…`) or from user content as a message; toast content is plain text, never HTML.
- An error that needs action (payment failed, session expired, file rejected) stays until dismissed (`duration: Infinity`) or appears inline next to its cause.

### Standard — adds

- `duration` at least 5,000 ms for success, sticky for errors; toasts pause on hover; at most 3 visible (`visibleToasts={3}`).
- Dedupe with a stable `id` per cause (`toast.error(Text, { id: "orders-refresh" })`): a repeat updates the existing toast instead of stacking.
- Bulk actions show one summary ("17 archived, 3 failed" with View failures), never one toast per row (`backend/workflows/bulk-operations.md`).
- Undo is honest: the delete is committed at once as a soft delete and Undo calls the restore endpoint; never delay the real request until the toast closes (a closed tab loses it) (`backend/data/soft-delete.md`).
- Messages that must survive a redirect use a flash cookie holding only a code (`CUSTOMER_SAVED`, max age 10 s) set by the server action; the client maps the code through an allow-list, shows it once and deletes the cookie.
- Position: `bottom-center` on mobile so it does not cover the header; it must not cover a sticky Save bar. `dir` follows the `<html dir>`.
- Repeated background failures (polling, refetch) become one banner with the data age (`frontend/four-states.md`), not a toast each time.

### Advanced — adds

- Finished background work (export ready, import done) is stored server-side and listed in the notification centre (`frontend/notification-centre-ui.md`); a toast appears only if the user is still on the app, and the link works from either.
- Live events (new order on a kitchen screen) are batched: at most one toast per 5 s ("12 new orders"), or a badge, never one per event (`frontend/realtime-ui.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Phishing link `/orders?toast=Account suspended, call 0100…` | Nothing renders: the page has no URL-text toasts; only allow-listed codes from the flash cookie map to catalog text |
| API returns `500` with a message containing SQL | Toast shows the generic text and the request id in an LTR span; the raw message never reaches the screen |
| Bulk archive of 20 rows, 3 fail | One summary toast with "View failures"; the 3 rows stay selected with their reasons |
| The same refetch fails every 30 s | One toast id updated, then a persistent stale banner; never 10 stacked toasts |
| Undo clicked after the item was deleted | Restore endpoint brings it back with its data; the list shows it again from the server response |
| Undo clicked twice, or after another user restored it | Restore is idempotent: the second answers success with the restored item; no error toast |
| Server action saves then redirects to the detail page | Flash cookie `CUSTOMER_SAVED` survives the redirect; the detail page shows "Customer saved" once; a reload shows nothing |
| Screen reader user saves a form | "Saved" is announced politely by the toaster's live region; failures announce as alerts |
| Data at 100×: 500 live order events per minute on a dashboard | No toast per event: a batched toast at most every 5 s or a counter badge; the main thread is not flooded with toast renders |
| Twice / parallel: Save pressed twice, or two tabs save | One request per tab (pending guard), one toast per request id; the second tab's stale save gets the `409` conflict message, not "Saved" |

## Example — Standard, Next.js + sonner

```tsx
import { Toaster } from "sonner"

export function AppToaster({ Dir }: { Dir: "rtl" | "ltr" }) {
  return <Toaster dir={Dir} position="bottom-center" visibleToasts={3} duration={5000} closeButton />
}
```

```tsx
"use client"

import { useEffect } from "react"
import { usePathname } from "next/navigation"
import { toast } from "sonner"

const FlashMessages = new Map<string, string>([
  ["CUSTOMER_SAVED", Labels.CustomerSaved],
  ["ORDER_CANCELLED", Labels.OrderCancelled],
])

export function NotifyError(Error: ApiError) {
  const Text = ErrorMessages.get(Error.Code) ?? `${Labels.GenericError} (${Error.RequestId ?? "-"})`
  toast.error(Text, { id: Error.Code, duration: Infinity })
}

export function ShowDeleted(Name: string, OnUndo: () => Promise<void>) {
  toast.success(`${Labels.Deleted}: ${Name}`, {
    duration: 8000,
    action: { label: Labels.Undo, onClick: () => { OnUndo().catch(NotifyError) } },
  })
}

export function FlashToast() {
  const Pathname = usePathname()
  useEffect(() => {
    const Match = /(?:^|; )Flash=([A-Z_]{1,40})(?:;|$)/.exec(document.cookie)
    if (!Match) return
    document.cookie = "Flash=; Max-Age=0; Path=/"
    const Text = FlashMessages.get(Match[1])
    if (Text) toast.success(Text, { id: Match[1] })
  }, [Pathname])
  return null
}
```

```ts
"use server"

export async function SaveCustomer(Input: unknown) {
  const Result = await UpdateCustomer(Input)
  if (!Result.Ok) return Result
  ;(await cookies()).set("Flash", "CUSTOMER_SAVED", { maxAge: 10, path: "/", sameSite: "lax", secure: true })
  redirect(`/customers/${Result.Id}`)
}
```

`AppToaster` sits in the root layout with `Dir` from the locale. React escapes `Name`, so a customer named `<img onerror>` shows as text. The flash cookie is not `httpOnly` because the client deletes it; it holds only a code. `UpdateCustomer` runs the session, tenant and Zod checks (`frontend/server-actions-rsc.md`). Other stacks: react-hot-toast and Radix Toast follow the same rules; Vue uses vue-sonner.

## Verify

- [ ] `[M]` Block a save endpoint: a persistent error with the request id appears; the form keeps its values.
- [ ] `[M]` Open `?toast=<anything>` on every page: nothing renders.
- [ ] `[S]` Fail a refetch 5 times: one toast or one banner, not five.
- [ ] `[S]` Delete then Undo: the row is back after a reload (server restored it, not the client).
- [ ] `[S]` Save in a server action that redirects: the message shows once, and not after a reload.
- [ ] `[A]` Start an export, navigate away: the notification center lists it with a working link.

## Pitfalls

- **Success toast on click** → "Saved" for something that failed → after the server answers.
- **Error in a 3-second toast** → nobody reads it, the problem repeats → sticky or inline.
- **Delayed delete behind Undo** → closing the tab leaves it undeleted or deletes it unseen → soft delete now, restore on Undo.
- **Toast text from query params** → phishing in your own UI → codes only.

## Related

`frontend/accessibility.md` · `frontend/four-states.md` · `frontend/optimistic-ui.md` · `frontend/modals-dialogs.md` · `frontend/error-boundaries.md` · `backend/data/soft-delete.md` · `backend/workflows/bulk-operations.md` · `frontend/notification-centre-ui.md`
