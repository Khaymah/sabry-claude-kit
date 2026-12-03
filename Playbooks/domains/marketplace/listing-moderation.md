# Listing moderation

- **Situation:** vendors submit products or listings that need review before going live, a moderation queue, banned items and words, rejection reasons, the vendor edits an approved listing (price, title, photos), reports from customers, "the vendor changed the photos after approval".
- **Skip when:** only staff create listings; or the marketplace publishes everything and only reacts to reports (then keep only the report and takedown parts).
- **Decision:** the live listing and the version under review are separate: a vendor's edit creates a new `ListingRevisions` row that goes to the queue while the last approved revision stays live, and only sensitive fields (title, description, images, category, brand) need review; price and stock changes apply at once within guard rails.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Review queue with approve or reject, reason, live only after approval |
| Standard | Revisions on edit, field-level review rules, automated pre-checks, claim-based queue, customer reports |
| Advanced | Image and text classifiers, trusted-vendor fast path, SLA and reviewer quality sampling |

## Rules

### Minimum — always, never cut

- Customers see only listings whose current revision is `Approved` and whose vendor is approved (`domains/marketplace/vendor-onboarding.md`); the public query filters both.
- Review decisions are guarded updates `WHERE "Status" = 'Pending'`; a decision stores reviewer, reason code, free text and time (`backend/data/audit-log.md`).
- Rejection reasons are a fixed list (prohibited item, wrong category, misleading claim, low-quality images, IP infringement, other) shown to the vendor with the text.
- Vendor input is rendered as text, never HTML; descriptions are sanitised on save (`security/injection.md`) and bounded at the edge (title ≤ 200 chars, description ≤ 20,000, at most 12 images through `backend/files/uploads.md`).
- Every query and UPDATE carries `TenantId`; a vendor edits only listings whose `VendorId` is his (from the session, checked in the same `WHERE`), and another vendor's listing id → 404. Review actions need a server-checked moderator permission.

### Standard — adds

- `Listings(Id, VendorId, LiveRevisionId, Status)` and `ListingRevisions(Id, ListingId, Data, Status, SubmittedAt, ReviewedBy)`; approving a revision sets `LiveRevisionId` to it in the same transaction.
- A new edit while a revision is pending replaces that pending revision (one pending per listing: partial unique index), so the queue never holds stale versions.
- Field rules: changes to price within ±50% of the live price (config) and stock apply without review; a larger price jump, any title, description, image, category or brand change creates a revision.
- Pre-checks run before a revision enters the queue: banned words list (Arabic and English, normalised as in `backend/data/search.md`), required images, category attributes, duplicate image hash of another vendor's listing.
- Queue: reviewers claim items with a guarded update `WHERE "ClaimedBy" IS NULL OR "ClaimedAt" < now() - interval '15 minutes'`, so two reviewers do not review the same item and abandoned claims return.
- Customer reports go to a separate queue; N reports from distinct customers within 24 h (default 3) hide the listing pending review.
- Takedown of a live listing hides it at once; orders already placed continue; the vendor is notified with the reason.

### Advanced — adds

- Classifier scores (prohibited items, adult content, counterfeit risk) are stored on the revision and order the queue; they never approve on their own unless the owner sets a rule for trusted vendors.
- Trusted vendors (history above thresholds) get post-moderation: edits go live and are sampled for review.
- Reviewer quality: a share of decisions is re-reviewed; disagreement rates per reviewer are reported.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Vendor edits the title of an approved listing | Old title stays live; new revision `Pending`; customers never see the unreviewed title |
| Vendor submits a second edit while the first is pending | The pending revision is replaced; the queue shows one item with the latest data |
| Price changed from 500.00 to 50.00 | Over the ±50% rule → revision for review; live price unchanged until approved |
| Two reviewers open the same item | Claim update lets one through; the other gets the next item |
| Reviewer approves a revision that the vendor replaced a second ago | Guarded update on that revision's `Pending` status fails: `409 REVISION_SUPERSEDED` (default code; keep the project's) |
| Banned word written with Arabic letter variants or diacritics ("سلاح" vs "سِلاح") | Normalised before matching; blocked at pre-check |
| Same image as another vendor's listing | Flagged as possible copy for the reviewer; not auto-rejected |
| Vendor suspended with 200 live listings | All hidden by the vendor filter in the public query; nothing rewritten per listing |
| Old listings created before moderation existed | Treated as approved revisions by a migration; their next sensitive edit goes through review |
| Vendor B submits an edit for vendor A's listing id | `404 NOT_FOUND`; no revision created |
| Data at 100×: 2M listings, 50k pending revisions | Queue reads partial index `(TenantId, Priority DESC, SubmittedAt) WHERE "Status" = 'Pending'`, 20 per page; public reads only `LiveRevisionId` data, cached or denormalised into the search index |
| Twice / parallel: vendor double-submits the same edit | One pending revision per listing (partial unique index); the second replaces the first with identical data |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ApproveRevision(Ctx: TCtx, RevisionId: string) {
  RequirePermission(Ctx, "Listings.Moderate")
  const { TenantId, UserId: ReviewerId } = Ctx
  return db.transaction(async (Tx) => {
    const [Rev] = await Tx.update(ListingRevisions)
      .set({ Status: "Approved", ReviewedBy: ReviewerId, ReviewedAt: sql`now()` })
      .where(and(eq(ListingRevisions.Id, RevisionId), eq(ListingRevisions.TenantId, TenantId), eq(ListingRevisions.Status, "Pending"), eq(ListingRevisions.ClaimedBy, ReviewerId)))
      .returning()
    if (!Rev) throw new AppError("REVISION_SUPERSEDED", 409)
    await Tx.update(Listings).set({ LiveRevisionId: Rev.Id, Status: "Live" })
      .where(and(eq(Listings.Id, Rev.ListingId), eq(Listings.TenantId, TenantId)))
    await Tx.insert(Outbox).values({ TenantId, AggregateId: Rev.ListingId, Topic: "ListingPublished", Payload: { ListingId: Rev.ListingId, RevisionId: Rev.Id } })
    return Rev
  })
}

export async function SubmitEdit(TenantId: string, VendorId: string, ListingId: string, Data: TListingData) {
  const [Owned] = await db.select({ Id: Listings.Id }).from(Listings)
    .where(and(eq(Listings.Id, ListingId), eq(Listings.TenantId, TenantId), eq(Listings.VendorId, VendorId)))
  if (!Owned) throw new AppError("NOT_FOUND", 404)
  return db.insert(ListingRevisions).values({ TenantId, ListingId, VendorId, Data, Status: "Pending", SubmittedAt: sql`now()` })
    .onConflictDoUpdate({ target: [ListingRevisions.TenantId, ListingRevisions.ListingId], targetWhere: sql`"Status" = 'Pending'`, set: { Data, SubmittedAt: sql`now()`, ClaimedBy: null } })
    .returning()
}
```

The outbox event updates the search index (`domains/marketplace/search-ranking.md`). `SubmitEdit` checks ownership first (`VendorId` from the session) and relies on the partial unique index `(TenantId, ListingId) WHERE "Status" = 'Pending'`; a replaced revision clears `ClaimedBy`, so a reviewer looking at the old data cannot approve it.

Other stacks: the same partial unique index and guarded status update.

## Verify

- [ ] `[M]` A listing with only a pending revision never appears in public endpoints or search.
- [ ] `[S]` Editing an approved title keeps the old title live until approval.
- [ ] `[S]` Approving a superseded revision returns 409.
- [ ] `[S]` Three reports from distinct customers in 24 h hide the listing.
- [ ] `[A]` Trusted-vendor edits go live and a sampled share lands in the queue.

## Pitfalls

- **Editing the live row in place** → unreviewed content goes live → revisions.
- **Every price change in the queue** → reviewers drown, vendors can't run sales → field rules.
- **Banned-word match on raw text** → bypassed with diacritics or letter variants → normalise first.

## Related

`domains/marketplace/vendor-onboarding.md` · `domains/marketplace/search-ranking.md` · `backend/data/search.md` · `backend/data/audit-log.md` · `backend/files/uploads.md` · `backend/auth/rbac.md`
