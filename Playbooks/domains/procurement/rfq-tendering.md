# RFQs and sealed tenders (procurement)

- **Situation:** our purchasing department asks suppliers for prices (طلب عروض اسعار): "three quotes above 20,000", sealed tenders above a higher limit (مظاريف مغلقة), a closing date and time, the opening session (جلسة فتح المظاريف) with a committee, comparing compliant quotes, awarding to someone other than the cheapest, splitting lines between suppliers, "the buyer told his friend the other prices", "a quote arrived after the deadline", two suppliers owned by the same person.
- **Skip when:** we are the bidder, or a construction bid package to subcontractors (`domains/construction/tenders-bids.md`); a marketplace where buyers and vendors are both customers (`domains/marketplace/rfq-b2b.md`); purchases under the direct-purchase band (`domains/procurement/purchase-requisitions.md`).
- **Decision:** the purchase method comes from the value band of the requisition (direct, three quotes, sealed tender); suppliers submit through their own invitation, a submission is accepted only while the locked RFQ row is `Open` and the database's `now()` is before `ClosesAt`, and for a sealed RFQ no query returns a price to anyone, admins included, until a quorum of committee members who declared no conflict has opened it after closing; the opening and every award are audited, and an award converts quoted lines to PO lines once. Bands, quorum and codes are defaults when the project has none and the owner's procurement rules win; the server-side deadline, sealed reads, one award per line and the tenant and supplier scope are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Quotes from invited suppliers before a deadline, comparison, award to PO |
| Standard | Value bands, sealed tenders, opening quorum, conflict declarations, non-lowest justification, split award |
| Advanced | Two-envelope (technical then financial), encrypted sealed amounts, public-sector rules, reverse auction |

## Rules

### Minimum — always, never cut

- Tables follow `domains/marketplace/rfq-b2b.md` with `SupplierId` in place of `VendorId`, no rounds, and the `Opened` status added: `Rfqs(Id, TenantId, Number, RequisitionId, Status, Sealed, Currency, ClosesAt, OpenedAt, MinQuotes, MinOpeners)`, `RfqLines`, `RfqInvites(TenantId, RfqId, SupplierId)`, `Quotes(Id, TenantId, RfqId, SupplierId, Version, Status, ValidUntil, TotalMinor, Sha256, SubmittedAt, EvidenceFileId)` with one live quote per supplier (partial unique `(TenantId, RfqId, SupplierId) WHERE "Status" = 'Submitted'`), `QuoteLines(TenantId, QuoteId, RfqLineId, UnitPriceMinor, Quantity)`, `RfqAwards` unique `(TenantId, RfqLineId)`; RFQ statuses `Draft → Open → Closed → Opened → Awarded | Cancelled`; quotes `Submitted → Superseded | Withdrawn | Awarded | Lost`.
- Submit locks the RFQ row with `TenantId` and the invite, and checks `"Status" = 'Open' AND now() < "ClosesAt"` in SQL; late → `409 RFQ_CLOSED`, whatever the closing job or any clock outside the database says (`backend/reliability/clock-skew.md`).
- Totals are computed on the server from quote lines in integer minor units; every line belongs to the RFQ and appears once.
- Sealed: until `Opened`, list and detail queries select supplier names, submission times and version counts only; price columns are not in the `SELECT` for any role, and exports, reports and search indexes read through the same query.
- A supplier reads only its own quotes through its invitation; an uninvited RFQ or another supplier's quote → `404`. Staff routes filter by `TenantId`.
- Opening is a guarded `Closed → Opened` (or `Open` past `ClosesAt`) update by committee members, written to the audit log with the time, the openers and each quote's id, version and stored hash (`backend/data/audit-log.md`).

### Standard — adds

- Method bands are dated rows `ProcurementMethods(TenantId, MinAmountMinor, Method, MinQuotes, ValidFrom)` (defaults: under 20,000.00 EGP direct; from 20,000 three quotes; from 500,000 sealed tender), chosen from the requisition's approved estimate when the RFQ is created and stored on it.
- `RfqCommittee(TenantId, RfqId, UserId, CanOpen, DeclaredAt, HasConflict)`: members sign a conflict-of-interest declaration per RFQ before seeing anything; a member with a declared link to an invited supplier is removed (`domains/procurement/vendor-management.md`); the requester may sit on the technical evaluation but is never one of the openers.
- Opening needs `MinOpeners` (default 2) distinct eligible members: each confirmation is an `RfqOpeningConfirmations` row unique per `(TenantId, RfqId, UserId)`, and the confirmation that reaches the quorum flips the status in the same transaction.
- Quotes typed by a buyer from paper or email are allowed only on unsealed RFQs, with the supplier's document attached (`EvidenceFileId`) and the received time; for a sealed paper tender, envelopes are logged unopened on receipt and amounts are entered after opening by two members.
- Deadline changes only before `ClosesAt`, audited, sent to every invitee; clarification answers go to all invitees without naming the asker.
- Fewer than `MinQuotes` valid quotes at opening: award needs a single-source justification approved one level above the normal award level, or the RFQ is re-issued.
- Evaluation is compliance first, then price: the award goes to the lowest compliant quote per line or lot; any other choice needs a written reason and an approval (`backend/workflows/approvals.md`). Linked suppliers (same tax number, bank account, phone or address key) are flagged to the committee.
- Award checks `ValidUntil >= today` in the tenant zone (`409 QUOTE_EXPIRED`) and creates PO lines from the stored quote lines; losing suppliers get "not selected", never the winning price unless the owner's rules publish it.

### Advanced — adds

- Two envelopes: technical results are locked before the financial opening; financial amounts of failed bidders stay sealed for good.
- Sealed amounts encrypted per RFQ with a key released by a separate service only after `ClosesAt` and quorum (`security/encryption-at-rest-key-rotation.md`), so a database dump before opening shows no prices.
- Public bodies follow the government procurement law (Egypt: Law 182 of 2018 and its regulations) as dated rows confirmed with the owner's lawyer.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Quote submitted at `ClosesAt` + 1 s, closing job not yet run | `409 RFQ_CLOSED`: the check is `now() < "ClosesAt"` on the locked row |
| Tenant admin opens the sealed RFQ before closing, or calls the export | Names, times, version counts; no amount fields in the response or file |
| One committee member clicks Open after closing, quorum 2 | Confirmation stored, status stays `Closed`; prices still hidden until the second distinct member confirms |
| Same member confirms twice | Unique `(TenantId, RfqId, UserId)`: no second confirmation; quorum not reached by one person |
| Member who declared a link to an invited supplier tries to open | `403 CONFLICT_OF_INTEREST`; audited |
| Only 2 valid quotes on a three-quote RFQ | Award blocked until a single-source justification is approved one level up → else `409 MIN_QUOTES_NOT_MET` |
| Buyer awards the second-cheapest without a reason | `400 VALIDATION_FAILED` on `Reason`; with a reason, routed for approval |
| Two invited suppliers share a bank account | Both flagged `LinkedSuppliers` on the comparison; the committee decides, recorded |
| Supplier B requests supplier A's quote id or an RFQ it was not invited to | `404 QUOTE_NOT_FOUND` / `404 RFQ_NOT_FOUND` |
| Quote with a line of another RFQ, a line twice, or a negative price | `400 VALIDATION_FAILED` naming the line |
| Data at 100×: 5,000 open RFQs, a tender of 3,000 lines × 40 suppliers | Comparison: live quotes by `("TenantId", "RfqId", "Status")`, their lines by `("TenantId", "QuoteId")`, grouped by `RfqLineId` in one query; supplier feed by `("TenantId", "SupplierId", "RfqId")` invites |
| Twice / parallel: supplier double-submits at 11:59:59 | The RFQ lock serialises them; the second supersedes the first; one live quote, both before the deadline |
| Twice / parallel: two buyers award line 3 | Unique `(TenantId, RfqLineId)` on `RfqAwards`: one award, one PO line; the other `409 ALREADY_AWARDED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ConfirmOpening(Ctx: TCtx, RfqId: string) {
  return db.transaction(async (Tx) => {
    const [Rfq] = await Tx.select({ Status: Rfqs.Status, MinOpeners: Rfqs.MinOpeners, Due: sql<boolean>`now() >= ${Rfqs.ClosesAt}` }).from(Rfqs)
      .where(and(eq(Rfqs.TenantId, Ctx.TenantId), eq(Rfqs.Id, RfqId))).for("update")
    if (!Rfq) throw new AppError("RFQ_NOT_FOUND", 404)
    if (Rfq.Status === "Opened" || Rfq.Status === "Awarded") return { Opened: true }
    if (!Rfq.Due || (Rfq.Status !== "Open" && Rfq.Status !== "Closed")) throw new AppError("RFQ_NOT_CLOSED", 409)
    const [Member] = await Tx.select({ HasConflict: RfqCommittee.HasConflict }).from(RfqCommittee)
      .where(and(eq(RfqCommittee.TenantId, Ctx.TenantId), eq(RfqCommittee.RfqId, RfqId), eq(RfqCommittee.UserId, Ctx.UserId),
        eq(RfqCommittee.CanOpen, true), isNotNull(RfqCommittee.DeclaredAt)))
    if (!Member) throw new AppError("NOT_A_COMMITTEE_MEMBER", 403)
    if (Member.HasConflict) throw new AppError("CONFLICT_OF_INTEREST", 403)
    await Tx.insert(RfqOpeningConfirmations).values({ TenantId: Ctx.TenantId, RfqId, UserId: Ctx.UserId }).onConflictDoNothing()
    const [Count] = await Tx.select({ N: sql<number>`count(*)::int` }).from(RfqOpeningConfirmations)
      .where(and(eq(RfqOpeningConfirmations.TenantId, Ctx.TenantId), eq(RfqOpeningConfirmations.RfqId, RfqId)))
    if (Count.N < Rfq.MinOpeners) return { Opened: false, Confirmations: Count.N }
    await Tx.update(Rfqs).set({ Status: "Opened", OpenedAt: sql`now()` })
      .where(and(eq(Rfqs.TenantId, Ctx.TenantId), eq(Rfqs.Id, RfqId), inArray(Rfqs.Status, ["Open", "Closed"])))
    const Live = await Tx.select({ Id: Quotes.Id, Version: Quotes.Version, Sha256: Quotes.Sha256 }).from(Quotes)
      .where(and(eq(Quotes.TenantId, Ctx.TenantId), eq(Quotes.RfqId, RfqId), eq(Quotes.Status, "Submitted")))
    await WriteAudit(Tx, { TenantId: Ctx.TenantId, ActorId: Ctx.UserId, Action: "Rfq.Opened", EntityType: "Rfq", EntityId: RfqId, Changes: { Quotes: Live } })
    return { Opened: true, Confirmations: Count.N }
  })
}

export const QuoteListForStaff = (TenantId: string, RfqId: string) => db.execute<{ SupplierId: string; Version: number; SubmittedAt: string; TotalMinor: string | null }>(sql`
  SELECT Q."SupplierId", Q."Version", Q."SubmittedAt",
    CASE WHEN R."Sealed" = false OR R."Status" IN ('Opened', 'Awarded') THEN Q."TotalMinor"::text END AS "TotalMinor"
  FROM "Quotes" Q JOIN "Rfqs" R ON R."TenantId" = Q."TenantId" AND R."Id" = Q."RfqId"
  WHERE Q."TenantId" = ${TenantId} AND Q."RfqId" = ${RfqId} AND Q."Status" IN ('Submitted', 'Awarded', 'Lost')
  ORDER BY Q."SubmittedAt"`)
```

`Sha256` is the hash of the quote's canonical lines, stored at submit, so a later change of a stored amount is visible against the opening audit. The sealed decision is made in SQL from the row's own status, so no caller can ask for prices early. Line details for staff use the same `CASE`. The supplier's submit follows `rfq-b2b.md`'s locked insert with `now() < "ClosesAt"`.

## Verify

- [ ] `[M]` A quote one second after `ClosesAt` by the database clock gets 409.
- [ ] `[M]` `grep` every query on `Quotes` and `QuoteLines`: price columns only behind the sealed `CASE` or an `Opened` check.
- [ ] `[S]` One member confirming twice never opens a quorum-2 RFQ; two members do, with one audit row.
- [ ] `[S]` A declared conflict blocks opening and evaluation for that member.
- [ ] `[S]` Awarding a non-lowest compliant quote without a reason returns 400.
- [ ] `[A]` A database dump taken before opening contains no readable sealed amounts.

## Pitfalls

- **Sealed prices hidden in the UI only** → the API or an export leaks them → do not select them.
- **One admin can open alone, or before closing** → prices leak to a favoured supplier → quorum after `ClosesAt`, audited.
- **Buyer types quotes for a sealed tender** → the sealing is fiction → supplier submission or logged envelopes opened in session.

## Related

`domains/marketplace/rfq-b2b.md` · `domains/construction/tenders-bids.md` · `domains/procurement/purchase-requisitions.md` · `domains/procurement/vendor-management.md` · `backend/workflows/approvals.md` · `backend/data/audit-log.md`
