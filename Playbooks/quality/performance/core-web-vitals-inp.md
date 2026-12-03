# INP: slow clicks and typing

- **Situation:** Search Console or field data says "INP needs improvement", a button feels dead for half a second, the dropdown opens late on cheap Android phones, "Lighthouse is green but users say it lags", finding which interaction is slow, long tasks, Long Animation Frames.
- **Skip when:** the general web-performance plan, vitals collection and budgets (`frontend/web-performance.md` owns the `/api/vitals` endpoint and its limits); re-renders found in the React profiler (`quality/performance/react-render-performance.md`); a slow server response behind the click (that is not INP: the next paint after the click shows a spinner).
- **Decision:** INP is diagnosed from field data with attribution, never from Lighthouse (which has no real interactions): collect `onINP` from `web-vitals/attribution` with the target selector, interaction type and the three phases (input delay, processing, presentation delay), group by route pattern and selector, fix the worst p75 interactions by giving visual feedback first and yielding before heavy work. Targets are Google's thresholds (good ≤ 200 ms, poor > 500 ms, at p75) when the project has none; no personal data in beacons is absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Lab check: Chrome Performance panel with 4× CPU throttling on the main interactions; no task over 200 ms on click or keypress |
| Standard | Field INP with attribution, top 5 slow interactions per release fixed or explained |
| Advanced | Long Animation Frame script attribution, per-route INP alerts, third-party script cost per interaction |

## Rules

### Minimum — always, never cut

- Every click handler paints feedback first (pressed state, spinner, optimistic row) and defers the rest: `await YieldToMain()` after the state update, before the heavy work.
- No synchronous work over 50 ms in an event handler: big filters, sorts, JSON parsing, chart recalculation go into `startTransition`, chunks with yields, or a Web Worker.
- No layout thrash in handlers: read all layout values (`getBoundingClientRect`, `offsetHeight`) first, then write styles; never alternate in a loop.
- Keep the DOM small: lists past about 100 rows virtualised; long static pages use `content-visibility: auto` on off-screen sections.
- `input` and `keydown` handlers never call the API per keystroke without a debounce (`frontend/search-as-you-type.md`).

### Standard — adds

- Collect INP with attribution (`onINP` from `web-vitals/attribution`) and send `{ Name, Value, Route, Selector, Type, InputDelay, Processing, Presentation }` to the existing vitals endpoint, sampled (default 10%); `Route` is the route pattern; `Selector` is truncated to 100 characters with digit runs replaced (`#row-8812` → `#row-N`).
- Read the phase that dominates: long input delay → something else was running (hydration, a timer, third-party script); long processing → our handler; long presentation delay → a big render or layout after the handler.
- The slow-interaction report groups by `Route` + `Selector` and shows p75 and count; the top 5 by count × excess over 200 ms are the release's INP work.
- Third-party scripts that run on interaction (analytics click listeners, session replay) are measured in the same report; one that adds over 50 ms is deferred or removed (`quality/performance/third-party-scripts.md`).
- Timers and polling never run heavy work on the main thread at a fixed interval during user input; they pause while the tab is hidden.

### Advanced — adds

- Long Animation Frames (`longAnimationFrameEntries` in the attribution, Chromium) name the script URL behind a slow frame; frames over 150 ms are grouped by script origin.
- Per-route field INP p75 on a dashboard with an alert when a release worsens it by 20% (`frontend/web-performance.md` Advanced).
- Heavy calculations shared by several screens move to a Worker with a typed message protocol.

## Edge cases

| Case | Expected behaviour |
|---|---|
| "Add to cart" on a product list recalculates totals, promotions and stock badges synchronously (300 ms) | The button shows pressed and the line count updates, then `YieldToMain()`, then the recalculation in a transition; INP of the click falls under 200 ms |
| First click on the page during hydration | Long input delay; fixed by reducing hydration cost (smaller client islands, `quality/performance/hydration-cost.md`), not by changing the handler |
| Selecting "All branches" re-renders a 3,000-cell pivot table | Transition with the old table shown dimmed; the select closes immediately; the table renders in chunks or is virtualised |
| Attacker or a buggy client posts 1 MB beacons or fake INP values of 10⁹ ms | The vitals endpoint takes `text/plain` up to 4 KB, checks names against an enum and values within 0–60,000 ms, rate-limits per IP, and stores no raw URL, user agent string or selector with ids |
| Selector contains a customer id (`#customer-0100123456`) or Arabic name text | Client replaces digit runs and drops attribute values before sending; the server re-applies the same rule before storing |
| A browser without Event Timing `interactionId` support (Safari, older Firefox) | No INP beacon from it; decisions use Chromium field data plus lab traces on an iPhone; never a polyfilled guess |
| Data at 100×: 1M page views a day, 10% sampled | ~100k INP rows a day, rolled up hourly by `(Route, Selector, Type)` with p75 and count; raw rows kept 7 days |
| Twice / parallel: user double-taps "Save" while the first save is processing | Button disabled on the first tap's feedback paint; the second tap is a cheap no-op handler, not a second heavy run (and the request carries an idempotency key) |
| Long task from a chat widget at the moment of the click | Input delay attributed to the widget's script in LoAF; the widget loads on idle or on demand |
| Old Chrome without `scheduler.yield` | `YieldToMain` falls back to `setTimeout(0)`; feature-detected, never a crash |

## Example — Standard, React + web-vitals

```ts
import { onINP } from "web-vitals/attribution"

export function YieldToMain(): Promise<void> {
  const S = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler
  if (S?.yield) return S.yield()
  return new Promise((Resolve) => setTimeout(Resolve, 0))
}

const CleanSelector = (S: string | undefined) => (S ?? "").replace(/\[[^\]]*\]/g, "").replace(/\d+/g, "N").slice(0, 100)

export function StartInpReporting(Route: string, Release: string) {
  if (Math.random() > 0.1) return
  onINP((Metric) => {
    const A = Metric.attribution
    navigator.sendBeacon("/api/vitals", JSON.stringify({
      Name: "INP", Value: Math.round(Metric.value), Route, Release,
      Selector: CleanSelector(A.interactionTarget), Type: A.interactionType,
      InputDelay: Math.round(A.inputDelay), Processing: Math.round(A.processingDuration), Presentation: Math.round(A.presentationDelay),
    }))
  })
}

export function AddToCartButton({ ProductId }: { ProductId: string }) {
  const [Pending, SetPending] = useState(false)
  const [, StartTransition] = useTransition()
  const OnClick = async () => {
    if (Pending) return
    SetPending(true)
    Cart.AddLine(ProductId)
    await YieldToMain()
    StartTransition(() => Cart.RecalculatePromotions())
    SetPending(false)
  }
  return <button onClick={OnClick} disabled={Pending} aria-busy={Pending}>أضف للسلة</button>
}
```

`StartInpReporting` is called once from the client root with the route pattern from the server layout. The decision to sample is taken once per page view, so sampled sessions send every metric they have. The vitals endpoint's validation and storage rules are in `frontend/web-performance.md`; its `WebVitals` component then skips `INP`, so each interaction is reported once. Field names checked against `web-vitals` 6.2 (`interactionTarget`, `interactionType`, `inputDelay`, `processingDuration`, `presentationDelay`, `longAnimationFrameEntries`); v3 used other names.

Other stacks: Vue and Svelte use the same `web-vitals/attribution` call; in React Native, INP does not exist: measure JS thread frame drops instead (`quality/performance/mobile-app-performance.md`).

## Verify

- [ ] `[M]` Chrome Performance panel, 4× CPU throttle, record the five main clicks: no task over 200 ms between the input and the next paint.
- [ ] `[M]` Each main button shows its pressed or busy state in the first frame after the click.
- [ ] `[S]` Stored INP rows contain route patterns and cleaned selectors only (no digits from ids, no query strings).
- [ ] `[S]` The slow-interaction report lists the top 5 `(Route, Selector)` pairs by p75 for the current release.
- [ ] `[A]` LoAF script attribution names the third-party origins behind frames over 150 ms.

## Pitfalls

- **Judging INP by Lighthouse** → lab has no real interaction → field attribution plus throttled lab traces.
- **`await` on a network call before any visual feedback** → user taps again → paint feedback first.
- **Memoising the handler** → handler identity was never the cost → split and yield the work.
- **Selector with ids sent to analytics** → personal data in a third-party store → clean before sending.

## Related

`frontend/web-performance.md` · `quality/performance/react-render-performance.md` · `quality/performance/frontend-bundle-size.md` · `frontend/search-as-you-type.md` · `frontend/tables-large-data.md` · `frontend/seo-technical.md`
