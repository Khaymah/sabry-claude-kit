# Activity timeline UI

- **Situation:** the "Activity" or "History" tab on a record, a project or workspace feed, a customer's timeline of calls and notes, "منذ ٥ دقائق", day headers like "اليوم" and "أمس", "the day header is wrong after midnight", "new since your last visit", a feed full of noise after a bulk edit, "deleted task" lines that still link.
- **Skip when:** the field-by-field compliance history (`backend/data/audit-log.md`, shown as a plain table). Server side: `backend/workflows/activity-feed.md` (system events) and `domains/crm/activities-timeline.md` (logged calls and notes); live push: `frontend/realtime-ui.md`.
- **Decision:** the timeline renders the server's order and grouping (keyset pages, newest first) and only formats on the client: each line is built from `Verb` + snapshot through the message catalog, day headers are computed in the tenant's time zone (not the browser's), relative times are refreshed by one shared clock, and a deleted target is shown from its snapshot without a link. Page size, labels and the refresh interval are defaults when the project has none; the project's timeline components win. Server-side access filtering, no client-side re-sorting across pages and escaped text stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One record's history tab, "load older", absolute times |
| Standard | Day headers in the tenant zone, relative times, grouped repeats, system-event filter, "new since last visit" divider |
| Advanced | Cross-scope feeds with filters by actor and type, live insertion, digest links |

## Rules

### Minimum — always, never cut

- Load pages with the API's cursor (`Before`, `Limit` ≤ 100, default 50); "عرض الأقدم" is a button that also works without scrolling; never request the whole history.
- Render in the order the server returned. Never merge pages and re-sort by a client timestamp; the server's key (`Id`, or `(OccurredAt, Id)` for logged activities) is the order.
- Each line comes from the catalog by `Verb` with the snapshot's values as parameters; an unknown verb shows "تحديث على {Entity}" and is reported once. No HTML from the server.
- A target that no longer exists (`Deleted` flag or no `Url`) is plain text from the snapshot ("حذف المهمة 'Fix login'"); only internal paths become links (`security/open-redirect.md`).
- Show only what the API sent: a line like "عدّل الراتب" has no values, and the UI never fetches them to "enrich" the line.

### Standard — adds

- Semantics: an `<ol>` per day under an `<h3>` day header; each line has the actor, the action and a `<time dateTime="ISO">` element.
- Day headers use the tenant zone (default `Africa/Cairo`, from the session settings) with `Intl.DateTimeFormat(..., { timeZone })`; "اليوم" and "أمس" are decided by comparing day keys in that zone, never by subtracting 24 hours.
- Relative time for under 24 h (`Intl.RelativeTimeFormat("ar-EG", { numeric: "auto" })`: "قبل ٥ دقائق", "أمس"), then the date and time; the full date is in the `title` and in the `<time>` text for screen readers. One `setInterval` per page (60 s) updates every relative label.
- Grouped lines (same actor, entity and verb within the server's window) show the count: "عدّل أحمد المهمة (٢٠ مرة)", expandable to the individual times when the API returns them.
- System events (`ActorType = "System"`) are hidden by a default filter chip that the user can turn on; the filter is a validated URL parameter (`frontend/filters-url-state.md`).
- "New since your last visit": the API returns `LastSeenId`; a divider "جديد" sits above the first older line; the cursor is advanced only after the new lines were on screen (IntersectionObserver), at most once per 5 s.
- Mixed text: names and titles in `<bdi>`, numbers with the locale's digits (`frontend/rtl-i18n.md`).
- Four states (`frontend/four-states.md`): an empty history says "لا يوجد نشاط بعد", not an error.

### Advanced — adds

- Live: the scope's change event invalidates only the first page; if the user scrolled down, a "نشاط جديد (٣)" button appears instead of shifting the list.
- Feed filters (actor, verb group, date range ≤ 366 days) are server parameters, each with its own query key.
- Long feeds are virtualised with measured rows (`frontend/infinite-lists.md`), keeping day headers sticky.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Event at 2026-07-01 21:30 UTC viewed by a user whose laptop is set to London | Grouped under 2 July (Cairo is UTC+3 in summer); the header follows the tenant zone, not the laptop |
| Page open across midnight Cairo time | The shared clock re-renders: yesterday's "اليوم" header becomes "أمس" without a reload |
| Device clock 10 minutes fast or slow | `Now` is the device clock plus the offset measured once from the server's `Date` header (`ServerOffsetMs`); an event that just happened shows "الآن", and any negative difference is clamped to "الآن" |
| Task deleted after 30 events about it | Lines show the snapshot title without a link; nothing requests the missing task |
| Viewer removed from the project while the tab is open | The next page or refetch returns `404` or fewer rows; the UI shows the empty or not-available state, never cached lines from before |
| Attacker changes the scope id in the URL to another tenant's project | API answers `404`; the tab shows "غير متاح"; no lines from the cache of another scope (keys include the scope id) |
| Bulk archive of 10,000 tasks | One line from the server: "أرشف ١٠٬٠٠٠ مهمة"; the UI never expands it into rows |
| Snapshot title contains `<script>` | Rendered as text |
| Data at 100×: a record with 80,000 events | First page of 50 in one request; older pages on demand; at most 10 pages kept; one interval timer for all relative labels |
| "Load older" clicked twice quickly (Twice / parallel) | One request: the button is disabled while `isFetchingNextPage`; duplicate ids across pages are dropped by `Id` |
| Logged call with `OccurredAt` yesterday, recorded today | Shown under yesterday's header at its position from the server's `(OccurredAt, Id)` order, with "سُجّل اليوم" as secondary text |

## Example — Standard, React

```tsx
const DayFormatters = new Map<string, Intl.DateTimeFormat>()

export function DayKey(Iso: string, Zone: string) {
  let Formatter = DayFormatters.get(Zone)
  if (!Formatter) {
    Formatter = new Intl.DateTimeFormat("en-CA", { timeZone: Zone, year: "numeric", month: "2-digit", day: "2-digit" })
    DayFormatters.set(Zone, Formatter)
  }
  return Formatter.format(new Date(Iso))
}

export function GroupByDay<T extends { Id: string; At: string }>(Items: T[], Zone: string) {
  const Seen = new Set<string>()
  const Groups: { Day: string; Items: T[] }[] = []
  for (const Item of Items) {
    if (Seen.has(Item.Id)) continue
    Seen.add(Item.Id)
    const Day = DayKey(Item.At, Zone)
    if (Groups.at(-1)?.Day !== Day) Groups.push({ Day, Items: [] })
    Groups.at(-1)!.Items.push(Item)
  }
  return Groups
}

const Relative = new Intl.RelativeTimeFormat("ar-EG", { numeric: "auto" })

export function RelativeLabel(Iso: string, Now: number) {
  const Seconds = Math.max(0, Math.round((Now - Date.parse(Iso)) / 1000))
  if (Seconds < 60) return Labels.JustNow
  if (Seconds < 3600) return Relative.format(-Math.floor(Seconds / 60), "minute")
  return Relative.format(-Math.floor(Seconds / 3600), "hour")
}

export function useNow(ServerOffsetMs: number, IntervalMs = 60_000) {
  const [Now, SetNow] = useState(() => Date.now() + ServerOffsetMs)
  useEffect(() => {
    SetNow(Date.now() + ServerOffsetMs)
    const Timer = setInterval(() => SetNow(Date.now() + ServerOffsetMs), IntervalMs)
    return () => clearInterval(Timer)
  }, [ServerOffsetMs, IntervalMs])
  return Now
}
```

`At` is `CreatedAt` for system events and `OccurredAt` for logged activities; the items arrive already ordered, so grouping only cuts the list where the day key changes. `RelativeLabel` is used under 24 h; older lines use `FormatDate` from `frontend/rtl-i18n.md`. Day headers compare `DayKey(At)` with `DayKey(now)` and the previous day's key in the same zone. `ServerOffsetMs` is `Date.parse(Response.headers.get("Date")) − Date.now()` from the first page's response (0 when the header is missing), so a wrong device clock does not shift relative labels. Render times only after mount (or from the server with the same `Now`) to avoid a hydration mismatch. Other stacks: `date-fns-tz` `formatInTimeZone` gives the same day key; Vue uses the same helpers.

## Verify

- [ ] `[M]` A history of 5,000 events loads 50 lines; "عرض الأقدم" loads the next 50; no request returns all.
- [ ] `[M]` A deleted task's lines have no link.
- [ ] `[S]` Set the laptop to `Europe/London`: an event at 21:30 UTC in July sits under the next day.
- [ ] `[S]` Leave the page open past midnight Cairo: headers update without reload.
- [ ] `[S]` Screen reader reads actor, action and full date for each line.
- [ ] `[A]` A new event while scrolled down shows the "نشاط جديد" button and does not move the list.

## Pitfalls

- **`new Date().toDateString()` for headers** → browser zone and English → day key in the tenant zone.
- **Re-sorting merged pages by time** → order flips for same-second events → server order.
- **A timer per line** → hundreds of intervals → one shared clock.
- **Linking from the snapshot without checking deletion** → links to 404 pages → link only live targets.
- **Relative time rendered on the server and the client** → hydration mismatch → render after mount.

## Related

`backend/workflows/activity-feed.md` · `domains/crm/activities-timeline.md` · `backend/data/time-zones.md` · `frontend/rtl-i18n.md` · `frontend/infinite-lists.md` · `frontend/four-states.md` · `frontend/realtime-ui.md`
