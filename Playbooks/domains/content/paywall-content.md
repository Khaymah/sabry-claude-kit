# Paywalled content

- **Situation:** premium articles, members-only posts, paid newsletters on the web, "3 free articles a month then subscribe", subscriber gift links, paid PDFs or videos inside an article, Google indexing paywalled pages; "people read the full text by disabling JavaScript", "the CDN served a subscriber's page to a visitor", "the meter resets at 2 AM".
- **Skip when:** the subscription purchase and renewal themselves (`domains/billing/subscriptions.md`, `domains/billing/dunning.md`); paid course videos with device limits and watermarks (`domains/education/video-content-protection.md`); selling one-off downloads (`domains/commerce/digital-products.md`).
- **Decision:** the server decides access per request from `Entitlements` (subscription periods) and a per-user monthly meter, and a reader without access receives only the stored preview (`BodyPreviewHtml`), never the full body hidden by CSS or script; the public page shell with the preview is cacheable, while the full body comes from a separate `private, no-store` endpoint; a metered read is one `PostUnlocks` row unique per `(TenantId, UserId, PostId, Month)` plus a conditional increment on `MeterUsage` for the Cairo calendar month; paid media is served only as short-lived signed URLs after the same check. Meter size, preview length, codes and gift limits are defaults when the project has none; the owner's rules win. Tenant filter, server-side truncation, `private` caching of full bodies and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Some articles for subscribers only: entitlement check, server preview, private body endpoint |
| Standard | Metered free reads, gift links, paid media, search-engine markup, grace periods |
| Advanced | Corporate and IP-range licences, concurrent-session limits, scraping detection on bodies |

## Rules

### Minimum — always, never cut

- `Posts.AccessLevel = Free | Registered | Premium` (the `Posts` table of `domains/content/cms-publishing.md`); access is decided on the server for every body request; the client never receives text it may not show.
- `BodyPreviewHtml` (default: first 2 paragraphs or 600 characters, ending on a paragraph boundary) is produced at publish from the sanitised body (`security/xss-user-content.md`) and stored; the paywalled page shows only it.
- Full bodies come from `GET /posts/:Id/body` with `Cache-Control: private, no-store`; the article page HTML (shell + preview) is identical for every visitor and may be cached publicly (`quality/performance/cdn-static-assets.md`). No response that depends on the reader's entitlement is ever publicly cached, and no page varies on the session cookie at the CDN.
- `Entitlements(TenantId, UserId, Product, ValidFrom, ValidUntil, Source, SourceRef)` unique on `(TenantId, Source, SourceRef)`; access = a row with `ValidFrom <= now() < ValidUntil`; written by the billing flow only, never by the client.
- Images, audio, video and PDFs inside premium articles live in private storage and are served as signed URLs of minutes after the same access check (`backend/files/signed-urls-storage.md`).
- Another tenant's article id or a draft → `404 POST_NOT_FOUND`; no access → `403 SUBSCRIPTION_REQUIRED` with `Details` carrying the meter state, never part of the body.

### Standard — adds

- Meter: signed-in readers without a subscription get N premium reads per month (default 3, `SystemSettings`); the month is the tenant-zone calendar month (`Africa/Cairo` default), so it resets at local midnight on the 1st, not at 00:00 UTC.
- A metered read inserts `PostUnlocks` (re-reading an unlocked article is free for the rest of the month) and then increments `MeterUsage(TenantId, UserId, Month, Used)` only `WHERE "Used" < Limit`; no row back rolls the unlock back and returns `403 SUBSCRIPTION_REQUIRED`.
- Anonymous readers get the registration wall (no meter) by default; an anonymous cookie meter is an owner choice, documented as bypassable, never used for content that must stay paid.
- Gift links: a subscriber creates up to 10 per month (`409 GIFT_LIMIT_REACHED`); token 32 random bytes stored as SHA-256 (as `domains/content/file-sharing.md`), bound to one article, valid 7 days, at most 50 opens by an atomic decrement; an expired link → `410 LINK_EXPIRED`.
- Renewal failures: entitlement extended by the dunning grace period (default 3 days) by the billing flow; a refund ends it at once; cancelling keeps it until the paid period ends.
- Search engines: `NewsArticle`/`Article` JSON-LD with `isAccessibleForFree: false` and `hasPart` pointing at the paywalled section's CSS class; crawlers get the same preview as visitors by default. Serving full text to Google is an owner choice and then requires verifying the crawler by reverse and forward DNS, never by user agent alone.
- Full-body requests per user are rate-limited (default 300 per day → `429 RATE_LIMITED`) to slow bulk copying by paid accounts.

### Advanced — adds

- Corporate licences: seats (`domains/saas/seats-licensing.md`) or verified IP ranges per organisation, the IP list stored as `cidr` with a GiST index, checked only behind the trusted proxy's client IP.
- Concurrent sessions per subscription capped (default 3); the newest wins and the oldest gets `409 SESSION_LIMIT_REACHED` on its next body request (`backend/auth/sessions.md`).
- Bodies requested in article-id order at machine speed flag the account for review, never an instant ban.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Visitor disables JavaScript or reads the page source | Only the preview is in the HTML; the full body was never sent |
| Subscriber opens an article, then a visitor opens it through the CDN | Visitor gets the cached shell and preview; the subscriber's body came from the `private, no-store` endpoint and was never cached |
| Metered reader opens the same article 5 times this month | One unlock row; `Used` +1 once |
| Two tabs open different premium articles with 1 read left | Both unlock inserts happen; the conditional increment lets one through; the other rolls back with `403 SUBSCRIPTION_REQUIRED` |
| Read at 00:30 Cairo on 1 December | Counts in December's meter (`Month = '2026-12'` from the Cairo date), even though it is still 30 November in UTC |
| Subscription renewal fails on the 5th | Access continues through the grace period, then the reader moves to the meter; no content lost from history |
| Gift link opened for the 51st time, or after 7 days | `409 GIFT_EXHAUSTED` or `410 LINK_EXPIRED`; the preview is shown with a subscribe prompt |
| Attacker sends `User-Agent: Googlebot` | Gets the same preview as any visitor unless the reverse and forward DNS check passes (owner opt-in) |
| Attacker swaps the article id in the body endpoint for one from another tenant | `404 POST_NOT_FOUND` |
| Paid PDF link shared in a WhatsApp group | The signed URL expires within minutes; the app route re-checks the entitlement for each new reader |
| Data at 100×: 2M subscribers, 50k body requests per minute at peak | Entitlement lookup by `(TenantId, UserId, ValidUntil)` index, cached per session for at most 60 s (a refund applies within that); bodies served from a per-article in-process cache of sanitised HTML, never re-rendered per request |
| Twice / parallel: payment webhook and the success page both grant the entitlement | Unique `(TenantId, Source, SourceRef)` on `Entitlements`: one row (`backend/reliability/idempotency.md`) |

## Example — Standard, Bun + Hono + Drizzle

```ts
const MonthOf = (At: Date, Zone: string) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: Zone, year: "numeric", month: "2-digit" }).format(At).slice(0, 7)

export async function ReadPostBody(Ctx: TCtx, PostId: string) {
  return Db.transaction(async (Tx) => {
    const [A] = await Tx.select({ Access: Posts.AccessLevel, BodyHtml: PostRevisions.BodyHtml }).from(Posts)
      .innerJoin(PostRevisions, and(eq(PostRevisions.TenantId, Posts.TenantId), eq(PostRevisions.Id, Posts.PublishedRevisionId)))
      .where(and(PublicPost(Ctx.TenantId), eq(Posts.Id, PostId)))
    if (!A) throw new AppError("POST_NOT_FOUND", 404)
    if (A.Access !== "Premium" || (await HasEntitlement(Tx, Ctx))) return { BodyHtml: A.BodyHtml, Metered: false }
    const Month = MonthOf(new Date(), Ctx.Zone)
    const [New] = await Tx.insert(PostUnlocks).values({ TenantId: Ctx.TenantId, UserId: Ctx.UserId, PostId, Month })
      .onConflictDoNothing({ target: [PostUnlocks.TenantId, PostUnlocks.UserId, PostUnlocks.PostId, PostUnlocks.Month] })
      .returning({ PostId: PostUnlocks.PostId })
    if (!New) return { BodyHtml: A.BodyHtml, Metered: true }
    const Limit = await MeterLimit(Tx, Ctx.TenantId)
    await Tx.insert(MeterUsage).values({ TenantId: Ctx.TenantId, UserId: Ctx.UserId, Month, Used: 0 }).onConflictDoNothing()
    const [Used] = await Tx.update(MeterUsage).set({ Used: sql`${MeterUsage.Used} + 1` })
      .where(and(eq(MeterUsage.TenantId, Ctx.TenantId), eq(MeterUsage.UserId, Ctx.UserId), eq(MeterUsage.Month, Month), lt(MeterUsage.Used, Limit)))
      .returning({ Used: MeterUsage.Used })
    if (!Used) throw new AppError("SUBSCRIPTION_REQUIRED", 403, [{ Field: "Meter", Code: "exhausted", Params: { Limit, Month } }])
    return { BodyHtml: A.BodyHtml, Metered: true, Remaining: Limit - Used.Used }
  })
}

PostRoutes.get("/posts/:Id/body", async (C) => {
  const Id = z.uuid().parse(C.req.param("Id"))
  const Result = await ReadPostBody(C.get("Ctx"), Id)
  C.header("Cache-Control", "private, no-store")
  return C.json(Result)
})
```

`PublicPost` is the single public condition from `domains/content/blog-news-publishing.md`, and the body is the published revision's (`PostRevisions` of `cms-publishing.md`), never the draft; `HasEntitlement` checks an active `Entitlements` row for the user's tenant. The thrown error rolls back the unlock row, so a refused read never consumes a future month's slot. The unlock key includes `Month`, so last month's unlocks do not make this month's reads free. Signed-out requests never reach this function: the route's auth middleware answers `401`, and the page shows the registration wall.

Other stacks: hosted paywalls (Piano, Memberful, Ghost members) decide access on their side; then fetch bodies server-side with their member check and still never ship the full text in the public HTML.

## Verify

- [ ] `[M]` `curl` of a premium article page without a session contains only the preview; the body endpoint returns `401`.
- [ ] `[M]` The body endpoint sends `private, no-store`; the CDN shows `BYPASS` or `DYNAMIC` for it.
- [ ] `[S]` 10 parallel requests for 10 different articles with 3 reads left unlock exactly 3.
- [ ] `[S]` A read at 2026-11-30T22:30Z counts in the 2026-12 meter.
- [ ] `[S]` A gift link opens 50 times, then returns `409 GIFT_EXHAUSTED`.
- [ ] `[A]` A fourth concurrent session gets `409 SESSION_LIMIT_REACHED` on the oldest session's next body request.

## Pitfalls

- **Full text in the HTML with a CSS blur or JS overlay** → anyone reads it from the source or reader mode → server preview.
- **Entitlement-dependent HTML cached at the CDN** → subscribers' pages served to visitors or the reverse → public shell, private body endpoint.
- **Meter as `count(*)` of this month's reads then insert** → parallel tabs exceed the limit → conditional increment.
- **Trusting the Googlebot user agent** → anyone can read everything with one header → DNS verification or no full text.

## Related

`domains/billing/subscriptions.md` · `domains/billing/dunning.md` · `domains/content/blog-news-publishing.md` · `domains/content/cms-publishing.md` · `backend/files/signed-urls-storage.md` · `quality/performance/cdn-static-assets.md` · `frontend/seo-technical.md` · `domains/education/video-content-protection.md`
