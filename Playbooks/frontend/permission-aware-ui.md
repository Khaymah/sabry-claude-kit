# Permission-aware UI

- **Situation:** buttons, fields, columns and tabs that depend on who is looking: "hide Refund from cashiers", "only the creator can edit a draft", "show the cost column to managers only", "why is the button greyed out", "the user still sees Delete after we removed their role", "upgrade to see this". Login, protected routes and the shell menu: `frontend/auth-ui.md`, `frontend/navigation-shell.md`.
- **Skip when:** the app has one role and every user may do everything they can see.
- **Decision:** the UI renders from two server-given inputs: the session's permission list (what kind of action this user may do, `backend/auth/rbac.md`) and a per-record `AllowedActions` list returned with each record (ownership and state rules the client cannot know); fields the user may not read are left out of the response, never hidden with CSS. An action the role never has is hidden; an action blocked by this record's state is shown disabled with the reason in text. Every check is repeated by the API, so the UI is convenience only. The project's permission names, helper and response fields win over the defaults below; server enforcement and field omission stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Two or three roles, a handful of hidden buttons |
| Standard | Ownership and state rules, field-level visibility, permissions that change while signed in |
| Advanced | Custom roles per tenant, plan-gated features, delegated or scoped access (branch, region) |

## Rules

### Minimum — always, never cut

- Permissions come from the server for this session (rendered in the layout or `GET /me`), held in memory; never read from `localStorage`, a cookie the client writes, or the URL.
- A field the user may not read (cost, margin, salary, national id) is not in the API response or the server component's props; a hidden column with the data in the payload is a leak.
- Every action the UI shows is also checked by the API (`403` for the action, `404` for a record outside the user's scope); the UI never sends a request it thinks is "already authorised" without the server checking.
- A `403` from an action shows "You no longer have permission to do this" in words, keeps the user's input, and refetches the permission list.

### Standard — adds

- Per-record rules travel with the record: `{ Id, Status, …, AllowedActions: ["Edit", "Cancel"] }`, computed by the server in the same list query (one pass, no call per row). The client never re-implements "creator only" or "Draft only".
- Hide vs disable: hide when the role lacks the permission; disable with a visible reason when the role has it but this record does not allow it now ("Cannot refund: already refunded"). The reason is real text linked by `aria-describedby`, not only a `title` tooltip that touch and screen-reader users never get; the button uses `aria-disabled="true"` (not `disabled`), so it stays focusable and the reason is read on focus.
- Read-only fields show as text, not as disabled inputs that look editable.
- One helper (`useCan("Orders.Refund")`, `Record.AllowedActions.includes("Refund")`); no ad-hoc `Role === "Admin"` checks in components (roles change, permissions do not).
- When the server bumps the user's permissions version, the next refresh brings a new list and the screen re-renders; open dialogs for an action that is no longer allowed show the message on submit.
- Server components branch on the same session permissions and pass only the allowed props to client components (`frontend/server-actions-rsc.md`).

### Advanced — adds

- Plan-gated features show the action with an upgrade prompt instead of hiding it, driven by the server's entitlement list (`domains/saas/plans-limits.md`, `domains/saas/feature-flags.md`); the API refuses with its own code.
- Scoped access (branch, region): filters and pickers list only the scopes the session holds (`backend/auth/scoped-access.md`).
- A role-matrix test renders key screens for each role and snapshots which actions appear.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Cashier calls `POST /orders/9/refund` with curl after the button was hidden | `403`; the hidden button was never the control |
| Manager opens a refunded order | "Refund" shown disabled with "Already refunded" as visible text; not hidden, so the manager knows why |
| Cashier inspects the network tab on the products list | No `Cost` or `Margin` keys in the response; the column is absent, not hidden |
| Admin removes the user's role while they have the Edit dialog open | Submit gets `403`; the dialog keeps the input, says the permission was removed; permissions refetch and the Edit button disappears |
| User edits the in-memory permission list in devtools to add `Orders.Delete` | The button appears locally; the API answers `403`; no data changes |
| Attacker opens `/orders/<id of another branch>` with branch-scoped access | `404`, same as a missing order; no hint the record exists |
| Record's `AllowedActions` is stale (status changed by someone else) | Click sends the request; the server answers `409 INVALID_TRANSITION`; the record refetches and the button updates |
| Data at 100×: list of 100 orders, each with its own allowed actions | `AllowedActions` computed in the list query on the server (one query); no request per row to ask "can I?" |
| Twice / parallel: role changed in one tab while another tab is open | The other tab's next request returns `401`/`403` per the session design; it refreshes, gets the new list and re-renders |
| Tenant with custom roles renames "Accountant" to "Finance" | Nothing breaks: the UI checks permission names, never role names |
| Feature not in the tenant's plan | Button visible with an "Upgrade" badge; clicking opens the plan page; the API refuses the action with its plan code |

## Example — Standard, Next.js

```tsx
"use client"

import { createContext, useContext, useId, useMemo } from "react"
import { useQuery } from "@tanstack/react-query"

const PermissionsContext = createContext<ReadonlySet<string>>(new Set())

export function PermissionsProvider({ Scope, Initial, Children }: { Scope: TScope; Initial: string[]; Children: React.ReactNode }) {
  const { data } = useQuery({ queryKey: Keys.MyPermissions(Scope), queryFn: GetMyPermissions, initialData: Initial, staleTime: 60_000 })
  const Value = useMemo(() => new Set(data), [data])
  return <PermissionsContext.Provider value={Value}>{Children}</PermissionsContext.Provider>
}

export const useCan = (Permission: string) => useContext(PermissionsContext).has(Permission)

export function RecordAction({ Permission, Action, Record, BlockedReason, OnRun, Children }: TRecordActionProps) {
  const ReasonId = useId()
  const HasPermission = useCan(Permission)
  if (!HasPermission) return null
  const Allowed = Record.AllowedActions.includes(Action)
  return (
    <>
      <button type="button" aria-disabled={!Allowed} aria-describedby={Allowed ? undefined : ReasonId} onClick={Allowed ? OnRun : undefined}>{Children}</button>
      {!Allowed && <span id={ReasonId} className="text-sm text-muted">{BlockedReason(Record)}</span>}
    </>
  )
}
```

The layout server component passes `Session.Permissions` as `Initial`; a `403` from any mutation calls `invalidateQueries({ queryKey: Keys.MyPermissions(Scope) })`; the key starts with the tenant and user like every other key (`frontend/data-fetching.md`). Other stacks: CASL's `<Can>` works when its rules are loaded from the server per session.

## Verify

- [ ] `[M]` For each role, the API returns `403` for every action hidden from that role (curl or an auth-matrix test).
- [ ] `[M]` The cashier's product response has no cost fields.
- [ ] `[S]` A disabled action shows its reason as text that a screen reader reads.
- [ ] `[S]` Removing a role while signed in hides the action after the next request without logging out.
- [ ] `[A]` A plan-gated action shows the upgrade prompt and the API refuses it.

## Pitfalls

- **`Role === "Admin"` in components** → breaks with custom roles → check permissions.
- **Fetching all fields and hiding columns** → salary and cost leak in the payload → server omits them.
- **Re-implementing ownership rules in the client** → drifts from the server → `AllowedActions` per record.
- **Hiding every blocked action** → users think the feature is missing → disable with a reason when the role has it.
- **Permissions in `localStorage`** → stale after a role change, editable → server per session.

## Related

`frontend/auth-ui.md` · `frontend/navigation-shell.md` · `backend/auth/rbac.md` · `backend/auth/scoped-access.md` · `security/idor-object-access.md` · `domains/saas/plans-limits.md`
