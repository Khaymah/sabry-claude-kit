# Notification centre UI

- **Situation:** the bell icon with an unread badge, the dropdown or page listing notifications, "mark all as read", clicking a notification to open the order, "the badge says 3 but the list is empty", "الاشعارات مش بتتحدث الا لما اعمل refresh", "99+", the badge after switching company.
- **Skip when:** the app has no in-app inbox (only push, email or SMS). Fan-out, dedupe and the in-app rows on the server: `domains/messaging/notifications.md`; the settings screen: `backend/workflows/notification-preferences.md`; transient "saved" messages: `frontend/toasts-feedback.md`.
- **Decision:** the bell reads two server endpoints, a capped unread count and a keyset-paged list, under query keys scoped to company, branch and user; realtime events only invalidate them (`frontend/realtime-ui.md`), with polling as the fallback. Each item is rendered from its `Type` and `Params` through the message catalog, links only to internal paths, and reading is an idempotent server call applied optimistically. Endpoint paths, page size and the cap are defaults when the project has none; the project's bell component and routes win. Server-side ownership checks, internal-only link targets and no HTML from the server stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A list of notifications and a badge, refreshed on focus and every 60 s |
| Standard | Realtime invalidation, optimistic read, "mark all read", infinite list, accessible popover |
| Advanced | Grouping ("5 new comments on Order 1042"), per-category tabs, archive, snooze |

## Rules

### Minimum — always, never cut

- The badge number comes from the server (`GET /notifications/unread-count` → `{ Count }`, capped at 100), never from counting the loaded page. Show `99+` above 99.
- Query keys start with the scope (`[CompanyId, BranchId, UserId, "Notifications", …]`, `frontend/data-fetching.md`), so a company switch or another login never shows the previous badge.
- The text is built on the client from `Type` + `Params` with the message catalog; an unknown `Type` shows a generic line ("تحديث جديد") and still opens its link. Never render HTML or a sentence assembled on the server in another language.
- The target is an internal path: it starts with `/`, not `//` or `/\`, and the client navigates with the router. Anything else is shown without a link (`security/open-redirect.md`).
- The bell is a `<button>` with `aria-expanded`, `aria-controls` and an `aria-label` that includes the count ("الإشعارات، 3 غير مقروءة"); the badge itself is `aria-hidden`.
- Never put notification text or ids in the page URL, analytics events or error reports.

### Standard — adds

- List: `GET /notifications?Before=<cursor>&Limit=20` with `useInfiniteQuery`, `maxPages: 5` (`frontend/infinite-lists.md`); it is fetched only when the popover opens, while the count query stays mounted.
- Realtime: the `Notification.Created` event invalidates the notification keys (debounced by the provider); while the stream is down, the count polls every 60 s and refetches on window focus.
- Open an item: mark it read optimistically (set `ReadAt`, decrement the count only if it was unread in the cache, never below 0), call `POST /notifications/:Id/read`, then navigate. Roll back on failure except `404`, which removes the item.
- "Mark all read" sends `UpTo` = the `CreatedAt` of the newest item the user has seen, so a notification that arrives during the click stays unread; afterwards invalidate both keys.
- Four states inside the popover (`frontend/four-states.md`): skeleton rows, "لا توجد إشعارات", an error with Retry that does not close the popover.
- Announce new arrivals once per batch in a polite live region already in the DOM ("وصلك إشعاران جديدان"), never per event, and never while the user types.
- Times: relative for under 24 h (`Intl.RelativeTimeFormat("ar-EG")`), absolute date in the tenant zone after (`frontend/rtl-i18n.md`); `<time dateTime>` carries the ISO value.
- Popover: focus moves to the list heading on open, Escape closes and returns focus to the bell, arrow keys move between items (`frontend/accessibility.md`).

### Advanced — adds

- Server-side grouping by `GroupKey` (record + type); the client shows the count and the latest actor, expanding on click.
- Tabs per category (mentions, approvals, system) as a validated `Category` filter, each with its own key.
- The tab title shows `(3)` from the same count query, updated only while the tab is hidden.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Badge says 3, the list loads and shows all read (another device read them) | The list response is the truth: after it loads, the count query is invalidated and refetched; no client recount |
| User has 40,000 notifications (Data at 100×) | Count stays one capped server query (`99+`); the list loads 20 per page, at most 5 pages kept in memory; nothing loads all rows |
| Clicking the same unread item twice, or reading it on phone and laptop at once (Twice / parallel) | The first click sets `ReadAt` in the list cache and decrements once; the second finds `ReadAt` set and changes nothing; the server call is idempotent; the count never goes below 0 |
| "Mark all read" while a new notification arrives through the stream | The new one has `CreatedAt` after `UpTo` and stays unread; the badge shows 1 after the refetch |
| Attacker edits the request to read `/notifications/<another user's id>/read` | `404 NOTIFICATION_NOT_FOUND`; the client removes the item from its cache if present and shows nothing else |
| Notification `Url` is `https://evil.example`, `//evil.example` or `javascript:alert(1)` | Rendered as plain text without a link; no navigation |
| Unknown `Type` from a newer server release | Generic Arabic line with the link; nothing crashes; the unknown type is reported once to the error tracker |
| `Params.Name` contains `<img src=x onerror=…>` | React renders it as text; no `dangerouslySetInnerHTML` anywhere in the item |
| User switches company or branch while the popover is open | A company switch is a full page load (`frontend/tenant-switcher.md`); a branch switch changes the scoped keys; either way the popover closes and no old item or count flashes |
| Realtime connection dropped for 10 minutes | Count polls every 60 s; on reconnect the `reset` event refetches the keys |
| Read call fails with `503 OVERLOADED` | Optimistic state rolls back, toast with Retry; the item stays unread |

## Example — Standard, Next.js + TanStack Query

```tsx
"use client"

export const NotificationKeys = {
  All: (Scope: Scope) => [Scope.CompanyId, Scope.BranchId, Scope.UserId, "Notifications"] as const,
  Count: (Scope: Scope) => [...NotificationKeys.All(Scope), "Count"] as const,
  List: (Scope: Scope) => [...NotificationKeys.All(Scope), "List"] as const,
}

export const IsInternalPath = (Url: string) => Url.startsWith("/") && !Url.startsWith("//") && !Url.startsWith("/\\")

export function useUnreadCount() {
  const Scope = useScope()
  const Live = useContext(LiveContext)
  return useQuery({ queryKey: NotificationKeys.Count(Scope), queryFn: ({ signal }) => GetUnreadCount(signal), refetchInterval: Live ? false : 60_000 })
}

export function useOpenNotification() {
  const Scope = useScope()
  const Client = useQueryClient()
  const Router = useRouter()
  return useMutation({
    mutationFn: (Item: NotificationItem) => PostRead(Item.Id),
    onMutate: async (Item) => {
      await Client.cancelQueries({ queryKey: NotificationKeys.All(Scope) })
      let WasUnread = false
      Client.setQueryData<InfiniteData<NotificationPage>>(NotificationKeys.List(Scope), (Old) => Old && {
        ...Old,
        pages: Old.pages.map((Page) => ({ ...Page, Data: Page.Data.map((N) => {
          if (N.Id !== Item.Id || N.ReadAt) return N
          WasUnread = true
          return { ...N, ReadAt: new Date().toISOString() }
        }) })),
      })
      if (WasUnread) Client.setQueryData<{ Count: number }>(NotificationKeys.Count(Scope), (Old) => (Old ? { Count: Math.max(0, Old.Count - 1) } : Old))
      if (IsInternalPath(Item.Url)) Router.push(Item.Url)
    },
    onSettled: () => Client.invalidateQueries({ queryKey: NotificationKeys.All(Scope) }),
  })
}

export function Bell({ PanelId, Open, OnToggle }: { PanelId: string; Open: boolean; OnToggle: () => void }) {
  const Count = useUnreadCount().data?.Count ?? 0
  const Shown = Count > 99 ? "99+" : String(Count)
  return (
    <button type="button" onClick={OnToggle} aria-expanded={Open} aria-controls={PanelId} aria-label={Count ? `${Labels.Notifications}، ${Shown} ${Labels.Unread}` : Labels.Notifications} className="relative size-11 rounded-full focus-visible:ring-2">
      <BellIcon aria-hidden />
      {Count > 0 && <span aria-hidden className="absolute -top-1 end-0 min-w-5 rounded-full bg-red-700 px-1 text-xs text-white">{Shown}</span>}
    </button>
  )
}
```

The decrement happens only when the cached item flips from unread, so a second click or a stale `Item` prop never counts twice. `Item.Url` is checked before `Router.push`; an item whose link fails the check renders as text. `onSettled` invalidates the scope's keys, so the server count corrects any optimistic drift, and a `404` read simply disappears on the refetch. `end-0` places the badge on the leading corner in both directions. Other stacks: SWR with `mutate` on the count key; a managed inbox (Knock, Novu) renders its own feed but the internal-link and scope rules still apply.

## Verify

- [ ] `[M]` Switch company: the badge shows the new company's count with no flash of the old one.
- [ ] `[M]` A notification with `Url: "//evil.example"` is not a link.
- [ ] `[M]` Screen reader on the bell reads "الإشعارات، 3 غير مقروءة".
- [ ] `[S]` Send a notification from another session: the badge updates within 2 s with the stream on, within 60 s with it blocked.
- [ ] `[S]` Double-click an unread item: the count drops by exactly one; network shows idempotent calls.
- [ ] `[S]` "Mark all read" while a new one is published: that one stays unread.
- [ ] `[A]` Five comments on one order show as one grouped line with the count.

## Pitfalls

- **Badge counted from the loaded page** → shows 20 at most, wrong after paging → server count.
- **Server sends a ready HTML sentence** → XSS and no translation → `Type` + `Params` through the catalog.
- **`window.location = Item.Url`** → open redirect and full reload → validated internal path with the router.
- **Live region announces every event** → screen reader floods during a burst → one batched polite message.
- **Count key without the scope** → previous company's badge after a switch → scoped keys.

## Related

`domains/messaging/notifications.md` · `backend/workflows/notification-preferences.md` · `frontend/realtime-ui.md` · `frontend/infinite-lists.md` · `frontend/data-fetching.md` · `frontend/toasts-feedback.md` · `security/open-redirect.md`
