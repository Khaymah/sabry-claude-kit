# Property listings

- **Situation:** a portal or app where agents and owners post properties for sale or rent: listing review before publishing, edits after publishing, expiry and renewal, price history and "price dropped" badges, duplicate listings of the same apartment, "نفس الشقة متنزلة ٥ مرات".
- **Skip when:** the developer's own unit catalogue with statuses and sales (`domains/real-estate/units-inventory.md`); search ranking and Arabic search: `backend/data/search.md`.
- **Decision:** a listing has a live published revision and at most one pending revision; material edits (price, location, area, rooms, photos) create a new revision that goes to moderation while the old one stays live, price changes are append-only `ListingPriceChanges` rows, and duplicates are detected by a stored fingerprint at submit and flagged for a moderator rather than silently blocked. States, review rules, expiry days and bump limits the owner states win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Few agents, admin publishes by hand |
| Standard | Public submissions, moderation queue, edits, expiry, price history, duplicate flags |
| Advanced | Hundreds of thousands of listings, paid boosts, feeds from agency CRMs, image similarity |

## Rules

### Minimum — always, never cut

- `Listings (TenantId, OwnerAccountId, Purpose, Status, PublishedRevisionId, PendingRevisionId, ExpiresAt)`; `Purpose` in `Sale`, `Rent`; price in `bigint` piasters with the rent period stated (`Monthly`, `Yearly`).
- Status: `Draft → PendingReview → Published → Expired | Archived`, plus `Rejected` with a reason code; guarded transitions, illegal → `409`.
- Only `Published` listings are public; every public query filters `Status = 'Published' AND "ExpiresAt" > now()` and the owner's account is active.
- An agent edits only his own listings (or his agency's, by role) (`backend/auth/rbac.md`).
- Public search takes filters and sort keys from an allow-list, bounds every range (price ≤ `Number.MAX_SAFE_INTEGER` piasters as `bigint`, area 1–100,000 m²), caps the page at 50 and pages by keyset on `(SortKey, "Id")`, never `OFFSET`.
- Title ≤ 120 and description ≤ 5,000 chars, stored as plain text and escaped on render; phone numbers and links in the description are detected and flagged (contact bypass).

### Standard — adds

- `ListingRevisions (ListingId, RevisionNo, Fields jsonb, Photos, Status)`, unique `(TenantId, ListingId, RevisionNo)`. Non-material edits (description typo) may apply directly if the owner allows; material ones create a pending revision.
- Moderation needs the moderator role. A moderator claims a revision (`UPDATE … SET "ClaimedBy" = $m, "ClaimedAt" = now() WHERE "Id" = $r AND "TenantId" = $t AND ("ClaimedBy" IS NULL OR "ClaimedAt" < now() - interval '15 minutes') RETURNING`; the parentheses matter, without them the claim matches every stale row); approve/reject sends the `RevisionNo` it reviewed; if a newer pending revision exists → `409 REVISION_CHANGED`.
- Approving sets `PublishedRevisionId` and, if the price changed, inserts `ListingPriceChanges (ListingId, OldMinor, NewMinor, ChangedAt)` in the same transaction. "Price dropped" badges and charts read only this table.
- Fingerprint at submit: normalised governorate + area/compound + building/street + `AreaM2` bucket + rooms + floor + purpose, hashed; same fingerprint from a different account → flagged `PossibleDuplicate` with links; same account → `409 DUPLICATE_LISTING` unless the earlier one is archived.
- Expiry after N days (default 30); renewal extends `ExpiresAt` and is rate-limited; a price edit never counts as a renewal or bump.
- Sorting by "newest" uses `PublishedAt` (first publish) or `BumpedAt`, never `UpdatedAt`.

### Advanced — adds

- Perceptual hashes of photos (`pHash`) stored per image; near-identical photos across accounts raise the duplicate score.
- Agency feeds (XML/CSV) upsert on `(AgencyId, ExternalRef)` (`backend/files/import-export.md`); a listing missing from the feed is archived, not deleted.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Agent edits the price of a published listing | Live listing keeps the old price until approval; pending revision shows in the queue |
| Agent edits the same listing again while a revision is pending | Pending revision replaced by a new `RevisionNo`; the moderator reviewing the old one gets 409 on approve |
| Price changed 10 times in a day to appear "updated" | Each change is reviewed and recorded; ranking order unchanged; owner's rate limit returns 429 |
| Two moderators open the same listing | The claim lets one work on it; the other sees "claimed by X" until it expires |
| Same apartment posted by two agencies | Both may publish if the owner allows; both flagged and linked for the moderator |
| Address `"التجمع الخامس"` vs `"New Cairo - 5th Settlement"` | Mapped to the same area id from a picker; free text never drives the fingerprint |
| Listing expires while a revision is pending | Status `Expired`; the pending revision stays and is published on renewal and approval |
| Old listings imported without price history | First history row written at import with `OldMinor = NULL`; no "dropped" badge |
| Data at 100×: 1,000,000 listings, 500 searches/s by area and price | Partial index `("AreaId", "Purpose", "PriceMinor", "Id") WHERE "Status" = 'Published'`, keyset pages of 50; expiry job pages by id; counts are estimates |
| Agent of agency A submits an edit for agency B's listing id | Ownership filter finds nothing: `404 LISTING_NOT_FOUND` |
| Twice / parallel: agent double-submits a new listing | Idempotency key on create; second returns the first listing (`backend/reliability/idempotency.md`) |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ApproveRevision(TenantId: string, ListingId: string, RevisionNo: number, ModeratorId: string) {
  return db.transaction(async (Tx) => {
    const [L] = await Tx.select().from(Listings).where(and(eq(Listings.TenantId, TenantId), eq(Listings.Id, ListingId))).for("update")
    if (!L) throw new AppError("LISTING_NOT_FOUND", 404)
    if (!L.PendingRevisionId) throw new AppError("REVISION_CHANGED", 409)
    const [Rev] = await Tx.select().from(ListingRevisions)
      .where(and(eq(ListingRevisions.ListingId, ListingId), eq(ListingRevisions.Id, L.PendingRevisionId), eq(ListingRevisions.RevisionNo, RevisionNo), eq(ListingRevisions.ClaimedBy, ModeratorId)))
    if (!Rev) throw new AppError("REVISION_CHANGED", 409)
    const Old = L.PublishedRevisionId ? await GetRevision(Tx, L.PublishedRevisionId) : null
    await Tx.update(ListingRevisions).set({ Status: "Approved", ReviewedBy: ModeratorId }).where(and(eq(ListingRevisions.ListingId, ListingId), eq(ListingRevisions.Id, Rev.Id)))
    await Tx.update(Listings).set({ Status: "Published", PublishedRevisionId: Rev.Id, PendingRevisionId: null, PublishedAt: L.PublishedAt ?? sql`now()` })
      .where(and(eq(Listings.TenantId, TenantId), eq(Listings.Id, ListingId)))
    if (!Old || Old.Fields.PriceMinor !== Rev.Fields.PriceMinor) {
      await Tx.insert(ListingPriceChanges).values({ TenantId, ListingId, OldMinor: Old?.Fields.PriceMinor ?? null, NewMinor: Rev.Fields.PriceMinor })
    }
  })
}
```

## Verify

- [ ] `[M]` An expired or rejected listing returns 404 on the public page and is absent from search.
- [ ] `[S]` Editing a published listing leaves the public price unchanged until approval.
- [ ] `[S]` Approving a stale revision number returns 409.
- [ ] `[S]` The same address and specs from two accounts are flagged and linked.
- [ ] `[A]` Re-importing the same agency feed changes nothing.

## Pitfalls

- **Editing the live row directly** → unreviewed prices and photos go public → pending revision.
- **Price history derived from audit logs** → slow and fragile badges → dedicated history table.
- **Sorting by `UpdatedAt`** → any edit bumps the listing → `PublishedAt` / `BumpedAt`.
- **Hard-blocking duplicates by fingerprint** → legitimate listings in the same tower rejected → flag for review.

## Related

`backend/data/search.md` · `backend/files/uploads.md` · `backend/auth/rbac.md` · `backend/reliability/rate-limit.md` · `backend/files/import-export.md` · `domains/real-estate/units-inventory.md`
