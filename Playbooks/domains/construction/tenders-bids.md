# Tenders and bids

- **Situation:** construction tendering (المناقصات والعطاءات) on both sides: pricing a tender we submit to a client (cost build-up per BOQ item, supplier and subcontractor quotes, overhead and profit, bid bond, deadline), and inviting subcontractors to bid on a package and comparing their bids (تفريغ العطاءات / المقارنة الفنية والمالية), sealed until the closing time, award; "حد شاف الاسعار قبل الفتح", "العطاء وصل بعد الميعاد".
- **Skip when:** prices are negotiated directly with one subcontractor and no comparison or sealed process is needed: the subcontract BOQ is entered as in `domains/construction/projects-boq.md`. Sales quotes to retail customers are `domains/crm/quotes-approvals.md`.
- **Decision:** a tender we submit is priced in versions and the version marked `Submitted` is frozen with its document hash and becomes, if won, the contract BOQ by copy; a bid package we issue accepts bids only while the database clock is before `ClosesAt` (checked inside the insert), keeps each bidder's revisions as versions, and returns no bid amount to anyone, admins included, until the package is formally opened after closing. Markup order, opening rules, award approvals and codes the owner or the procurement rules state win over these defaults; the sealed check, the server-side deadline, integer money and the tenant and bidder scope are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A tender register with deadlines, priced BOQ and result |
| Standard | Cost build-up with quotes and markups, submitted versions, sealed subcontractor bid packages with comparison and award |
| Advanced | Opening committees, technical scoring before financial opening, bid analytics across tenders, public-procurement rules |

## Rules

### Minimum — always, never cut

- `Tenders (TenantId, Number, ClientName, Title, ClosesAt timestamptz, Status, BidBondGuaranteeId, SubmittedVersionId, Version)`; `Status` `Identified → Pricing → Submitted → Won | Lost | Withdrawn | Cancelled`. `ClosesAt` is entered as Cairo local time and stored as an instant (`backend/data/time-zones.md`).
- Pricing versions `TenderVersions (TenderId, VersionNo, BoqVersionId, Status, DocumentHash)`; marking one `Submitted` freezes it and its BOQ (`domains/construction/projects-boq.md`); a second submitted version on the same tender replaces the pointer and keeps the history.
- Winning creates the work contract and copies the **submitted** version's items into its `Contract` BOQ version in one transaction; later pricing drafts never reach the contract.
- `BidPackages (TenantId, ProjectId, Title, ClosesAt, Status, OpenedAt, OpenedBy)`, `Status` `Draft → Open → Closed → Opened → Awarded | Cancelled`; `Bids (TenantId, PackageId, BidderId, VersionNo, TotalMinor, SubmittedAt)` with lines per `ItemKey`, unique `(TenantId, PackageId, BidderId, VersionNo)`.
- A bid insert carries the deadline in SQL: `INSERT … SELECT … WHERE "Status" = 'Open' AND clock_timestamp() < "ClosesAt"` (`now()` is the transaction's start time, so a transaction opened at 11:59:59 would still pass at 12:00:05); nothing inserted → `409 BID_CLOSED`. The app server's clock is never the judge (`backend/reliability/clock-skew.md`).
- Until `Status = 'Opened'`, every query that lists or reads bids returns bidder names, submission times and version counts only; amounts and line prices are not selected at all, for every role.
- A bidder reads and writes only his own bids, through his invitation; another bidder's bid or an uninvited package is `404`. Every query filters `TenantId`.

### Standard — adds

- Cost build-up per tender item: material, labour, equipment and subcontract cost from quotes (`TenderQuotes (Package, SupplierId, AmountMinor, ValidUntil)`), then markups in basis points applied in the owner's stated order (default: overhead on cost, then profit on cost plus overhead), rounded half-up once per item rate.
- A quote whose `ValidUntil` is before the tender's `ClosesAt` is flagged on the pricing screen; it is not dropped silently.
- Bid revisions before closing are new versions; the latest version at `ClosesAt` is the bid. Withdrawal before closing is a version with `Withdrawn = true`.
- Opening: only after `ClosesAt`, by a user with `bids.open`, recorded with time and user; `Closed → Opened` is a guarded update.
- Comparison by `ItemKey`: each bidder's own total, plus a normalised total where a missing item is priced at the highest other bid for it; arithmetic errors (line total ≠ qty × rate) are recomputed from the rate and shown, as procurement practice requires; confirm the correction rule with the owner.
- Award creates the subcontract `WorkContract` (`Direction = 'Payable'`) from the awarded bid's lines; award approval follows `backend/workflows/approvals.md`.
- Bid bonds we issue and receive are guarantees with `Kind = 'BidBond'` (`domains/construction/retention-bonds.md`); losing releases them.

### Advanced — adds

- Two-envelope packages: technical scores are recorded and locked before financial opening; only technically passed bidders' amounts are opened.
- Opening by a committee: `Opened` needs N distinct openers; each opener is recorded.
- Public tenders follow procurement-law rules (bid bond percentages, opening sessions, award notices) kept as dated rows confirmed with the owner's lawyer.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Closing time 12:00 Cairo, bid arrives at 12:00:01 by the database clock | `409 BID_CLOSED`; the bidder's laptop clock is irrelevant |
| Admin calls the bids list before opening | Names, times and version counts only; no amount fields in the response |
| Bidder revises his bid three times before closing | Versions 1–3 kept; version 3 is compared |
| Bid lines with qty × rate ≠ the line total the bidder typed | Recomputed from qty and rate; the difference is shown on the comparison |
| Bidder omits 12 items | Own total as submitted; normalised total adds those items at the highest other bid's rate |
| Cost 1,000.00/م3, overhead 8%, profit 10% | Rate 1,188.00 with the default compounding order; 1,180.00 if the owner adds both on cost |
| Tender won after pricing version 5 was drafted but version 4 was submitted | Contract BOQ copied from version 4 |
| Bidder requests another bidder's bid id or an uninvited package | `404 BID_NOT_FOUND` / `404 PACKAGE_NOT_FOUND` |
| Bid total `"-1"`, 25 digits, or 20,000 lines on a 5,000-item package | `400 VALIDATION_FAILED` (lines limited to the package's items) |
| Data at 100×: 200 bidders × 5,000 items | Comparison is one grouped query by `ItemKey` on index `(PackageId, ItemKey)`; the screen pages by section |
| Twice / parallel: the close job and a last-second submission race | The submission's own `clock_timestamp() < "ClosesAt"` decides; no bid enters after closing whatever the job's timing |
| Twice / parallel: two users press "open" | Guarded `UPDATE … WHERE "Status" = 'Closed' AND clock_timestamp() >= "ClosesAt"`: one opens, the other gets `409 PACKAGE_NOT_CLOSED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function SubmitBid(Tx: TTx, TenantId: string, BidderId: string, PackageId: string, TotalMinor: bigint) {
  const Inserted = await Tx.execute<{ Id: string; VersionNo: number }>(sql`
    INSERT INTO "Bids" ("TenantId", "PackageId", "BidderId", "VersionNo", "TotalMinor", "SubmittedAt")
    SELECT P."TenantId", P."Id", ${BidderId},
      coalesce((SELECT max("VersionNo") FROM "Bids" WHERE "TenantId" = ${TenantId} AND "PackageId" = P."Id" AND "BidderId" = ${BidderId}), 0) + 1,
      ${TotalMinor}, clock_timestamp()
    FROM "BidPackages" P
    JOIN "BidInvitations" I ON I."TenantId" = P."TenantId" AND I."PackageId" = P."Id" AND I."BidderId" = ${BidderId}
    WHERE P."TenantId" = ${TenantId} AND P."Id" = ${PackageId} AND P."Status" = 'Open' AND clock_timestamp() < P."ClosesAt"
    RETURNING "Id", "VersionNo"`)
  if (Inserted.rows.length === 0) throw await BidRejection(Tx, TenantId, BidderId, PackageId)
  return Inserted.rows[0]
}

export async function ListBids(TenantId: string, PackageId: string) {
  const [Package] = await db.select({ Status: BidPackages.Status }).from(BidPackages)
    .where(and(eq(BidPackages.TenantId, TenantId), eq(BidPackages.Id, PackageId)))
  if (!Package) throw new AppError("PACKAGE_NOT_FOUND", 404)
  const Sealed = Package.Status !== "Opened" && Package.Status !== "Awarded"
  return db.select({
    BidderId: Bids.BidderId, VersionNo: Bids.VersionNo, SubmittedAt: Bids.SubmittedAt,
    ...(Sealed ? {} : { TotalMinor: Bids.TotalMinor }),
  }).from(Bids).where(and(eq(Bids.TenantId, TenantId), eq(Bids.PackageId, PackageId))).orderBy(Bids.BidderId, Bids.VersionNo)
}
```

`BidRejection` returns `404 PACKAGE_NOT_FOUND` when the bidder is not invited, else `409 BID_CLOSED`. The unique `(TenantId, PackageId, BidderId, VersionNo)` turns two simultaneous revisions from one bidder into one success and one retryable conflict (`23505`, read with `PgCode` (`backend/data/advisory-locks.md`)). Bid lines are inserted in the same transaction after the header; `ListBids` is for staff, while a bidder reads his own bid through a separate scoped query.

## Verify

- [ ] `[M]` A bid inserted one second after `ClosesAt` by the database clock is refused.
- [ ] `[M]` No endpoint returns an amount for a package that is not `Opened` (grep every query on `Bids`).
- [ ] `[S]` Winning copies the submitted version, not the latest draft.
- [ ] `[S]` Normalised totals price missing items at the highest other bid.
- [ ] `[A]` Financial amounts of technically failed bidders are never opened.

## Pitfalls

- **Deadline checked in the browser or app server** → late bids accepted near closing → `clock_timestamp()` in the insert.
- **Hiding amounts only in the UI** → anyone with the API sees prices before opening → do not select them.
- **Contract BOQ linked to the tender's live pricing** → later edits change a signed contract → copy the submitted version.

## Related

`domains/construction/projects-boq.md` · `domains/construction/retention-bonds.md` · `backend/data/time-zones.md` · `backend/reliability/clock-skew.md` · `backend/workflows/approvals.md` · `domains/crm/quotes-approvals.md`