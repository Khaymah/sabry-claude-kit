# Navigation shell

- **Situation:** the app layout around every screen: sidebar, top bar, breadcrumbs, user menu, company or branch switcher, mobile menu drawer, unread and pending-count badges, "the sidebar flashes open then closes", "the wrong menu item is highlighted", "staff see admin links", "the sidebar is on the wrong side in Arabic".
- **Skip when:** a public marketing site with a simple header (`frontend/seo-technical.md`), or a single-screen tool with no navigation.
- **Decision:** the shell is a server `layout.tsx` per route group that builds the menu from one typed nav config filtered by the session's permissions on the server; the active item comes from `usePathname` matched by whole segments with `aria-current="page"`; the collapse preference lives in a cookie so the first paint is already right; mobile gets a drawer; all badge counts come from one summary call refreshed by realtime hints or 60-second polling. Hiding an item is convenience only; every page re-checks the permission. The project's layout components and menu structure win over the defaults below.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Sidebar or top nav, active item, mobile menu, permission-filtered items |
| Standard | Collapse preference without flash, breadcrumbs, company or branch switcher, badge counts |
| Advanced | Several apps or modules in one shell, per-tenant menu customisation, pinned favourites |

## Rules

### Minimum — always, never cut

- Navigation items are `<Link href>` inside `<nav aria-label>`; the current one has `aria-current="page"`. Never `<div onClick={() => router.push()}>`.
- The menu is filtered on the server from the session's permission list (`backend/auth/rbac.md`); the HTML of a staff user contains no admin links. The page behind a hidden link still checks (`frontend/auth-ui.md`).
- Active matching by whole path segments: `/orders` is active on `/orders/123/edit`, never on `/orders-archive`.
- Layout is logical: the sidebar uses `start-0` and `border-e`, so it sits on the right in Arabic and the left in English; directional chevrons flip (`frontend/rtl-i18n.md`).
- A skip link to `#main` is the first focusable element; `<main id="main">` holds the page.

### Standard — adds

- Collapse state in a cookie (`Sidebar=collapsed`) read by the server layout; the client updates the cookie on toggle. Never read `localStorage` in an effect for it (first paint flashes).
- Mobile (below `lg`): a drawer from the start side with the same items; it closes on navigation and focus moves to the new page's `<h1>` (`frontend/accessibility.md`).
- Breadcrumbs are built by the page from data it already loaded (the order number), passed to the shell through a slot or a small client store; never a second query in the layout per route.
- Company or branch switcher (full behaviour in `frontend/tenant-switcher.md`) lists only scopes in the session; switching calls the server to change the session scope, then does a full page load of the new scope's home so no cache, store or stream of the old one survives (`backend/auth/scoped-access.md`); other tabs are told and reload, or block Save and ask when they hold unsaved work (`frontend/tenant-switcher.md`).
- Badge counts: one `GET /me/counts` returning every badge (`{ PendingApprovals, UnreadNotifications, … }`), tenant- and user-scoped, refreshed on SSE hints (`frontend/realtime-ui.md`) or every 60 s while the tab is visible; shown as `99+` above 99.
- Long Arabic tenant or user names truncate with `truncate` and show the full name in the switcher list, never cut in JS.
- The shell never refetches on every navigation: it lives in the layout, which persists across child routes.

### Advanced — adds

- Modules toggled per tenant plan or settings feed the same server filter (`domains/saas/feature-flags.md`, `domains/saas/plans-limits.md`).
- User-pinned favourites stored server-side per user, capped at 20, validated against the current permission list on read.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Staff user types `/settings/billing` after the item was hidden | Page's server check returns the no-access state (`403`); the hidden item was never the guard |
| View-source of a staff user's page | No admin routes or labels in the HTML or RSC payload; the filter ran on the server |
| `/orders/123/edit` and `/orders-archive` | Orders highlighted on the first; Orders Archive (its own item) on the second; never both |
| User collapsed the sidebar yesterday and reloads | Server renders it collapsed; no open-then-close flash, no layout shift |
| Switch from company A to B while a list loads | Full page load of B's home after the server switch; in-flight A responses die with the old page; the other tab reloads (or blocks Save if it has unsaved input); no A data visible under B's name |
| Attacker posts a company id they do not belong to the switcher endpoint | `404 TENANT_NOT_FOUND` (`backend/auth/multi-org-membership-switching.md`); the session scope stays unchanged |
| Drawer open on a phone, user taps an item | Navigates, drawer closes, focus on the new `<h1>`, body scroll unlocked |
| Data at 100×: 12 badges, 5,000 active users | One counts call per user per 60 s (about 83 requests/s), each one query with `count(*) FILTER (WHERE …)` on indexed `(TenantId, AssigneeId, Status)` columns or cached counters; never 12 calls per page view |
| Twice / parallel: user double-clicks a menu item, or 5 tabs poll counts at once | Same URL twice: the second soft navigation reuses the prefetched payload and renders the same page; links never mutate, so nothing runs twice; counts poll only in the visible tab (`document.visibilityState`) |
| A new permission is granted while the user is signed in | Next server render (or the permission refetch on focus) shows the new item; no logout needed |

## Example — Standard, Next.js App Router

```ts
export const NavItems = [
  { Href: "/orders", Label: "Nav.Orders", Icon: "Receipt", Permission: "Orders.Read", Badge: "PendingOrders" },
  { Href: "/customers", Label: "Nav.Customers", Icon: "Users", Permission: "Customers.Read" },
  { Href: "/reports", Label: "Nav.Reports", Icon: "Chart", Permission: "Reports.Read" },
  { Href: "/settings", Label: "Nav.Settings", Icon: "Gear", Permission: "Settings.Manage" },
] as const satisfies readonly NavItem[]
```

```tsx
export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const Session = await RequireUser()
  const Collapsed = (await cookies()).get("Sidebar")?.value === "collapsed"
  const Items = NavItems.filter((Item) => Session.Permissions.includes(Item.Permission))
  return (
    <div className="flex min-h-dvh">
      <a href="#main" className="sr-only focus:not-sr-only">{Labels.SkipToContent}</a>
      <Sidebar Items={Items} Collapsed={Collapsed} />
      <main id="main" className="flex-1 ps-4 pe-4">{children}</main>
    </div>
  )
}
```

```tsx
"use client"

export function NavLink({ Href, Children }: { Href: string; Children: React.ReactNode }) {
  const Pathname = usePathname()
  const Active = Pathname === Href || Pathname.startsWith(Href + "/")
  return (
    <Link href={Href} aria-current={Active ? "page" : undefined} className="block rounded-md px-3 py-2 aria-[current=page]:bg-slate-100 focus-visible:ring-2">
      {Children}
    </Link>
  )
}

export function ToggleSidebar({ Collapsed, OnChange }: { Collapsed: boolean; OnChange: (Value: boolean) => void }) {
  const Toggle = () => {
    document.cookie = `Sidebar=${Collapsed ? "open" : "collapsed"}; Path=/; Max-Age=31536000; SameSite=Lax`
    OnChange(!Collapsed)
  }
  return <button onClick={Toggle} aria-expanded={!Collapsed} aria-controls="sidebar" aria-label={Labels.ToggleMenu}>{Collapsed ? <ChevronStart /> : <ChevronEnd />}</button>
}
```

`Items` passed to the client carry only href, label key, icon name and badge key. `RequireUser` is from `frontend/auth-ui.md`. The sidebar root has `id="sidebar"` and logical classes (`border-e`, `start-0`). Other stacks: Nuxt layouts and SvelteKit `+layout.server.ts` filter the menu the same way.

## Verify

- [ ] `[M]` Sign in as staff and search the page source for `/settings`: not present.
- [ ] `[M]` Keyboard: the first Tab focuses Skip to content, which moves to `<main>`.
- [ ] `[S]` Collapse, reload with the cache disabled: the sidebar renders collapsed with no flash.
- [ ] `[S]` Switch language: the sidebar moves to the other side and chevrons flip.
- [ ] `[S]` Network tab over 5 navigations: no counts or menu request per navigation beyond the 60-second refresh.
- [ ] `[A]` A module disabled for the tenant disappears from the menu and its routes answer no-access.

## Pitfalls

- **Menu filtered in the client** → admin links in the bundle for everyone → server filter.
- **`startsWith("/orders")` without a slash** → two items active at once → whole-segment match.
- **Collapse state in `localStorage`** → flash on every load → cookie read on the server.
- **One request per badge** → a dozen calls per page → one counts endpoint.

## Related

`frontend/auth-ui.md` · `frontend/accessibility.md` · `frontend/rtl-i18n.md` · `frontend/data-fetching.md` · `frontend/realtime-ui.md` · `frontend/command-palette.md` · `backend/auth/rbac.md` · `backend/auth/scoped-access.md` · `frontend/tenant-switcher.md` · `frontend/permission-aware-ui.md`
