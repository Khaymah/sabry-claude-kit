# Search as you type

- **Situation:** a search box that shows results while typing: customer or product picker, global search, autocomplete combobox in a form, "the results flicker", "old results replace new ones", "every key sends a request", Arabic names typed with different spellings.
- **Skip when:** a search page submitted with Enter only, or a local list under about 500 items already on the client (filter it in memory with the same normalisation).
- **Decision:** debounce input by 300 ms, start at 3 characters (the server's minimum in `backend/data/search.md`), keep the term in the TanStack Query key so out-of-order responses are dropped and superseded requests abort through `signal`, keep the previous results visible while the next load, and render the box as an ARIA combobox. Matching, Arabic normalisation (the one fold `NameKeyV2`) and ranking happen on the server (`backend/data/search.md`, `domains/egypt/arabic-text-search.md`). The project's search component, debounce value and result limit win over the defaults below; the server-side tenant filter, length cap and parameterised query stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Debounced box, results list, cancelled stale requests |
| Standard | Combobox with keyboard and screen reader, recent searches, URL sync on search pages |
| Advanced | Global multi-entity search, highlighting, typo tolerance, analytics |

## Rules

### Minimum — always, never cut

- Debounce 300 ms after the last keystroke; never a request per key. Trim, and do not query under 3 characters, the server's minimum (fewer only for numeric codes such as order numbers when the project's server allows it).
- The term is part of the query key; `queryFn` passes `signal` to `fetch` so a superseded request aborts; a late response for an old term never renders (`data-fetching.md`).
- The server caps the term (default 100 characters, truncated after the fold), the result limit (default 10 for pickers, 50 for pages), filters by tenant and scope, and binds the term as a parameter (`ILIKE $1` with `%`/`_` escaped, or full-text / trigram), never string-built SQL (`security/injection.md`).
- Highlight matches by splitting the text into React nodes; never build HTML strings for `dangerouslySetInnerHTML`.
- Show distinct states: idle (hint or recent searches), loading (inline spinner after 200 ms), no results for "X", error with retry (`four-states.md`).

### Standard — adds

- Keep previous results while loading the next term (`placeholderData` that returns the previous data only when the previous key has the same scope prefix, as in `data-fetching.md`) with a subtle loading marker, so the list does not flash empty and never shows another company's hits.
- Combobox pattern: `role="combobox"` with `aria-expanded`, `aria-controls`, `aria-activedescendant`; options `role="option"` with `aria-selected`; Up/Down move, Enter picks, Escape closes; result count announced politely (`accessibility.md`).
- Ignore keystrokes during IME composition (`isComposing`) and search on `compositionend`.
- Send the raw text; the server folds it with `NameKeyV2` (alef forms, ta marbuta, ya, diacritics, Arabic-Indic digits), the same function as the stored column, so `احمد` finds `أحمد` and `٠١٠` finds `010`.
- On search pages, sync the term to the URL with `router.replace` (not `push`) after the debounce, so the link is shareable and Back leaves the page.
- `staleTime` 30 s for search results so retyping a term does not refetch; `gcTime` bounds memory.
- Picker in a form stores the chosen entity's id, not the label; re-validates the id on the server at submit.

### Advanced — adds

- Global search returns grouped results per entity, each group permission-checked on the server; hidden entities are not counted.
- Recent searches are per user and stored on the server (terms can hold phones or names, which never go to `localStorage`, `client-state.md`); cleared on logout.
- Log search terms for analytics without the user id where they may contain personal data (phones, national ids).

## Edge cases

| Case | Expected behaviour |
|---|---|
| User types `ahmed` fast: 5 keystrokes in 400 ms | One request for `ahmed` after 300 ms of quiet; none for `a`, `ah`, `ahm`, `ahme` |
| Response for `ah` arrives after the response for `ahmed` | `ah` request was aborted or its key is no longer current; the list shows `ahmed` results only |
| Term `%`, `_`, `'; DROP TABLE` or 5,000 characters | Wildcards escaped and matched literally, value bound as a parameter; the server folds and truncates the term to 100 characters, so 5,000 characters cost no more than 100; the client caps the input at 100 too |
| Attacker searches for a customer name that exists in another tenant | Server filters by session tenant; zero results, no count or hint of the other tenant |
| Customer name `<img src=x onerror=alert(1)>` in results with highlighting | Rendered as text segments; no script runs |
| `أحمد` stored, user types `احمد` or `احمد ` with a trailing space | Found: server normalises both sides; client trims |
| Arabic-Indic digits `٠١٠١٢٣` typed in a phone search | Folded to `010123` on the server (digits-only phone column, `backend/data/search.md`); matches |
| Network error mid-typing | Previous results stay with an inline "couldn't update results, retry"; typing continues to work |
| Data at 100×: 2 million customers per tenant, 50 searches/s at peak | Trigram GIN index on the `NameKeyV2` column with the tenant filter, 3-character minimum, `LIMIT 10`, p95 under 300 ms or move to an external engine; client sends at most one request per 300 ms per user |
| Twice / parallel: user presses Enter while a search is loading, or picks an option twice | Enter is ignored while the shown list belongs to an older term (debounce pending or placeholder data); one selection is applied; picking clears the box so a double pick finds nothing |
| User clears the box | Pending request aborted; idle state shows, not the last results or "no results" |

## Example — Standard, Next.js + TanStack Query

```tsx
export function useDebounced<T>(Value: T, Ms = 300) {
  const [Debounced, SetDebounced] = useState(Value)
  useEffect(() => {
    const Timer = setTimeout(() => SetDebounced(Value), Ms)
    return () => clearTimeout(Timer)
  }, [Value, Ms])
  return Debounced
}

export function CustomerPicker({ OnPick }: { OnPick: (Customer: CustomerHit) => void }) {
  const Scope = useScope()
  const [Input, SetInput] = useState("")
  const [Active, SetActive] = useState(0)
  const Term = useDebounced(Input.trim().slice(0, 100))
  const Query = useQuery({
    queryKey: [...CustomerKeys.All(Scope), "Search", Term],
    queryFn: ({ signal }) => GetJson<CustomerHit[]>(`/api/customers/search?Q=${encodeURIComponent(Term)}&Limit=10`, signal),
    enabled: Term.length >= 3,
    placeholderData: (Previous, PreviousQuery) => PreviousQuery?.queryKey.slice(0, 3).join() === CustomerKeys.All(Scope).slice(0, 3).join() ? Previous : undefined,
    staleTime: 30_000,
  })
  const Hits = Term.length >= 3 ? Query.data ?? [] : []
  const Current = Term === Input.trim().slice(0, 100) && !Query.isPlaceholderData
  const Pick = (Hit?: CustomerHit) => { if (Hit) { OnPick(Hit); SetInput("") } }

  return (
    <div>
      <input
        role="combobox" aria-expanded={Hits.length > 0} aria-controls="CustomerResults" aria-autocomplete="list"
        aria-activedescendant={Hits[Active] ? `Customer-${Hits[Active].Id}` : undefined}
        value={Input} maxLength={100}
        onChange={(E) => { SetInput(E.target.value); SetActive(0) }}
        onKeyDown={(E) => {
          if (E.nativeEvent.isComposing) return
          if (E.key === "ArrowDown") SetActive((A) => Math.max(0, Math.min(A + 1, Hits.length - 1)))
          if (E.key === "ArrowUp") SetActive((A) => Math.max(A - 1, 0))
          if (E.key === "Enter") { E.preventDefault(); if (Current) Pick(Hits[Active]) }
          if (E.key === "Escape") SetInput("")
        }}
      />
      <ul id="CustomerResults" role="listbox" aria-busy={Query.isFetching}>
        {Hits.map((H, I) => (
          <li key={H.Id} id={`Customer-${H.Id}`} role="option" aria-selected={I === Active} onMouseDown={(E) => { E.preventDefault(); Pick(H) }}>
            <Highlight Text={H.Name} Term={Term} /> <bdi>{H.Phone}</bdi>
          </li>
        ))}
      </ul>
      <p aria-live="polite" className="sr-only">{Term.length >= 3 && !Query.isFetching ? T("ResultsCount", { N: Hits.length }) : ""}</p>
    </div>
  )
}

function Highlight({ Text, Term }: { Text: string; Term: string }) {
  const At = Text.toLowerCase().indexOf(Term.toLowerCase())
  if (!Term || At === -1) return <>{Text}</>
  return <>{Text.slice(0, At)}<mark>{Text.slice(At, At + Term.length)}</mark>{Text.slice(At + Term.length)}</>
}
```

`Highlight` marks exact substrings only; when the server matched through normalisation it returns match ranges, and the client marks those. Other stacks: Headless UI, Radix or React Aria comboboxes provide the ARIA and keyboard parts; keep the debounce, key and server rules.

## Verify

- [ ] `[M]` Type a 6-letter term quickly: one request in the network tab.
- [ ] `[M]` Throttle to Slow 3G, type `ah` then `ahmed`: the list ends on `ahmed` results.
- [ ] `[M]` Search `%` and a 5,000-character term: `%` matches literally; the long term is truncated to 100 and answers as fast as a short one.
- [ ] `[S]` Keyboard only: Down, Enter picks the second result (the first is active by default); screen reader announces the count.
- [ ] `[S]` `احمد` finds `أحمد`; `٠١٠` finds phones starting `010`.
- [ ] `[A]` Global search as a user without `Invoices.View`: no invoice group and no count.

## Pitfalls

- **Request per keystroke** → API load and flicker → debounce.
- **Term not in the query key** → stale results overwrite new ones → key per term.
- **`ILIKE '%' || term || '%'` built as a string** → injection, and no index use → parameter plus trigram index.
- **Highlight with `dangerouslySetInnerHTML`** → XSS from stored names → React nodes.
- **Normalising Arabic only in the browser** → index and stored data disagree → normalise on the server.

## Related

`backend/data/search.md` · `domains/egypt/arabic-text-search.md` · `frontend/data-fetching.md` · `frontend/accessibility.md` · `frontend/four-states.md` · `security/injection.md`
