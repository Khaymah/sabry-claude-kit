# Onboarding tours and checklists

- **Situation:** first-run guidance in the web app: a "getting started" checklist, a product tour with tooltips pointing at buttons, "what's new" highlights after a release, sample data, "the tour shows every time I log in", "the tour points at a button I cannot see", "the tooltip is off the screen in Arabic", "users skip the tour and never set up". Tenant setup data and steps on the server: `domains/saas/tenant-onboarding.md`.
- **Skip when:** the app is a back-office tool for a few trained staff, or a single-purpose screen that explains itself.
- **Decision:** guide with a checklist of real tasks whose completion the server derives from real data (first product created, first invoice sent), plus helpful empty states; a tooltip tour is optional, at most 5 steps, started once or on request, never blocking the page. Seen, dismissed and completed state is stored per user and tour version on the server (a user preference), never only in `localStorage`. Steps whose target is missing or not permitted are skipped. The project's tour library, copy and step names win over the defaults below; permission filtering of steps and server-derived completion stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Good empty states and one "Getting started" checklist |
| Standard | Optional tour, cross-device seen state, sample data, mobile layout |
| Advanced | Per-role tours, "what's new" per release, measured activation funnel |

## Rules

### Minimum — always, never cut

- Checklist items complete from server data (`GET /me/onboarding` returns each item's `Done` derived from the tenant's records); the client never marks a step done by itself, so clearing the browser does not undo progress and clicking does not fake it.
- Empty states carry the first action ("No products yet" with "Add product" and "Import from Excel") (`frontend/four-states.md`); they are the main guidance, the tour only points to them.
- A tour never blocks: every step has Next, Back and Skip; Escape closes; the page behind stays usable unless the step explicitly waits for the user to click the target.
- Steps and checklist items are filtered by the user's permissions; a cashier never sees "Invite your team".
- Copy comes from the message catalog; content from a CMS or announcement feed is rendered as text or sanitised Markdown (`security/xss-user-content.md`).

### Standard — adds

- State per user is one preference key per tour (`Tour.Main: { Version: 2, Status: "Dismissed" }`, `backend/workflows/user-preferences-settings.md`), so saving one tour never overwrites another; dismissing on the laptop stops it on the phone.
- Auto-start at most once per tour version, after the first meaningful page has loaded; a "Take the tour" entry in the help menu restarts it any time.
- Targets are marked with stable attributes (`data-tour="CreateInvoice"`), never CSS classes or text; a step whose target is not in the DOM within 1 s is skipped.
- Tooltips are non-modal dialogs (`role="dialog"`, labelled by the step title): focus moves into the tooltip, Escape closes it and returns focus to where it was; arrows and Tab move inside it.
- Placement uses start and end and is flipped for `dir="rtl"` (positioning libraries take physical `left`/`right`); a step never renders off-screen and moves to a bottom sheet under 640 px width.
- Respect `prefers-reduced-motion`: no animated spotlight or scrolling transitions.
- Sample data is created by the server with `IsSample = true` and removed by one "Remove sample data" action; the checklist does not count sample rows as done.

### Advanced — adds

- Per-role tours (owner, accountant, cashier) chosen from the session's permissions.
- "What's new" shows only steps added since the user's stored version, once.
- Activation events (checklist item done, tour completed or skipped at step N) go to analytics with ids only, no names or phones.

## Edge cases

| Case | Expected behaviour |
|---|---|
| User dismisses the tour on the laptop, logs in on the phone | No tour; the preference says `Dismissed` for this version |
| Release adds 2 steps to the tour (Version 2 → 3) | Only the 2 new steps show, once, as "What's new"; dismissed users are not shown the whole tour again |
| Step points at "Invite team", which the cashier cannot see | Step filtered out by permission before the tour starts; the step count reflects it |
| Target element is lazy-loaded or behind a feature flag and absent | Step skipped after 1 s; the tour continues; no tooltip floating at 0,0 |
| User clicks "mark done" on "Add your first product" through devtools | No such call exists; `Done` comes from the server's check for a non-sample product |
| Arabic page, tooltip set to `right` placement | Flipped to the start side; stays on screen; arrow points at the target |
| Phone, 360 px wide | Steps shown as a bottom sheet with the target scrolled into view; no clipped popover |
| Keyboard-only user | Focus moves into each step, Escape closes and returns focus, all buttons reachable by Tab |
| Twice / parallel: the tour auto-starts in two tabs at once | Both may show; finishing or dismissing in one writes the preference (idempotent per key) and the other closes on the next focus refetch |
| Data at 100×: 50k tenants, checklist of 8 items | `GET /me/onboarding` uses one query with `EXISTS` per item on indexed `(TenantId, …)` columns and is cached per tenant for a minute; never 8 requests per page view |
| Attacker edits the stored preference to a huge or invalid object | The preference schema rejects it (`400 VALIDATION_FAILED`, at most 4 KB); the tour falls back to "not seen" |

## Example — Standard, Next.js + TanStack Query

```tsx
"use client"

import { useEffect, useMemo, useState } from "react"

type TStep = { Id: string; Target: string; Permission?: string; Title: string; Body: string }

export function useTour(Tour: { Id: string; Version: number; Steps: TStep[] }, Seen: TTourState | undefined, Can: (P: string) => boolean) {
  const Eligible = useMemo(() => Tour.Steps.filter((S) => !S.Permission || Can(S.Permission)), [Tour.Steps, Can])
  const ShouldStart = !Seen || Seen.Version < Tour.Version
  const [Index, SetIndex] = useState<number | null>(ShouldStart ? 0 : null)
  const Step = Index === null ? null : Eligible[Index] ?? null
  const SaveState = useSavePreference(`Tour.${Tour.Id}`)

  useEffect(() => {
    if (!Step) return
    const Timer = setTimeout(() => {
      if (!document.querySelector(`[data-tour="${CSS.escape(Step.Target)}"]`)) SetIndex((I) => (I === null ? null : I + 1))
    }, 1000)
    return () => clearTimeout(Timer)
  }, [Step])

  const Finish = (Status: "Completed" | "Dismissed") => {
    SetIndex(null)
    SaveState.mutate({ Version: Tour.Version, Status })
  }
  useEffect(() => {
    if (Index !== null && Index >= Eligible.length) Finish("Completed")
  }, [Index, Eligible.length])

  return { Step, Next: () => SetIndex((I) => (I === null ? null : I + 1)), Back: () => SetIndex((I) => (I ? I - 1 : 0)), Skip: () => Finish("Dismissed") }
}
```

The hook is mounted only after the preferences query has loaded (`Seen` undefined must mean "never seen", not "still loading", or a dismissed tour flashes on every login). The tooltip component renders `Step` as a labelled non-modal dialog anchored to the `data-tour` element, with placement flipped by `dir`. "What's new" passes only steps added after `Seen.Version`. Other stacks: driver.js, Shepherd or react-joyride work behind the same hook if their state is fed from the server preference.

## Verify

- [ ] `[M]` Clearing site data does not restart a dismissed tour or undo checklist progress.
- [ ] `[M]` A cashier's tour and checklist contain no admin-only steps.
- [ ] `[S]` Removing a target element skips its step without a floating tooltip.
- [ ] `[S]` Arabic layout keeps every tooltip on screen; the phone shows bottom sheets.
- [ ] `[S]` The whole tour works with the keyboard and focus returns after Escape.
- [ ] `[A]` A new tour version shows only the new steps.

## Pitfalls

- **Seen state in `localStorage` only** → the tour reappears on every device and after clearing → server preference.
- **Long mandatory modal tour** → users skip and remember nothing → checklist plus empty states.
- **Targets by CSS class** → a style refactor breaks the tour silently → `data-tour` attributes.
- **Client-marked checklist** → progress faked or lost → server-derived `Done`.
- **Physical `right` placement in Arabic** → tooltips off-screen → flip by `dir`.

## Related

`domains/saas/tenant-onboarding.md` · `frontend/four-states.md` · `frontend/accessibility.md` · `frontend/permission-aware-ui.md` · `backend/workflows/user-preferences-settings.md` · `frontend/rtl-i18n.md`
