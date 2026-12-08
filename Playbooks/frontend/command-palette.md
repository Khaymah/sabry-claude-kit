# Command palette

- **Situation:** a Ctrl+K / ⌘K box that jumps to any page, finds a customer or order, or runs an action ("new invoice", "switch branch"), "the shortcut does nothing on an Arabic keyboard", "staff see admin actions in the palette", "recent items show deleted records".
- **Skip when:** the app has fewer than about 10 screens and no record search; the sidebar and a search box are enough (`frontend/navigation-shell.md`, `frontend/search-as-you-type.md`).
- **Decision:** one palette built on `cmdk` (or the project's command component), opened by Ctrl/⌘+K matched on `event.code === "KeyK"`, with three groups: navigation from the same server-filtered nav config as the sidebar, actions registered by the current page and filtered by permission, and records from the server search (debounced, 3-character minimum, 5 per type). Selecting an item runs exactly the code path of the matching button or link; destructive actions open their confirm dialog, never execute from the palette. The project's shortcut, groups and search endpoint win over the defaults below; server-side permission and tenant checks stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Jump to pages, filtered by permission |
| Standard | Record search, page actions, recent items, Arabic and English keywords |
| Advanced | Nested commands (pick a customer, then an action), per-user shortcuts, usage-ranked results |

## Rules

### Minimum — always, never cut

- Navigation items come from the server-filtered list the shell already has; the palette never contains a route or action the session lacks. The API still enforces every action.
- Shortcut uses `event.code === "KeyK"` with `ctrlKey || metaKey`, so it works with the Arabic layout (`event.key` is `"ن"` there); call `preventDefault()` only when the palette handles it.
- Do not steal the shortcut inside editors that use it (Ctrl+K inserts a link in rich text): skip when `event.defaultPrevented` or the target is inside `[data-own-shortcuts]`.
- Selecting closes the palette first, then navigates or opens the dialog; a destructive action opens the same confirm dialog as its button (`frontend/modals-dialogs.md`).
- A visible button (search icon with `aria-label` and the shortcut hint) opens the palette too; the shortcut is never the only way in.

### Standard — adds

- Record search follows `frontend/search-as-you-type.md`: term in the query key, `signal` aborts superseded requests, 300 ms debounce, 3-character minimum, server-side tenant filter, Arabic folding (`NameKeyV2`) and `LIMIT 5` per type in one request. Set `shouldFilter={false}` on the palette and filter the local groups yourself, so `cmdk` never hides server results that matched on folded Arabic.
- Static items carry `keywords` in both languages and common spellings (`["فاتورة", "فواتير", "invoice", "bill"]`), so an Arabic UI finds "Invoices" typed in English and the reverse.
- Page actions register through a small context while the page is mounted (`useRegisterCommands`) and unregister on unmount; each action declares its `Permission`.
- Recent items store only `{ Type, Id }` per user and tenant (key includes both), at most 10; on open they are resolved through the API, so deleted or no-longer-permitted records disappear. Never store names or phone numbers in `localStorage`.
- The input has `dir="auto"`; results with codes and phone numbers render inside `<bdi>` (`frontend/rtl-i18n.md`).
- Closing without a selection returns focus to the element that had it; after navigation focus goes to the new `<h1>`.

### Advanced — adds

- Nested pages inside the palette (Backspace on an empty input goes back one level), for "Customer → New invoice for this customer".
- Ranking by the user's own usage counts, stored server-side, capped and decayed weekly.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Arabic keyboard layout active, user presses Ctrl+K | Opens: matched on `event.code`; `event.key` (`"ن"`) is ignored |
| Ctrl+K pressed inside the rich text editor | The editor's link dialog opens; the palette does not |
| Staff user types "refund" or "users" | No admin action or route appears; record search returns only their tenant's matches |
| Attacker edits `localStorage` recents to `{ Type: "Order", Id: <other tenant's id> }` | Resolve call answers `404` for it; the item is dropped silently; nothing about it is shown |
| User types `ahmed` fast, then `ahm` arrives after `ahmed` | Only the current term's results render; superseded requests were aborted |
| Search term of 5,000 characters or `%_` | Input capped at 100 characters; a script sending more gets `400 VALIDATION_FAILED` from the endpoint's schema; the server escapes `%` and `_` and binds the value |
| Network fails while typing | Navigation and action groups still work; the records group shows "couldn't search, retry" |
| Data at 100×: 2 million customers, 50,000 orders a month | Server returns 5 per type from indexed search (`backend/data/search.md`); the client renders at most ~30 items; no full list is ever loaded |
| Twice / parallel: Enter pressed twice on "New invoice" | Palette closes on the first select; the dialog opens once |
| Palette open while a realtime update changes the page | Palette state unaffected; actions re-register only on route change |

## Example — Standard, Next.js + cmdk + TanStack Query

```tsx
"use client"

import { Command } from "cmdk"

export function CommandPalette({ NavItems }: { NavItems: PaletteItem[] }) {
  const [Open, SetOpen] = useState(false)
  const [Term, SetTerm] = useState("")
  const Debounced = useDebouncedValue(Term.trim().slice(0, 100), 300)
  const Router = useRouter()
  const Actions = useRegisteredCommands()
  const Records = useQuery({
    queryKey: ["Palette", Debounced],
    queryFn: ({ signal }) => GetJson<PaletteRecord[]>(`/api/search/palette?Q=${encodeURIComponent(Debounced)}`, signal),
    enabled: Open && Debounced.length >= 3,
    placeholderData: keepPreviousData,
  })

  useEffect(() => {
    const OnKey = (Event: KeyboardEvent) => {
      if (Event.defaultPrevented || !(Event.ctrlKey || Event.metaKey) || Event.code !== "KeyK") return
      if ((Event.target as HTMLElement | null)?.closest("[data-own-shortcuts]")) return
      Event.preventDefault()
      SetOpen((Value) => !Value)
    }
    window.addEventListener("keydown", OnKey)
    return () => window.removeEventListener("keydown", OnKey)
  }, [])

  const Go = (Run: () => void) => { SetOpen(false); SetTerm(""); Run() }

  return (
    <Command.Dialog open={Open} onOpenChange={SetOpen} label={Labels.CommandPalette} shouldFilter={false}>
      <Command.Input value={Term} onValueChange={SetTerm} dir="auto" maxLength={100} placeholder={Labels.TypeToSearch} />
      <Command.List>
        <Command.Empty>{Labels.NoResults}</Command.Empty>
        <Command.Group heading={Labels.Pages}>
          {FilterLocal(NavItems, Term).map((Item) => (
            <Command.Item key={Item.Href} value={Item.Href} onSelect={() => Go(() => Router.push(Item.Href))}>{Item.Label}</Command.Item>
          ))}
        </Command.Group>
        <Command.Group heading={Labels.Actions}>
          {FilterLocal(Actions, Term).map((Action) => (
            <Command.Item key={Action.Id} value={Action.Id} onSelect={() => Go(Action.Run)}>{Action.Label}</Command.Item>
          ))}
        </Command.Group>
        {Records.data && (
          <Command.Group heading={Labels.Records}>
            {Records.data.map((Row) => (
              <Command.Item key={`${Row.Type}:${Row.Id}`} value={`${Row.Type}:${Row.Id}`} onSelect={() => Go(() => Router.push(HrefFor(Row.Type, Row.Id)))}>
                {Row.Title} <bdi dir="ltr">{Row.Code}</bdi>
              </Command.Item>
            ))}
          </Command.Group>
        )}
      </Command.List>
    </Command.Dialog>
  )
}
```

`FilterLocal` matches the term against each item's label and keywords after the same digit and letter folding the forms use, so filtering stays in one place while `shouldFilter={false}` keeps `cmdk` from hiding server results. `HrefFor` maps the record type to a route on the client (`/orders/${Id}`), so a URL is never taken from the response. Other stacks: `kbar` and Vue's `vue-command-palette` follow the same three groups.

## Verify

- [ ] `[M]` Switch the OS keyboard to Arabic: Ctrl+K opens the palette.
- [ ] `[M]` Staff session: no admin page or action appears for any term.
- [ ] `[S]` Type `ahmed` quickly with throttling: one search request after the pause, results for `ahmed` only.
- [ ] `[S]` Delete a record that is in recents: it is gone the next time the palette opens.
- [ ] `[S]` `localStorage` holds only types and ids, no names or phones.
- [ ] `[A]` Backspace on an empty input in a nested page returns to the parent list.

## Pitfalls

- **`event.key === "k"`** → dead shortcut for Arabic layouts → `event.code`.
- **Palette builds its own list of routes** → shows pages the user cannot open → reuse the server-filtered config.
- **Actions that execute directly** → a typo deletes data → same confirm as the button.
- **Names cached in recents** → personal data left on shared machines, stale titles → ids resolved through the API.

## Related

`frontend/search-as-you-type.md` · `frontend/navigation-shell.md` · `frontend/modals-dialogs.md` · `frontend/rtl-i18n.md` · `frontend/accessibility.md` · `backend/data/search.md` · `domains/egypt/arabic-text-search.md`
