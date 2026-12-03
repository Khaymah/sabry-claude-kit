# Vendor onboarding and KYC

- **Situation:** sellers sign up to the marketplace, submit commercial register, tax card, national ID, bank details, store info; admins review, request changes, approve or reject; documents expire; "a vendor sold before being approved", vendor changes legal details after approval.
- **Skip when:** vendors are added by staff only, from contracts signed offline, with no self-service or review flow.
- **Decision:** a vendor moves through one guarded state machine (`Draft → Submitted → InReview → ChangesRequested | Approved | Rejected`, then `Approved → Suspended`), each document is its own versioned row with its own review status, and selling and payouts are gated by the state and the documents at the moment they happen, so an unapproved or lapsed vendor can neither list nor be paid.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Sign-up form, admin approve or reject, documents stored privately |
| Standard | Per-document review, changes requested, re-submission, expiry, suspension, audit |
| Advanced | Verification provider (ID or company registry), risk scoring, tiered limits by KYC level |

## Rules

### Minimum — always, never cut

- Documents go to private storage with type checked by content (`backend/files/uploads.md`); national ID and tax numbers are encrypted at rest and masked in lists and logs.
- A vendor that is not `Approved` cannot publish listings, receive orders or payouts; checked in the listing publish, checkout and payout queries, not only in the UI.
- Every query and UPDATE carries `TenantId`; a vendor user reads only his own vendor's documents (id from the session), and another vendor's document or vendor id → 404. Review actions need a server-checked reviewer permission. Edge bounds: store name ≤ 120 chars, document numbers ≤ 40 chars of the expected format, files PDF/JPEG/PNG ≤ 10 MB, `ExpiresOn` a real date within 30 years.
- State changes are guarded updates (`UPDATE … WHERE "Status" = <expected>`); an illegal transition is `409 INVALID_TRANSITION` (default code; keep the project's).
- Every review action stores reviewer, decision, reason and time (`backend/data/audit-log.md`); rejection and change requests show the reason to the vendor.

### Standard — adds

- `VendorDocuments(VendorId, Type, FileId, Number, ExpiresOn, Version, Status, ReviewedBy, Reason)`; re-upload creates a new version; the vendor can be approved only when every required type has an `Approved` version that is unexpired.
- Required documents depend on vendor type (individual, sole proprietorship, company) and are configuration rows with an effective date, never code. Usual Egypt starting list, to confirm with the owner's lawyer or accountant before go-live: national ID, commercial register (سجل تجاري), tax card (بطاقة ضريبية), and VAT registration when applicable.
- Reviewers cannot review a vendor they created or are linked to; approval of high-risk categories needs a second reviewer (`backend/auth/rbac.md`).
- `ChangesRequested` lists the exact documents or fields to fix; re-submission returns the vendor to `Submitted` and only the changed items need review again.
- After approval, edits to legal name, tax number, or bank details create a pending change that needs review; the approved values stay in force until then. Bank details follow the cooling period of `domains/fintech/payouts.md`.
- A daily job (Cairo) warns 30 and 7 days before a document expires and suspends selling the day after; listings become hidden, open orders continue, payouts pause.
- Commercial register and tax numbers are unique per tenant among active vendors; a duplicate is flagged to the reviewer, not auto-rejected (branches of one company exist).

### Advanced — adds

- Verification provider checks (ID liveness, company registry lookup) run as jobs; their result is evidence for the reviewer, never an auto-approval unless the owner sets that rule.
- KYC levels set limits: monthly sales cap and payout cap per level; crossing a cap requires the next level's documents.
- Risk score from signals (new bank account, mismatched names, high-risk category) routes vendors to senior reviewers.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Vendor publishes a listing while `Submitted` | `403 VENDOR_NOT_APPROVED` (default code; keep the project's); listing stays draft |
| Two reviewers approve and reject the same vendor at once | First guarded update wins; second gets `409 INVALID_TRANSITION` with the current state |
| Vendor uploads a new tax card while `InReview` | New version `Pending`; the reviewer sees the latest; approving an old version is refused |
| Commercial register expires 2026-12-31 | Valid through that Cairo day; suspended on 2027-01-01 by the job; renewed upload plus approval restores selling |
| Approved vendor changes legal name | Pending change; invoices and payouts keep the approved name until review approves the change |
| Same tax number on another vendor | Flagged for review with a link to the other vendor; not blocked automatically |
| Rejected vendor signs up again with the same phone | Allowed only after the cooldown the owner sets; the old record and reason are shown to the reviewer |
| A new required document type is added for all vendors | Existing approved vendors get a deadline; no mass suspension on the day of the change |
| Vendor A requests `/vendor-documents/:id` of vendor B | `404`; the lookup carries `TenantId` and the session's `VendorId`; no signed URL minted |
| Data at 100×: 50k vendors in the review queue | Queue keyset-paginated 50 at a time on `(TenantId, Status, SubmittedAt, Id)`; documents loaded for one vendor on open; expiry job pages by partial index `(ExpiresOn) WHERE "Status" = 'Approved'` |
| Twice / parallel: the vendor double-clicks "submit for review" | Guarded `Draft → Submitted`; the second is a no-op returning the current state |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ApproveVendor(Ctx: TCtx, VendorId: string, Today: string) {
  RequirePermission(Ctx, "Vendors.Review")
  const { TenantId, UserId: ReviewerId } = Ctx
  return db.transaction(async (Tx) => {
    const [V] = await Tx.select().from(Vendors).where(and(eq(Vendors.Id, VendorId), eq(Vendors.TenantId, TenantId))).for("update")
    if (!V) throw new AppError("VENDOR_NOT_FOUND", 404)
    if (V.CreatedBy === ReviewerId) throw new AppError("REVIEWER_CONFLICT", 403)
    const Missing = await Tx.execute<{ Type: string }>(sql`
      SELECT R."Type" FROM "RequiredVendorDocuments" R
      WHERE R."TenantId" = ${TenantId} AND R."VendorType" = ${V.Type}
        AND NOT EXISTS (SELECT 1 FROM "VendorDocuments" D WHERE D."TenantId" = ${TenantId} AND D."VendorId" = ${VendorId} AND D."Type" = R."Type"
          AND D."Status" = 'Approved' AND (D."ExpiresOn" IS NULL OR D."ExpiresOn" >= ${Today}::date))`)
    if (Missing.length) throw new AppError("DOCUMENTS_INCOMPLETE", 409, { Types: Missing.map((M) => M.Type) })
    const [Approved] = await Tx.update(Vendors).set({ Status: "Approved", ApprovedBy: ReviewerId, ApprovedAt: sql`now()` })
      .where(and(eq(Vendors.Id, VendorId), eq(Vendors.TenantId, TenantId), eq(Vendors.Status, "InReview"))).returning()
    if (!Approved) throw new AppError("INVALID_TRANSITION", 409, { Current: V.Status })
    await Tx.insert(AuditLogs).values({ TenantId, ActorId: ReviewerId, Action: "VendorApproved", EntityType: "Vendor", EntityId: VendorId })
    return Approved
  })
}
```

`Today` is the Cairo date. The document check and the status change share the vendor row lock, so a document rejected in parallel cannot slip through.

Other stacks: the same `NOT EXISTS` query and guarded update.

## Verify

- [ ] `[M]` A non-approved vendor cannot publish, sell or be paid, tested through the API, not the UI.
- [ ] `[M]` ID and tax numbers are masked in list endpoints and logs.
- [ ] `[S]` Approval fails when one required document is expired or pending.
- [ ] `[S]` An approved vendor's bank change does not affect payouts until reviewed and cooled.
- [ ] `[A]` A vendor over its KYC level's monthly cap cannot receive new orders until upgraded.

## Pitfalls

- **One `IsApproved` boolean** → no record of what was checked, re-review impossible → states and per-document versions.
- **Gate in the UI only** → API calls from unapproved vendors succeed → gate in queries.
- **Editing approved legal data in place** → invoices issued under unverified names → pending change.

## Related

`domains/marketplace/listing-moderation.md` · `domains/marketplace/vendor-payouts.md` · `domains/fintech/payouts.md` · `backend/files/uploads.md` · `backend/data/audit-log.md` · `backend/auth/rbac.md` · `backend/data/time-zones.md` · `domains/egypt/national-id.md`
