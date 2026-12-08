# Tenant switcher

- **Situation:** the "switch company" or "switch workspace" control for users in several tenants: an accountant serving ten companies, a consultant invited to a client, "I switched and still saw the old company's orders", "I opened a link and got Not Found because I was in the other company", "the other tab saved into the wrong company", removed from a company while working in it. The shell placement and branch switcher: `frontend/navigation-shell.md`.
- **Skip when:** every user belongs to exactly one tenant.
- **Decision:** switching is a server call (`POST /auth/switch-tenant`, `backend/auth/multi-org-membership-switching.md`) followed by a full page load of the new tenant's home, so no client cache, store, realtime stream or server-rendered page from the old tenant survives; other tabs are told at once and either reload or, if they hold unsaved work, block saving until the user decides. Deep links carry the tenant slug and switch first when the user is a member. The project's switch endpoint, slug scheme and codes win over the defaults below; the server-side membership check and the "no old-tenant data under the new name" rule stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Users with two or three tenants, one tab |
| Standard | Deep links, several tabs, removed memberships, per-tenant 2FA or SSO policy |
| Advanced | Hundreds of memberships per user, parent and child organisations, per-tenant branding |

## Rules

### Minimum — always, never cut

- The list comes from `GET /me/tenants` (active memberships only); the client never builds it from cached data or lets the user type an id.
- The new tenant is chosen by the server from the membership; the client never sends a tenant id in a header or body of ordinary requests to pick the tenant.
- After a successful switch: cancel in-flight queries, then a full navigation (`window.location.assign`) to the new tenant's home. Never `router.push` alone: server components, the query cache, Zustand stores and the SSE stream would keep old-tenant data.
- While the switch request is pending, the switcher is disabled and shows progress; a failure leaves the user in the current tenant with the reason.
- Tenant names and logos are rendered as text and validated images, never HTML (`domains/saas/white-label.md`).

### Standard — adds

- Before switching, if the current page has unsaved changes, show the unsaved-changes dialog (`frontend/forms.md`); switching never discards input silently.
- Other tabs learn through `BroadcastChannel("auth")` with `{ Type: "TenantChanged", TenantId }`: a tab with no unsaved work reloads; a tab with unsaved work shows a blocking banner "This tab shows Company A; you switched to Company B in another tab" with "Switch back to A" and "Reload", and its submit stays disabled: the device session now points at B, so this tab's next token refresh would move its writes to B (`backend/auth/multi-org-membership-switching.md`). Every token refresh returns `TenantId`; a tab that gets a `TenantId` other than the one it shows shows the same banner, which covers a missed broadcast.
- Deep links: routes live under `/t/[Slug]/…`; when the slug differs from the session's tenant and the user is a member, a client step calls switch, then reloads the same URL and shows "Switched to Acme"; not a member → the generic not-found page, same as a missing record.
- `401 TENANT_ACCESS_ENDED` on any request: load `/me/tenants`, land on the first remaining tenant with "Your access to B has ended"; zero memberships → the "no workspace" screen.
- `403 MFA_SETUP_REQUIRED` or `403 SSO_REQUIRED` on switch: stay in the current tenant and route to the required setup or SSO login with the target remembered.
- Persisted UI keys (column widths, last view) include the tenant id, so B never reads A's layout.

### Advanced — adds

- More than 10 memberships: the switcher is a searchable combobox (`frontend/search-as-you-type.md`) over the paginated `/me/tenants`, with the last 5 used on top.
- Tenant branding (logo, primary colour) arrives with the session and sets CSS variables on `<html>` at server render; never fetched after paint (`frontend/design-tokens-tailwind.md`).
- Parent organisations: the switcher groups child tenants under the parent the server returns.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Switch from A to B while an orders list loads | Old requests aborted, full load of B's home; no A row ever appears under B's name |
| Tab 2 has a half-filled invoice for A when tab 1 switches to B | Tab 2 shows the blocking banner and disables Save (from the broadcast, or from the `TenantId` its next token refresh returns); "Switch back to A" re-switches and re-enables Save; nothing is written into B |
| Link `/t/acme/invoices/9` opened while active in `beta`, user is a member of both | Switch to `acme`, reload the same URL, invoice shown with "Switched to Acme" |
| Same link opened by a user who is not in `acme` | Generic not-found page; nothing says the tenant exists |
| Attacker posts a `TenantId` they do not belong to | `404 TENANT_NOT_FOUND`; the session stays on the current tenant |
| Request sent with `X-Tenant-Id` of another tenant | Ignored by the server; the token decides |
| User removed from B while working in it | Next request `401 TENANT_ACCESS_ENDED`; the app lands on A with a message; A's access unchanged |
| Target tenant requires 2FA and the user has none | `403 MFA_SETUP_REQUIRED`; user stays in A and is offered 2FA setup |
| Twice / parallel: user clicks B then C quickly | The control is disabled while pending; if two calls still race, the client navigates only for the last call it started (sequence number), and the server's last write wins |
| Data at 100×: accountant with 400 companies | `/me/tenants` paged 20 at a time with server search; opening the switcher sends one request, not 400 |
| Long Arabic company names | Truncated with CSS in the trigger, full name in the list and in the accessible name |

## Example — Standard, Next.js

```tsx
"use client"

import { useQueryClient } from "@tanstack/react-query"
import { useEffect, useRef, useState } from "react"

const Channel = typeof window !== "undefined" && "BroadcastChannel" in window ? new BroadcastChannel("auth") : null

export function useSwitchTenant() {
  const Client = useQueryClient()
  const Seq = useRef(0)
  const [Pending, SetPending] = useState(false)
  const Switch = async (TenantId: string, Slug: string, Next?: string) => {
    if (Pending || !(await ConfirmLeaveIfDirty())) return
    const Mine = ++Seq.current
    SetPending(true)
    try {
      await Client.cancelQueries()
      const Result = await PostSwitchTenant({ TenantId })
      if (Mine !== Seq.current) return
      if (!Result.Ok) return ShowSwitchError(Result.Code)
      Channel?.postMessage({ Type: "TenantChanged", TenantId })
      window.location.assign(Next ?? `/t/${encodeURIComponent(Slug)}`)
    } finally {
      if (Mine === Seq.current) SetPending(false)
    }
  }
  return { Switch, Pending }
}

export function useTenantChangedListener(ShownTenantId: string, HasUnsavedWork: () => boolean, Block: () => void) {
  useEffect(() => {
    const OnMessage = (E: MessageEvent) => {
      if (E.data?.Type !== "TenantChanged" || E.data.TenantId === ShownTenantId) return
      HasUnsavedWork() ? Block() : window.location.reload()
    }
    Channel?.addEventListener("message", OnMessage)
    return () => Channel?.removeEventListener("message", OnMessage)
  }, [ShownTenantId, HasUnsavedWork, Block])
}
```

`Next` is used only after `SafeNext` (`frontend/auth-ui.md`). The token-refresh helper calls the same `Block` when the refreshed `TenantId` differs from `ShownTenantId`. The full load closes the SSE stream and empties every store, so no per-store reset code is needed. Other stacks: SPAs without server rendering still do a full reload or `QueryClient.clear()` plus every store reset and a realtime reconnect.

## Verify

- [ ] `[M]` After switching, the network tab shows a full document load and no request with the old tenant's data.
- [ ] `[M]` Posting a foreign `TenantId` returns `404` and the session is unchanged.
- [ ] `[S]` Two tabs: switch in one; the other reloads, or blocks Save when it has unsaved input.
- [ ] `[S]` A deep link into another of the user's tenants opens the record after an automatic switch.
- [ ] `[S]` Removing the membership mid-session lands the user in another tenant with a message.
- [ ] `[A]` With 400 memberships the switcher searches on the server and stays responsive.

## Pitfalls

- **`router.push` after switching** → server components and caches keep the old tenant → full navigation.
- **Silent reload of other tabs** → half-typed invoices lost → block and ask when there is unsaved work.
- **Other tabs left as they are** → their next save goes to the new tenant under the old tenant's screen → broadcast and block.
- **Tenant id in a request header to choose the tenant** → anyone can pick any tenant → membership on the server.
- **Unscoped persisted keys** → B shows A's saved layout or filters → tenant id in every key.

## Related

`backend/auth/multi-org-membership-switching.md` · `frontend/navigation-shell.md` · `frontend/data-fetching.md` · `frontend/auth-ui.md` · `frontend/client-state.md` · `domains/saas/white-label.md`
