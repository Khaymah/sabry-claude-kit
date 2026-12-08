# Scraping and automated abuse

- **Situation:** a competitor copies all our prices or listings, bots harvest sellers' phone numbers ("اظهر الرقم"), `?limit=100000` dumps the catalog, fake sign-ups, SMS pumping through the OTP endpoint (huge SMS bill), bots holding the last units in carts, one user with rotating IPs, "someone is crawling the site all night".
- **Skip when:** the data is public by intent and cheap to serve (a published price list) and no feature costs money per call. Request-rate counters, `429` headers and Nginx limits: `backend/reliability/rate-limit.md`; challenges on forms: `security/captcha-bot-defence.md`; edge rules: `devops/cloudflare-ddos-waf.md`.
- **Decision:** limit what a caller can extract, not only how fast: lists are capped and minimal, sensitive fields (phones, emails, exact addresses) leave the server only through a signed-in, per-user daily reveal quota, and features that cost money per call (SMS, email, AI) have per-target and global daily budgets; bot signals lead to a challenge or a slowdown, never a silent block based on the user agent or a single IP. Quotas and limits are defaults from `SystemSettings` that the owner tunes; server-side caps and per-user reveal quotas stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any public list or search, any endpoint that sends SMS or email |
| Standard | Valuable listings or prices, marketplaces, real estate, classifieds: reveal quotas, distinct-object limits, bot scoring |
| Advanced | Data is the product: honey records, mobile app attestation, partner API instead of scraping |

## Rules

### Minimum — always, never cut

- Page size capped on the server (default 20, max 100); `Limit` above the cap is `400 VALIDATION_FAILED`. Anonymous offset pagination stops at 10,000 rows; deeper reads use keyset cursors for signed-in users (`backend/api/pagination.md`).
- List and search responses carry only what the card shows; owner phone, email, exact address and internal ids are not in list payloads.
- Sensitive contact fields come from a per-item reveal endpoint: signed-in only, atomic per-user daily counter (default 30), each reveal logged with user and item.
- Every endpoint that sends an SMS goes through `GuardSms` (`security/sms-pumping-otp-fraud.md`): mobile-only allowlisted numbers (default `EG`), per-range and global daily caps that stop sending, not only alert. Email sends (invite, share) have per-target, per-IP and per-account limits and a daily global budget.
- Never trust `User-Agent` to exempt a crawler; real search engines are verified by the edge (Cloudflare verified bots) or by reverse DNS.
- `robots.txt` is a request, not a control; nothing private depends on it.

### Standard — adds

- Distinct-object budget: per user (or per IP when anonymous) per day, the number of distinct products or listings viewed is tracked with a Redis HyperLogLog (`PFADD`/`PFCOUNT`, about 12 KB per key at most); past the budget, the web gets a Turnstile challenge and the API `429 RATE_LIMITED`.
- Bot score per session from cheap signals: no asset or JS requests, uniform request intervals, sequential ids or pages, data-centre networks, headless browser hints. A high score adds a challenge; it never deletes data or bans an account automatically.
- Sign-up from one IP or device capped per day; accounts act only after email or phone verification.
- Add-to-cart does not reserve stock; checkout holds are short and capped per user (`domains/inventory/reservations.md`).
- The edge (Cloudflare) rate-limits search and list paths per IP; the app keeps per-account limits behind it.

### Advanced — adds

- Honey listings (realistic but fake records, never shown in normal browsing order) detect copies on other sites.
- Mobile API calls carry Play Integrity / App Attest verdicts verified on the server before high-value endpoints.
- A paid partner API or data export for legitimate bulk users, so they stop scraping.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `GET /products?Limit=100000` | `400 VALIDATION_FAILED` with `Details: [{ Field: "Limit", Code: "too_big", Params: { Max: 100 } }]` |
| Anonymous `?Page=600&Limit=100` (offset 60,000) | `400 VALIDATION_FAILED` for the page; sign in and use the cursor |
| One user reveals 31 seller phones today | The 31st gets `429 REVEAL_LIMIT` with `Retry-After` until Cairo midnight; event logged |
| 20 parallel reveal requests for 20 new listings when 3 remain in the quota | `SADD` + `SCARD` in one `MULTI`: exactly 3 succeed, 17 get `429 REVEAL_LIMIT` and their listing is removed from the set |
| Scraper rotates residential IPs on one account | Per-account quotas and the distinct-object budget still apply |
| OTP requested for a premium-rate number in another country | `400 VALIDATION_FAILED` from `GuardSms` (not a mobile number in an allowed country); no SMS sent |
| 5,000 OTP requests across 5,000 random Egyptian numbers from a botnet | Per-IP limits cut most; `GuardSms` per-range hourly caps and the global daily cap stop the rest with `429 RATE_LIMITED`; no SMS past the cap |
| Request with `User-Agent: Googlebot` from a residential IP | Treated like any other visitor; no exemption |
| Storefront of tenant A scraped with tenant B's product ids | Tenant comes from the host; B's ids are `404` |
| Data at 100×: a scraper at 3,000 requests/s | The edge and Nginx shed it before the app; each HyperLogLog key is bounded at about 12 KB and expires at day end |
| Twice / parallel: the same user reveals the same listing twice | `SADD` returns 0 for a listing already in today's set: answered without counting, so refreshing the page does not burn the quota |

## Example — Standard, Bun + Hono + Redis

```ts
ListingRoutes.post("/:Id/reveal-phone", RequireUser(), zValidator("param", z.object({ Id: z.uuid() })), async (C) => {
  const { Id } = C.req.valid("param")
  const TenantId = C.get("TenantId")
  const UserId = C.get("UserId")
  const [Listing] = await db.select({ Phone: Listings.ContactPhone }).from(Listings)
    .where(and(eq(Listings.TenantId, TenantId), eq(Listings.Id, Id), eq(Listings.Status, "Published"))).limit(1)
  if (!Listing) throw new AppError("LISTING_NOT_FOUND", 404)
  const Key = `reveal:${TenantId}:${UserId}:${CairoDayKey(new Date())}`
  const Result = await Redis.multi().sadd(Key, Id).scard(Key).expire(Key, 2 * 86_400).exec()
  if (!Result || Result.some(([Err]) => Err)) throw new AppError("REVEAL_UNAVAILABLE", 503)
  const [[, Added], [, Used]] = Result as [[null, number], [null, number]]
  if (Added === 1 && Used > GetSetting("Reveal.DailyLimit")) {
    await Redis.srem(Key, Id)
    C.header("Retry-After", String(SecondsUntilCairoMidnight()))
    throw new AppError("REVEAL_LIMIT", 429)
  }
  if (Added === 1) LogSecurityEvent(C, "Listing.PhoneRevealed", { ListingId: Id })
  return C.json({ Phone: Listing.Phone })
})

export async function TrackDistinctView(C: Context<AppEnv>, ListingId: string) {
  const Who = C.get("UserId") ?? `ip:${C.get("ClientIp")}`
  const Key = `views:${Who}:${CairoDayKey(new Date())}`
  await Redis.multi().pfadd(Key, ListingId).expire(Key, 86_400, "NX").exec().catch(() => null)
}
```

The listing detail handler calls `TrackDistinctView` after it found the listing.

`CairoDayKey` formats the date in Africa/Cairo (`backend/data/time-zones.md`), so quotas reset at local midnight. The list endpoint calls `PFCOUNT` on the same key before answering and adds a challenge past the budget. The set of today's revealed listings is the counter: `SADD` and `SCARD` run in one `MULTI`, so parallel reveals see distinct counts and only the ones past the limit are removed again; the listings already revealed stay in the set, so the limit can never be undercut. Redis down fails closed for reveals (`503`), because the quota is the protection.

Other stacks: the same counters in any Redis client; Laravel `RateLimiter::attempt` per user and key; managed bot products (Cloudflare Bot Management) add scoring but not reveal quotas.

## Verify

- [ ] `[M]` `?Limit=1000` returns 400; list payloads contain no phone or email field.
- [ ] `[M]` The 31st phone reveal in a day returns 429; revealing the same listing twice counts once.
- [ ] `[M]` OTP to a disallowed country code sends nothing.
- [ ] `[S]` A script viewing 2,000 distinct products gets challenged before the end.
- [ ] `[S]` The SMS budget alert fires at 80% in a staging test.
- [ ] `[A]` A honey listing found on another site traces to the account that viewed it.

## Pitfalls

- **Phone number inside the list JSON, hidden by CSS until "show"** → harvested in one request → reveal endpoint with a quota.
- **Rate limit by IP only** → residential proxy pools walk past it → per-account and per-object budgets.
- **Exempting `Googlebot` by user agent** → every scraper sends that header → verify at the edge.

## Related

`backend/reliability/rate-limit.md` · `security/captcha-bot-defence.md` · `devops/cloudflare-ddos-waf.md` · `backend/api/pagination.md` · `domains/messaging/sms.md` · `security/enumeration-attacks.md`
