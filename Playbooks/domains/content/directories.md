# Business and place directories

- **Situation:** a directory of businesses or places (clinics, restaurants, schools, workshops, lawyers) by category and city: listing pages, "open now", "near me", the owner claiming their listing, "suggest an edit", duplicate listings of the same shop, Ramadan opening hours, permanently closed places; "a stranger claimed my clinic", "it says open but they close at 3 AM yesterday's shift", "competitors scrape all the phone numbers".
- **Skip when:** classified ads by individuals (`domains/marketplace/classifieds.md`); vendors selling through our checkout (`domains/marketplace/vendor-onboarding.md`); property listings (`domains/real-estate/property-listings.md`); reviews on the listings (`domains/marketplace/reviews-ratings.md` for the counters; directory reviews are not tied to a purchase).
- **Decision:** a listing is a `Listings` row with a folded name key, a normalised phone, a governorate and city from the reference tables and a `geography` point; ownership is a claim verified by an OTP sent to the phone already on the listing (or a reviewed document), and the owner is set by one conditional update `WHERE "OwnerUserId" IS NULL`; owner edits to identity fields (name, category, location) and every public suggestion go through a review queue; opening hours are weekly slots in the listing's zone, where a slot that closes at or before it opens runs past midnight, plus dated exceptions (holidays, Ramadan), and "open now" is computed from them at the listing's local time; phones leave the server only through the per-user reveal quota. Limits, radii and codes are defaults when the project has none; the owner's rules win. Tenant filter, claim verification, reveal quotas and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Curated listings by category and city, entered by staff |
| Standard | Owner claims, suggested edits, opening hours with "open now", near-me search, duplicate merging |
| Advanced | National directory: bulk imports, featured placement, verification badges, data licensing |

## Rules

### Minimum — always, never cut

- `Listings(Id, TenantId, Slug, Name, NameKey, CategoryId, GovernorateId, CityId, Address, Location geography(Point,4326), Phone, Website, Status, OwnerUserId, VerifiedAt, TimeZone)`; `Status` = `Draft | Pending | Published | Suspended | ClosedPermanently`.
- Names fold with `NameKeyV2`, phones with `NormalizePhone` (`domains/egypt/phone-numbers.md`), places from the governorate and city tables (`domains/egypt/addresses-governorates.md`), coordinates validated (lat −90..90, lng −180..180, inside the tenant's country box) → else `400 VALIDATION_FAILED`.
- Website and social links accept `https:`/`http:` only, rendered with `rel="nofollow ugc noopener"`; descriptions are sanitised (`security/xss-user-content.md`).
- Public lists show `Published` and `ClosedPermanently` (marked) listings only; `ClosedPermanently` is excluded from "open now", near-me and category lists but keeps its page with the status.
- Phone numbers are not in list responses or page HTML; "show phone" is a signed-in request counted against a daily per-user reveal quota (`security/scraping-bot-abuse.md`, as in `classifieds.md`).

### Standard — adds

- Claims: `ListingClaims(Id, TenantId, ListingId, UserId, Method, Status)` unique per `(TenantId, ListingId, UserId)`; the phone method sends an OTP only to the phone stored on the listing (never one the claimant types), with OTP limits from `backend/auth/otp.md` and `security/sms-pumping-otp-fraud.md`; the document method (commercial register, licence) goes to a reviewer.
- Completing a claim sets the owner with `UPDATE … SET "OwnerUserId" = $user WHERE "Id" = $id AND "OwnerUserId" IS NULL`; no row → `409 LISTING_ALREADY_CLAIMED` and the claim goes to review as a dispute; ownership transfers follow `backend/data/ownership-transfer.md`.
- Owner edits: hours, description, photos and website apply at once; name, category, address and location go to review with a diff; a listing with a pending identity edit keeps showing the approved values.
- Suggested edits from the public: `ListingSuggestions` with field, old and new value, reviewed in a queue; at most 10 per user per day (`429 RATE_LIMITED`); accepted suggestions credit the user.
- Opening hours: `Weekly` slots `{ Day, Opens, Closes }` in local `HH:MM`; `Closes <= Opens` means past midnight; `00:00–00:00` means 24 hours; dated `Exceptions` replace a day's slots (`[]` = closed), which is how Ramadan and holiday hours are entered, by date range.
- "Open now" uses the listing's `TimeZone` and checks today's slots plus yesterday's slots that run past midnight; lists filter "open now" on the server for the current page's candidates.
- Near-me: GiST index on `Location`, `ST_DWithin` with a radius capped at 25 km, ordered by `Location <-> point` with an `Id` tiebreak, 20 per page (`backend/data/geo-postgis.md`); the user's location is used for the query and not stored.
- Duplicates: candidates share `NameKey` and either the phone or a point within 100 m; a reviewer merges with `backend/data/record-merge-dedup.md`, the loser's slug answers `301` to the winner.
- Category-in-city pages (`/clinics/nasr-city`) are indexable only with at least 3 published listings, else `noindex, follow` (the thin-page rule of `domains/content/tags-content-search.md`); listing pages carry `LocalBusiness` JSON-LD with `openingHoursSpecification` matching the visible hours.

### Advanced — adds

- Featured placement is a separate, labelled, capped set merged into fixed slots (`domains/marketplace/promoted-listings-ads.md`), never mixed into organic order.
- Bulk imports keyed by source id per connection; imported listings start `Pending` and unclaimed.
- Verified badge after a document review, re-checked yearly.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Pharmacy open 09:00–03:00, checked at 01:30 Cairo on Saturday | Open: Friday's slot runs past midnight and covers Saturday 01:30 |
| Ramadan exception 18:00–02:00 for the Ramadan dates | Those dates use the exception slots; the weekly hours apply again after |
| Listing set to 24 hours (`00:00–00:00`) | Open at any local time |
| Stranger claims a clinic and types their own phone | The OTP goes to the clinic's listed phone, so the stranger cannot complete it; document method goes to review |
| Two people complete claims on one unclaimed listing at once | The conditional update lets one through; the other gets `409 LISTING_ALREADY_CLAIMED` and a dispute review |
| Owner changes the name to "Best Clinic in Cairo" | Held for review with a diff; the page keeps the approved name |
| Scraper walks every listing calling "show phone" | Daily reveal quota per user, then `429 RATE_LIMITED`; list and page HTML never contain phones |
| Two listings "صيدلية الشفاء" 40 m apart with the same phone | Flagged as duplicates; after merge the second URL answers `301` to the first |
| Attacker submits coordinates `(0, 0)` or a point in another country | `400 VALIDATION_FAILED` (`Code: "out_of_range"` on `Location`) |
| Attacker edits or claims another tenant's listing id | `404 LISTING_NOT_FOUND` |
| Data at 100×: 1M listings, "clinics near me open now" | GiST `ST_DWithin` on 25 km with category and status filters, top 100 by distance, then "open now" on those 100 in memory, page of 20 |
| Twice / parallel: the same suggestion submitted twice | Unique `(TenantId, ListingId, UserId, Field, NewValueHash) WHERE "Status" = 'Pending'`: one row |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TSlot = { Day: number; Opens: string; Closes: string }
type THours = { Weekly: TSlot[]; Exceptions: { Date: string; Slots: TSlot[] }[] }

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
const ToMinutes = (T: string) => Number(T.slice(0, 2)) * 60 + Number(T.slice(3, 5))
const PrevDay = (Day: string) => new Date(Date.parse(`${Day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10)

function LocalNow(At: Date, Zone: string) {
  const P = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: Zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short" })
    .formatToParts(At).map((X) => [X.type, X.value]))
  return { Day: `${P.year}-${P.month}-${P.day}`, Minutes: Number(P.hour) * 60 + Number(P.minute), Dow: WEEKDAYS.indexOf(P.weekday) }
}

export function IsOpenAt(H: THours, At: Date, Zone: string) {
  const Now = LocalNow(At, Zone)
  const SlotsFor = (Day: string, Dow: number) => H.Exceptions.find((E) => E.Date === Day)?.Slots ?? H.Weekly.filter((S) => S.Day === Dow)
  const Today = SlotsFor(Now.Day, Now.Dow).some((S) => {
    const O = ToMinutes(S.Opens), C = ToMinutes(S.Closes)
    return C > O ? Now.Minutes >= O && Now.Minutes < C : Now.Minutes >= O
  })
  const Spill = SlotsFor(PrevDay(Now.Day), (Now.Dow + 6) % 7).some((S) => ToMinutes(S.Closes) <= ToMinutes(S.Opens) && Now.Minutes < ToMinutes(S.Closes))
  return Today || Spill
}

export async function CompleteClaim(Ctx: TCtx, ClaimId: string) {
  return Db.transaction(async (Tx) => {
    const [Claim] = await Tx.update(ListingClaims).set({ Status: "Approved" })
      .where(and(eq(ListingClaims.TenantId, Ctx.TenantId), eq(ListingClaims.Id, ClaimId), eq(ListingClaims.UserId, Ctx.UserId), eq(ListingClaims.Status, "Verified")))
      .returning({ ListingId: ListingClaims.ListingId })
    if (!Claim) throw new AppError("CLAIM_NOT_FOUND", 404)
    const [Owned] = await Tx.update(Listings).set({ OwnerUserId: Ctx.UserId, VerifiedAt: new Date() })
      .where(and(eq(Listings.TenantId, Ctx.TenantId), eq(Listings.Id, Claim.ListingId), isNull(Listings.OwnerUserId)))
      .returning({ Id: Listings.Id })
    if (!Owned) throw new AppError("LISTING_ALREADY_CLAIMED", 409)
    await EnqueueMany(Tx, Ctx.TenantId, [{ Name: "Listing.Claimed", Data: { ListingId: Owned.Id, UserId: Ctx.UserId }, DedupeKey: `ListingClaimed:${Owned.Id}` }])
    return { ListingId: Owned.Id }
  })
}
```

`IsOpenAt` reads the local date, weekday and minutes from the time zone database, so it follows Cairo's summer time with no fixed offset. A claim reaches `Verified` only after the OTP sent to the listing's own phone was checked by the OTP flow; the thrown `409` rolls the claim back to `Verified`, and a separate dispute record is written by the caller after the rollback. `DedupeKey` per listing makes "claimed" notifications fire once ever.

Other stacks: Google Business Profile data can seed listings through its API where the licence allows; still keep claims and reveal quotas on our side.

## Verify

- [ ] `[M]` Page HTML and list JSON contain no phone numbers; "show phone" beyond the daily quota returns `429`.
- [ ] `[M]` A listing with coordinates `(0, 0)` is refused.
- [ ] `[S]` `IsOpenAt` for 09:00–03:00 is true at Saturday 01:30 and false at 03:30 Cairo time, including on the DST change dates.
- [ ] `[S]` Two parallel claim completions on one listing give one owner and one `409`.
- [ ] `[S]` A merged duplicate's URL returns one `301` to the surviving listing.
- [ ] `[A]` Featured listings show a label and never change the order of organic results.

## Pitfalls

- **OTP sent to a phone the claimant types** → anyone claims any business → send to the listed phone or review documents.
- **Hours as "09:00–03:00" text** → "open now" impossible and wrong after midnight → slots with past-midnight rule.
- **Phones in list JSON** → the whole directory scraped in an hour → reveal endpoint with quota.
- **Deleting closed places** → backlinks 404 and the name gets re-added as new → `ClosedPermanently` page.

## Related

`domains/marketplace/classifieds.md` · `domains/marketplace/reviews-ratings.md` · `backend/data/geo-postgis.md` · `domains/egypt/addresses-governorates.md` · `domains/egypt/phone-numbers.md` · `backend/auth/otp.md` · `security/scraping-bot-abuse.md` · `backend/data/record-merge-dedup.md`
