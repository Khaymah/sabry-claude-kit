# Third-party scripts

- **Situation:** marketing asks to add a Facebook/TikTok pixel, Google Tag Manager, Hotjar or Clarity, a chat widget (Intercom, Crisp, WhatsApp button), a reviews or map embed; "the site got slow after the pixel", a tag manager nobody controls, scripts on the checkout page, cookie consent.
- **Skip when:** our own code split and budgets (`quality/performance/frontend-bundle-size.md`); the payment gateway's own iframe or redirect (`frontend/payment-return-ui.md`, `domains/payments-egypt/` playbooks), which is required, not optional; a server-side integration with no browser script.
- **Decision:** every third-party script is an entry in one registry in the repo (name, owner, purpose, consent category, pages, loading strategy, measured cost), loads only after the consent its category needs, with `lazyOnload` or on user action (facade) by default and never before our content, is allowed by the CSP host by host, and never runs on checkout, payment, login or account-security pages; events sent to it carry no personal data. Strategies and limits are defaults when the project has none; no personal data to third parties without the owner's legal basis and no scripts on payment pages are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One or two tags: registry, `lazyOnload`, no scripts on payment and login pages, no personal data in events |
| Standard | Marketing tags, consent banner, chat widget: consent gating, facades, CSP allowlist, cost measured per script |
| Advanced | Tag manager used by non-developers, many markets, card data near the page: tag-manager governance, script change detection, server-side event forwarding |

## Rules

### Minimum — always, never cut

- One registry file lists every external script; a script not in the registry is not loaded. Adding one is a pull request reviewed like a dependency (`security/dependency-supply-chain.md`).
- No third-party script on checkout, payment, login, password, OTP or profile-security routes; the layout for those routes renders without the tags. Card and wallet pages carry only the gateway's own code.
- Events never include phone, email, name, national id, address, order notes or free text; use our order id and amounts. Any hashed matching (pixel "advanced matching") needs the owner's written decision and a matching privacy-policy line.
- Default loading is `next/script` `strategy="lazyOnload"`; `afterInteractive` only for analytics that must count the page view; `beforeInteractive` never for a third party.
- Our code never depends on a third-party global being present: `window.fbq?.(…)`; an ad blocker or a failed load changes nothing for the user.
- Third-party iframes (maps, video) load lazily (`loading="lazy"`) and are `sandbox`ed when they need no top-level navigation.

### Standard — adds

- Consent categories (necessary, analytics, marketing) gate loading: marketing and analytics scripts are not requested at all until the user accepts; withdrawing consent stops loading on the next page. Legal requirements per market (Egypt's Personal Data Protection Law, GDPR for EU visitors) are confirmed with the owner's lawyer and recorded with the date.
- Facades for heavy widgets: the chat bubble is our own static button; the vendor script loads on first click or after 10 s of idle, never on page load. Video embeds show a poster image until clicked.
- CSP `script-src` and `connect-src` list each vendor host from the registry, with a nonce for our inline code (`security/headers-cors-csrf.md`); a new host fails in report-only first.
- Versioned scripts from a CDN carry `integrity` (SRI) and `crossorigin`; vendor scripts that change without a version (pixels, tag managers) cannot use SRI, so their host is the only allowance and they stay off sensitive pages.
- Each script's cost is measured once on a throttled mobile profile (transfer KB, main-thread ms, effect on INP) and written in the registry; a script over 50 ms main-thread time or 100 KB needs the owner's approval.
- `@next/third-parties` components for Google Tag Manager, Analytics, Maps and YouTube where they fit; the `worker` strategy (Partytown) is experimental and not supported in the App Router, so it is not used.

### Advanced — adds

- Tag manager containers: publish rights for two named people, workspace changes reviewed, custom HTML tags disabled or listed in the registry; the CSP still limits what any tag can load.
- Script change detection on sensitive pages: a scheduled check hashes the scripts that load on them and alerts on any new or changed one (PCI DSS v4 has requirements here; which apply depends on the payment integration: confirm with the provider or assessor).
- Server-side event forwarding (Meta Conversions API, GA4 Measurement Protocol) from an outbox job instead of more browser tags, with the same no-personal-data rule.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Marketing adds the pixel to the root layout including `/checkout` | The checkout route group has its own layout without tags; a test asserts the checkout HTML contains no registry host |
| User declines marketing cookies | No request to the pixel or tag manager host in the Network panel on any page; our analytics (if "necessary" by the owner's legal decision) only |
| Pixel event payload built from the order includes the customer's phone | Rejected in review: event builder takes `{ OrderId, ValueMinor, Currency }` only; a unit test asserts no field from the personal-data inventory is present |
| Vendor's CDN is down or blocked by an ad blocker | Script `onError` logs once (sampled); the page and checkout work; `window.fbq?.()` calls are no-ops |
| Attacker compromises a vendor script (supply-chain injection) | It never runs on payment, login or OTP pages; CSP `connect-src` limits where it can send data; change detection alerts on the hashed scripts |
| Chat widget adds 400 KB and 300 ms of main thread on load | Facade button; the widget loads on first click; mobile INP and LCP unaffected on pages where nobody opens chat |
| Data at 100×: 15 tags requested by three teams | Registry caps total third-party transfer per page (default 200 KB) and main-thread time (default 150 ms on a throttled profile); a tag over the cap is moved to server-side forwarding or dropped |
| Twice / parallel: the tag component mounts again on every client navigation | `next/script` with a stable `id` loads the script once per page lifetime; the page-view event fires once per navigation, not per mount |
| Map embed on a branch-locator page | Static map image with a "show map" button; the iframe loads on click, `loading="lazy"` |
| Tag manager editor adds a custom HTML tag that injects a new host | Blocked by CSP (report shows the host); added only through a registry pull request |

## Example — Standard, Next.js App Router

```tsx
export const ThirdParties = [
  { Id: "meta-pixel", Owner: "marketing", Category: "marketing", Src: "https://connect.facebook.net/en_US/fbevents.js", Strategy: "lazyOnload", CostMs: 45, CostKb: 60 },
  { Id: "clarity", Owner: "product", Category: "analytics", Src: "https://www.clarity.ms/tag/PROJECT_ID", Strategy: "lazyOnload", CostMs: 30, CostKb: 25 },
] as const

export function ThirdPartyScripts({ Consent }: { Consent: { Analytics: boolean; Marketing: boolean } }) {
  return (
    <>
      {ThirdParties.filter((T) => (T.Category === "marketing" ? Consent.Marketing : Consent.Analytics)).map((T) => (
        <Script key={T.Id} id={T.Id} src={T.Src} strategy={T.Strategy} />
      ))}
    </>
  )
}

export function TrackPurchase(Order: { Id: string; TotalMinor: bigint; Currency: string }) {
  window.fbq?.("track", "Purchase", { content_ids: [Order.Id], value: MinorToMajorForAnalytics(Order.TotalMinor, Order.Currency), currency: Order.Currency })
}

export function ChatFacade() {
  const [Load, SetLoad] = useState(false)
  return Load
    ? <Script id="chat-widget" src="https://chat.vendor.example/widget.js" strategy="afterInteractive" />
    : <button type="button" onClick={() => SetLoad(true)} aria-label="ابدأ محادثة">💬</button>
}
```

`ThirdPartyScripts` is rendered in the marketing and catalogue layouts only; the `(secure)` route group for checkout, login and account settings never includes it. `Consent` comes from the consent cookie read on the server. `MinorToMajorForAnalytics` divides by the currency's exponent from the minor-unit table (`backend/data/money.md`) and exists only for this vendor boundary, never for money logic; the event is fired from the order-confirmation page, not the payment page. `window.fbq` is declared in a `global.d.ts`.

Other stacks: plain sites use `<script async>` injected after consent and the same registry; Partytown on non-Next stacks only after measuring that the vendor works in a worker.

## Verify

- [ ] `[M]` `curl -s https://site/checkout | grep -E "facebook|clarity|googletagmanager|tiktok"` returns nothing.
- [ ] `[M]` Every external `<script src>` host in the built HTML is in the registry.
- [ ] `[S]` With consent declined, a full journey shows no request to marketing hosts (Playwright Network assertion).
- [ ] `[S]` CSP report-only has run a week with no unexpected script host.
- [ ] `[A]` The script change check alerts when a test page loads a new script.

## Pitfalls

- **Tag in the root layout** → runs on payment and login pages → route-group layouts.
- **Personal data in pixel events** → leak to an ad platform → ids and amounts only.
- **Chat widget on page load** → hundreds of KB for every visitor → facade.
- **Code that calls `fbq(…)` without `?.`** → ad blockers crash checkout → optional call.

## Related

`quality/performance/frontend-bundle-size.md` · `frontend/web-performance.md` · `quality/performance/core-web-vitals-inp.md` · `security/headers-cors-csrf.md` · `security/personal-data.md` · `security/dependency-supply-chain.md` · `frontend/payment-return-ui.md`
