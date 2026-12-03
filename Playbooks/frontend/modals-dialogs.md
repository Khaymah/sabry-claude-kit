# Modals and dialogs

- **Situation:** "are you sure?" before delete, edit-in-a-popup forms, a detail view that opens over the list, drawers and bottom sheets on mobile, "the modal closed and I lost what I typed", "refreshing the page loses the modal", "Back closes the whole page", a dialog per table row.
- **Skip when:** the content is a full task with many fields or steps (give it a page or `frontend/wizards-multi-step.md`). Focus trap, ARIA roles and focus return are in `frontend/accessibility.md` and come from the library; this file covers when to use a dialog and how it behaves around data.
- **Decision:** dialogs come from the project's library (Radix or shadcn `Dialog`, `AlertDialog` for destructive confirms, `vaul` `Drawer` for mobile sheets), hold short focused tasks, and stay open until the server answers; a view users would share or reach with Back (an order or photo opened from a list) is an intercepting route, so the URL, Back and refresh work. A confirm dialog is experience only: the API re-checks permission and state. The project's dialog components and copy win over the defaults below.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Confirm before destructive actions, small create/edit dialogs |
| Standard | Dirty-form guard, route modals for detail views, mobile sheets, one dialog per list |
| Advanced | Type-to-confirm for irreversible bulk actions, step-up auth inside a dialog, undo instead of confirm |

## Rules

### Minimum — always, never cut

- Library dialog only; never a hand-built `div` overlay (focus escapes, Escape and scroll lock break).
- A destructive confirm names the object and the consequence ("Delete invoice INV-2026-000123? Its payments stay recorded."), uses a verb on the button ("Delete", not "OK"), and focuses Cancel.
- The action button shows pending and ignores further clicks while the request runs; the dialog closes only after success. On failure it stays open with the reason inline (`role="alert"`) and the user's input intact.
- The server enforces the rule the dialog asks about (permission, tenant, state); calling the API without the dialog changes nothing about the outcome.
- Content of a dialog that loads data has its own four states (`frontend/four-states.md`); never an empty box while loading.

### Standard — adds

- Dirty form inside a dialog: Escape, outside click and the close button ask "Discard changes?" (`onEscapeKeyDown` / `onInteractOutside` with `event.preventDefault()`, then a nested `AlertDialog`); a clean form closes at once.
- Detail views opened from a list use a parallel `@modal` slot with an intercepting route (`@modal/(.)orders/[Id]/page.tsx`) and `@modal/default.tsx` returning `null`. Soft navigation shows the modal; a refresh or shared link renders the full page; closing calls `Router.back()`.
- A list renders one dialog at list level fed by the selected id, never one `Dialog` per row.
- Below the `sm` breakpoint, dialogs become full-height sheets with the content scrolling inside (`max-h-[90dvh] overflow-y-auto`), action buttons in a sticky footer reachable above the on-screen keyboard.
- At most one level of nesting (a confirm over an edit dialog). Anything deeper becomes a page or a step.
- Do not open dialogs on page load or from timers (newsletter pop-ups) inside the app; they steal focus from what the user was doing.

### Advanced — adds

- Irreversible actions with wide impact (delete a branch with its history, purge a tenant) require typing the object's name; the API requires the same name in the body and a recent re-auth (`403 STEP_UP_REQUIRED`, `frontend/auth-ui.md`).
- Reversible deletes skip the confirm: soft delete at once, then a toast with Undo that calls the restore endpoint (`frontend/toasts-feedback.md`, `backend/data/soft-delete.md`).
- An imperative `Confirm({ Title, Body, Verb })` helper returning a promise keeps call sites short; it renders through one provider.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Escape pressed in an edit dialog with typed changes | "Discard changes?" opens on top, focus on Keep editing; Escape there closes only the confirm |
| Delete confirmed, API answers `409` (invoice already posted) | Dialog stays open, the reason shows inline, focus moves to it; nothing disappears from the list |
| Confirm button double-clicked, or Enter then click | One request; the second is ignored while pending; if a retry reaches the server after success, the delete answers the same success, not an error toast |
| Attacker skips the dialog and calls `DELETE /invoices/<id>` of another tenant | `404`; without the permission `403`; the dialog was never the control |
| Session expires while a confirm is open | The request gets `401`; the single refresh runs (`frontend/auth-ui.md`) and the action retries once; the dialog keeps its state |
| User refreshes `/orders/123` opened as a route modal, or opens a shared link | The full order page renders; Back from it goes to the previous site page, not to a broken modal |
| The row that opened the dialog is deleted (by this action or live update) | Focus returns to the list heading, never to `<body>` |
| 320 px phone with the keyboard open on a dialog form | Content scrolls inside the sheet; Save stays visible in the sticky footer |
| Data at 100×: table with 1,000 rows and an edit dialog per row | One dialog instance at list level; opening it mounts its content then; no 1,000 portals in the DOM |
| Twice / parallel: user opens the edit dialog in two tabs and saves both | The second save gets `409 EDIT_CONFLICT` with the current values (`backend/data/concurrency.md`); the dialog shows them, never overwrites |

## Example — Standard, Next.js + Radix (shadcn)

```tsx
"use client"

export function EditCustomerDialog({ Open, OnOpenChange, Customer }: EditCustomerDialogProps) {
  const Form = useForm<UpdateCustomerInput>({ resolver: zodResolver(UpdateCustomerSchema), values: Customer })
  const [AskDiscard, SetAskDiscard] = useState(false)
  const Save = useMutation({ mutationFn: PatchCustomer, onSuccess: () => OnOpenChange(false) })
  const InFlight = useRef(false)
  const Submit = Form.handleSubmit((Values) => {
    if (InFlight.current) return
    InFlight.current = true
    Save.mutate({ Id: Customer.Id, Version: Customer.Version, ...Values }, { onSettled: () => { InFlight.current = false } })
  })
  const GuardClose = (Event: Event) => {
    if (!Form.formState.isDirty) return
    Event.preventDefault()
    SetAskDiscard(true)
  }
  return (
    <Dialog open={Open} onOpenChange={(Next) => (Next || !Form.formState.isDirty ? OnOpenChange(Next) : SetAskDiscard(true))}>
      <DialogContent onEscapeKeyDown={GuardClose} onInteractOutside={GuardClose} className="max-h-[90dvh] overflow-y-auto">
        <DialogTitle>{Labels.EditCustomer}</DialogTitle>
        <form onSubmit={Submit}>
          {Save.isError && <p role="alert">{MessageFor(Save.error)}</p>}
          <CustomerFields Form={Form} />
          <div className="sticky bottom-0 flex justify-end gap-3 bg-background pt-4">
            <button type="submit" disabled={Save.isPending} aria-busy={Save.isPending}>{Labels.Save}</button>
          </div>
        </form>
        <ConfirmDiscard Open={AskDiscard} OnKeep={() => SetAskDiscard(false)} OnDiscard={() => { SetAskDiscard(false); Form.reset(); OnOpenChange(false) }} />
      </DialogContent>
    </Dialog>
  )
}
```

```tsx
"use client"

export default function OrderModal({ params }: { params: Promise<{ Id: string }> }) {
  const Router = useRouter()
  const { Id } = use(params)
  return (
    <Dialog open onOpenChange={(Open) => !Open && Router.back()}>
      <DialogContent>
        <OrderDetails Id={Id} />
      </DialogContent>
    </Dialog>
  )
}
```

The second file is `app/(app)/@modal/(.)orders/[Id]/page.tsx` (`use` unwraps the `params` Promise); `@modal/default.tsx` returns `null` and the `(app)/layout.tsx` renders `{modal}` next to `{children}`. `ConfirmDiscard` is an `AlertDialog` whose initial focus is Keep editing. `InFlight` is a ref because `isPending` is state: a second submit in the same tick (Enter then click) would still see `false`. Other stacks: React Aria `Modal`, Headless UI `Dialog`, or native `<dialog>` with `showModal()` give the same behaviour; Vue and Nuxt use a route query (`?Order=123`) for shareable modals.

## Verify

- [ ] `[M]` Make the delete API return `409`: the dialog stays open with the reason and the item stays in the list.
- [ ] `[M]` Double-click Confirm with the network throttled: one request.
- [ ] `[S]` Type in an edit dialog, press Escape: the discard confirm appears; with no changes it closes.
- [ ] `[S]` Open an order from the list, press Back: the modal closes and the list keeps its scroll; refresh on the modal URL shows the full page.
- [ ] `[S]` React DevTools on a 1,000-row table: one dialog component.
- [ ] `[A]` Purging a branch without typing its name, or without a recent re-auth, is refused by the API.

## Pitfalls

- **Closing before the server answers** → failures vanish and users think it worked → close on success.
- **Dialog per row** → thousands of portals and listeners → one dialog with the selected id.
- **State-only modal for a shareable detail** → refresh and links lose it, Back leaves the page → intercepting route.
- **Confirm as the security control** → API callers skip it → server checks.

## Related

`frontend/accessibility.md` · `frontend/forms.md` · `frontend/toasts-feedback.md` · `frontend/auth-ui.md` · `backend/data/concurrency.md` · `backend/data/soft-delete.md`
