# Cookie consent banner

- **Situation:** "add a cookie banner", consent before the Facebook pixel, Google Analytics or Clarity, "Accept all" and "Reject" buttons, a settings link to change the choice later, EU visitors, Egypt's data protection law, "the banner covers the Buy button on mobile", "the pixel fires before anyone clicks", "after Reject the tracking cookies are still there".
- **Skip when:** the site sets only strictly necessary cookies (session, language, cart, CSRF) and loads no analytics or marketing tags: no banner is needed; say so in the privacy notice. What may load after consent and how: `quality/performance/third-party-scripts.md`; the client event queue: `frontend/analytics-tracking-client.md`; consent records, notice versions and legal values: `security/privacy-law-egypt.md` and `security/personal-data.md`.
- **Decision:** a non-blocking bottom banner offers "Accept all", "Reject non-essential" (same size and style) and "Customize" (per category: analytics, marketing; necessary always on); nothing in a non-essential category is requested before the choice; the choice is saved by a server action that appends `Consents` rows (purpose, granted, notice version, channel) and sets a signed, JS-readable `Consent` cookie with the notice version, so cached pages can gate scripts without a server render; a "Cookie settings" link in the footer reopens it, and a withdrawal reloads the page. Category names, the cookie name and the 180-day lifetime are defaults when the project has none; legal wording and lifetimes are the lawyer's (dated `LegalRules` rows); "nothing before consent" and append-only evidence are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any analytics or marketing tag on a site with Egyptian or EU visitors |
| Standard | Several tags, per-category choices, signed-in users whose consent follows them |
| Advanced | Several tenants with their own notices, consent evidence exports, regional rules |

## Rules

### Minimum — always, never cut

- No analytics or marketing script, pixel, iframe or first-party event leaves the browser before the matching category is granted; `Track` returns early and `ThirdPartyScripts` renders nothing for that category (`frontend/analytics-tracking-client.md`).
- Rejecting is as easy as accepting: same placement, size and style, one click; no pre-ticked categories; closing the banner with Escape or ✕ means "reject non-essential".
- The choice is evidence only when stored server-side: an append-only `Consents` row per changed purpose with the exact `NoticeVersion`, channel and time (`security/privacy-law-egypt.md`). A cookie alone proves nothing.
- The `Consent` cookie holds no personal data: notice version, a random `SubjectId`, the two booleans and a timestamp, HMAC-signed by the server (`security/cookie-security.md`). It is not `HttpOnly` because cached pages read it in the browser; the server verifies the signature whenever it relies on it.
- Checkout, payment, login and account-security pages render no third-party tag whatever the choice (`quality/performance/third-party-scripts.md`).

### Standard — adds

- The banner is a fixed bottom region (`<section aria-label>`), not a modal: it does not trap focus or steal it on load, sits after the skip link in the tab order, and covers at most 40% of a phone screen; the page stays usable and crawlable behind it.
- "Customize" opens a dialog (`frontend/modals-dialogs.md`) with one labelled switch per category, a one-line purpose each, and the list of vendors from the third-party registry.
- A new `NoticeVersion` (from `LegalRules`) makes old cookies count as no answer, so the banner shows again; the old consent rows stay.
- For a signed-in user the `SubjectId` is the user id and the latest consent rows load on sign-in on any device; an anonymous `SubjectId` is linked to the user on sign-in only if the notice says so (lawyer's call).
- Withdrawal: write the rows, delete our first-party analytics cookies by name and path (for example `_ga`, `_ga_*`, `_fbp`, `_clck`), then reload, because scripts already in memory cannot be unloaded. Third-party cookies on other domains are the vendor's; the notice says so.
- The `Sec-GPC: 1` header (Global Privacy Control) is treated as "reject marketing" until the user chooses otherwise; confirm with the owner's lawyer.
- Arabic copy in plain words, with the policy link; buttons are text, not icons; touch targets at least 44 px (`frontend/touch-mobile-web.md`).

### Advanced — adds

- Per-tenant notice text and categories from `TenantSettings`, each with its own `NoticeVersion`.
- A consent report per tenant (counts by version and choice) from the rows, never from analytics data.

## Edge cases

| Case | Expected behaviour |
|---|---|
| First visit, no answer yet, visitor scrolls and clicks around | No `/events` call, no pixel or GA request in the network panel; necessary cookies only |
| Visitor presses Escape on the banner | Saved as "reject non-essential"; banner gone; nothing loads |
| Visitor accepts analytics only | `SetAnalyticsConsent(true)`; analytics scripts render; marketing stays absent; one `Consents` row per changed purpose |
| Visitor withdraws marketing from the footer link | Rows written; `_fbp` deleted; page reloads; the pixel is not requested again |
| Privacy notice updated to a new version | Old cookie's `V` differs → banner shows again; old rows kept as history |
| Attacker forges `Consent` with `Marketing: true` for another visitor | Impossible across browsers (the cookie is per browser); a forged value in one's own browser only changes one's own tracking; server-side uses (server events, reports) verify the HMAC and read the rows, so a forged cookie counts as no answer and its `SubjectId` (another user's id) is never written to |
| Bot posts 10,000 consent choices per minute | Server action rate-limited per IP (default 20/min, `RATE_LIMITED`); rows written only when the choice changes from the cookie |
| Data at 100×: 1M visits/day on a statically cached site | Banner and gating run in the browser from the cookie; pages stay cached; the action writes at most two small rows per actual change, indexed by `(TenantId, SubjectId, Purpose, Id DESC)` |
| Twice / parallel: "Accept all" double-tapped | Button disabled while saving; the second call would find the same choice in the cookie and write no rows |
| Twice / parallel: choice changed in two tabs | Last write wins for the cookie; both choices are rows with their times; the next page load uses the latest cookie |

## Example — Standard, Next.js server action and banner

```ts
"use server"

const Choice = z.object({ Analytics: z.boolean(), Marketing: z.boolean() })

export async function SaveConsent(Input: unknown): Promise<{ Ok: boolean; Code?: string }> {
  const Parsed = Choice.safeParse(Input)
  if (!Parsed.success) return { Ok: false, Code: "VALIDATION_FAILED" }
  if (!(await TakeRateLimit(`consent:${(await headers()).get("x-real-ip") ?? "unknown"}`, 20))) return { Ok: false, Code: "RATE_LIMITED" }
  const Version = await NoticeVersion()
  const Secret = GetSecret("Consent.CookieSecret")
  const Jar = await cookies()
  const Previous = ReadConsentCookie(Jar.get("Consent")?.value, Version, Secret)
  const SubjectId = (await CurrentUserId()) ?? Previous?.SubjectId ?? crypto.randomUUID()
  const TenantId = await CurrentTenantId()
  const Rows = (["Analytics", "Marketing"] as const)
    .filter((Purpose) => !Previous || Previous[Purpose] !== Parsed.data[Purpose])
    .map((Purpose) => ({ TenantId, SubjectId, Purpose, Granted: Parsed.data[Purpose], NoticeVersion: Version, Channel: "WebBanner" }))
  if (Rows.length) await InsertConsentRows(Rows)
  const Body = Buffer.from(JSON.stringify({ V: Version, SubjectId, ...Parsed.data, At: Date.now() })).toString("base64url")
  const Signature = createHmac("sha256", Secret).update(Body).digest("base64url")
  Jar.set("Consent", `${Body}.${Signature}`, { path: "/", maxAge: 60 * 60 * 24 * 180, sameSite: "lax", secure: true, httpOnly: false })
  return { Ok: true }
}
```

```tsx
"use client"

export function ConsentBanner({ OnSaved, OnCustomize }: { OnSaved: (C: { Analytics: boolean; Marketing: boolean }) => void; OnCustomize: () => void }) {
  const [Busy, SetBusy] = useState(false)
  const [Failed, SetFailed] = useState(false)
  const Choose = async (Analytics: boolean, Marketing: boolean) => {
    if (Busy) return
    SetBusy(true)
    const Result = await SaveConsent({ Analytics, Marketing }).catch(() => ({ Ok: false }))
    SetBusy(false)
    if (!Result.Ok) return SetFailed(true)
    SetAnalyticsConsent(Analytics)
    OnSaved({ Analytics, Marketing })
  }
  return (
    <section aria-label={Labels.Region} onKeyDown={(E) => E.key === "Escape" && Choose(false, false)} className="fixed inset-x-0 bottom-0 z-40 max-h-[40dvh] overflow-auto border-t bg-surface p-4 text-body">
      <p>{Labels.Text} <a href={Labels.PolicyHref}>{Labels.Policy}</a></p>
      {Failed && <p role="alert">{Labels.Failed}</p>}
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" disabled={Busy} onClick={() => Choose(true, true)} className="min-h-11 rounded-md border px-4">{Labels.AcceptAll}</button>
        <button type="button" disabled={Busy} onClick={() => Choose(false, false)} className="min-h-11 rounded-md border px-4">{Labels.RejectAll}</button>
        <button type="button" disabled={Busy} onClick={OnCustomize} className="min-h-11 px-4 underline">{Labels.Customize}</button>
      </div>
    </section>
  )
}
```

`ReadConsentCookie` splits off the signature, decodes the body, parses it with a Zod schema and returns `null` for another notice version, a malformed value or one over 600 characters; given the secret (server only) it also checks the HMAC with `timingSafeEqual` after a length check and returns `null` on a mismatch, so a hand-made cookie can never choose the `SubjectId` that rows are written for. The browser copy reads without the secret and only gates scripts. A client `ConsentProvider` holds the current choice (from the cookie on load, then from `OnSaved`) and renders `ThirdPartyScripts` with it; the footer link reopens the dialog, and a withdrawal deletes the first-party analytics cookies and calls `location.reload()`. `TakeRateLimit`, `NoticeVersion` (latest confirmed `LegalRules` row) and `InsertConsentRows` are the project's helpers. Typechecked with Next 15.5, React 19 and TypeScript 5.9. Other stacks: a hosted consent tool (CookieYes, Cookiebot) is acceptable when it blocks tags before consent and exports evidence; keep the registry as the source of which tags exist.

## Verify

- [ ] `[M]` Fresh profile, no answer: Playwright network assertion finds no request to analytics or marketing hosts and no `/events`.
- [ ] `[M]` "Reject" and "Accept" are the same size and both reachable by keyboard; Escape rejects.
- [ ] `[M]` Each choice writes `Consents` rows with the current notice version (database check).
- [ ] `[S]` Withdraw marketing: `_fbp` is gone after the reload and the pixel host is never requested.
- [ ] `[S]` Bump the notice version: the banner returns for an old cookie.
- [ ] `[A]` A tenant's consent report counts match its rows.

## Pitfalls

- **Loading the tag manager first and "configuring" consent inside it** → requests already sent → nothing loads before the choice.
- **A smaller grey "Reject" link** → not a free choice → equal buttons.
- **Consent only in the cookie** → no evidence of what was shown → append-only rows with the notice version.
- **Banner as a modal that blocks the page** → hurts conversion and screen-reader users → non-blocking region.

## Related

`quality/performance/third-party-scripts.md` · `frontend/analytics-tracking-client.md` · `security/privacy-law-egypt.md` · `security/personal-data.md` · `security/cookie-security.md` · `frontend/modals-dialogs.md` · `frontend/landing-pages.md`
