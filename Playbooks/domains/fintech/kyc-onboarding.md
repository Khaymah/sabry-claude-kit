# Customer KYC and verification levels

- **Situation:** a fintech or wallet app verifying customers: national ID photos front and back, selfie and liveness, "التحقق من الهوية", KYC levels that unlock higher limits, rejected or expired verification, sanctions screening, "نفس الرقم القومي على حسابين".
- **Skip when:** the customers are marketplace sellers (`domains/marketplace/vendor-onboarding.md`); the app only stores a national ID number without verifying it (`domains/egypt/national-id.md`); a licensed partner (bank or e-money issuer) runs KYC end to end and we only receive its level.
- **Decision:** a customer's KYC level changes only through a guarded transition (reviewer or an owner-approved auto-rule) backed by insert-only check rows, and every money-moving action checks that level's limits inside its own transaction with an atomic counter. Levels, limits, required documents and retention periods are dated configuration rows confirmed with the owner, the licensed partner and the current CBE/FRA rules, never constants; names, status codes and response shape the project already uses win, while the tenant filter, atomic limit check and edge validation stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Phone-verified accounts with low limits, manual ID review by staff |
| Standard | A verification provider (OCR, liveness), several levels, screening, ID expiry |
| Advanced | Licensed e-money or lending, risk-based re-verification, four-eyes approvals, regulator exports |

A project that holds customer money uses Standard here whatever its overall level.

## Rules

### Minimum — always, never cut

- `KycProfiles (TenantId, CustomerId, Level, Status, Version)` unique `(TenantId, CustomerId)`; `KycChecks (TenantId, CustomerId, Kind, Provider, ProviderRef, Result, ExpiresAt, FileIds)` insert-only except the one `Pending → Pass | Fail` update (`WHERE "Result" = 'Pending'`), unique `(TenantId, Provider, ProviderRef)`; `ExpiresAt` is `NULL` for checks that do not expire.
- The national ID is validated and stored as `domains/egypt/national-id.md` says (encrypted value plus keyed hash). A second profile with the same hash in the tenant is `409 KYC_DUPLICATE_IDENTITY` and both go to review; the response never names the other account.
- ID and selfie images: JPEG or PNG by magic bytes, at most 5 MB, stored private, shown to reviewers only through short-lived signed URLs (`backend/files/uploads.md`, `backend/files/signed-urls-storage.md`). Never in logs, URLs or error messages.
- Level changes are one conditional `UPDATE … WHERE "Id" = $1 AND "TenantId" = $2 AND "Version" = $3`, by an actor holding `Kyc.Review` (`backend/auth/rbac.md`), written to the audit log with the checks relied on (`backend/data/audit-log.md`).
- Approval to a level requires every check that level lists in `KycRequirements` to be `Pass` and unexpired, read after the profile row is locked.
- Limits per level (`PerTxnMinor`, `DailyMinor`, `MonthlyMinor`, `MaxBalanceMinor`, `EffectiveFrom`) are checked in the debit or credit transaction by a conditional upsert on a per-customer daily total; over the limit is `409 KYC_LIMIT_EXCEEDED` with the level that would allow it.
- Provider webhooks are signature-verified and deduped by `ProviderRef`; a provider result is evidence. Auto-approval happens only under a rule the owner wrote down (for example liveness pass, ID match and clear screening).
- Rejection reasons shown to the customer are generic categories; a screening hit is never revealed to the customer.

### Standard — adds

- OCR name versus typed name is compared by `NameKeyV2` (the one fold function, `domains/egypt/arabic-text-search.md`); a mismatch goes to review, never overwrites what the customer typed.
- Sanctions and PEP screening runs at onboarding and when the list version changes; a hit sets `Status = 'OnHold'`, which freezes debits (`domains/fintech/wallets.md` `Frozen`), and a reviewer decides.
- ID expiry is stored as a `date`. A daily job (Cairo date, `backend/workflows/scheduled-jobs.md`) warns 30 days before and drops the level to the configured fallback on expiry; the balance is never seized, only operations above the fallback limits stop.
- Age is derived from the national ID birth date against the Cairo date; under the configured minimum age is rejected or routed to the owner's guardian flow.
- Verification attempts are rate-limited per customer per day (provider calls cost money): over the limit is `429` (`backend/reliability/rate-limit.md`).
- KYC evidence is kept for the retention period the regulator sets, even after account closure; a deletion request does not delete it inside that period (`backend/data/data-retention.md`).

### Advanced — adds

- Risk score per customer sets the re-verification interval; high-risk approvals need a second reviewer who is not the first.
- A regulator export lists level changes, checks and reviewers per period, generated from the insert-only rows.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Same national ID on a second account | Same tenant: `409 KYC_DUPLICATE_IDENTITY`, both profiles flagged for review, the other account not named. Another tenant: allowed, uniqueness is per tenant unless the owner shares identities across tenants |
| Reviewer of tenant A opens a check or evidence id of tenant B | `404`; the signed URL is only issued after the tenant-filtered lookup |
| Provider "pass" arrives after a reviewer rejected | Stored as a new check row; the level does not change without a new review |
| Two reviewers approve and reject the same profile at once | Version guard: the first commits, the second gets `409 EDIT_CONFLICT` with the current state |
| Level 1 customer receives a transfer that would pass `MaxBalanceMinor` | Credit rejected with `409 KYC_LIMIT_EXCEEDED` inside the transfer transaction; the sender is not debited |
| Limits lowered by a new circular | New `KycLimits` row with `EffectiveFrom`; balances already above the new maximum are not seized, only further credits are blocked |
| ID expires today | The job compares with today's Cairo date (`date`, no DST effect); the level drops once, the run is keyed by day |
| 12 MB selfie, or a PDF renamed `.jpg` | `400 FILE_NOT_ALLOWED` at the edge by size and magic bytes; nothing reaches the provider |
| Reviewer approves to a level that has no `KycRequirements` rows (typo, or level 99) | `400 VALIDATION_FAILED` on `TargetLevel`; an empty requirement list never means "nothing required" |
| Data at 100×: 1M customers, 50k checks a day | Review queue is keyset-paged 50 per page on index `(TenantId, Status, CreatedAt, Id)`; limit checks touch one `CustomerDailyTotals` row by its unique key, never a ledger sum |
| Twice / parallel: customer taps "verify" twice | Partial unique `(TenantId, CustomerId, Kind) WHERE "Result" = 'Pending'`: the second insert conflicts and returns the pending check; one provider call, made after commit |
| Old customers created before KYC existed | Migration sets the owner's grandfather level with a dated note; never auto-upgraded |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ApproveKyc(TenantId: string, Reviewer: AuthUser, ProfileId: string, Version: number, TargetLevel: number, Now: Date) {
  return db.transaction(async (Tx) => {
    const [Profile] = await Tx.select().from(KycProfiles)
      .where(and(eq(KycProfiles.Id, ProfileId), eq(KycProfiles.TenantId, TenantId))).for("update")
    if (!Profile) throw new AppError("KYC_NOT_FOUND", 404)
    if (Profile.Version !== Version || Profile.Status !== "InReview") throw new AppError("EDIT_CONFLICT", 409)
    const Required = await Tx.select({ Kind: KycRequirements.Kind }).from(KycRequirements)
      .where(and(eq(KycRequirements.TenantId, TenantId), eq(KycRequirements.Level, TargetLevel)))
    const Passed = await Tx.select({ Kind: KycChecks.Kind }).from(KycChecks)
      .where(and(eq(KycChecks.TenantId, TenantId), eq(KycChecks.CustomerId, Profile.CustomerId), eq(KycChecks.Result, "Pass"), or(isNull(KycChecks.ExpiresAt), gt(KycChecks.ExpiresAt, Now))))
    const Have = new Set(Passed.map((P) => P.Kind))
    const Missing = Required.filter((R) => !Have.has(R.Kind)).map((R) => R.Kind)
    if (!Required.length) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "TargetLevel", Code: "unknown_level" }])
    if (Missing.length) throw new AppError("KYC_CHECKS_MISSING", 409, { Missing })
    await Tx.update(KycProfiles)
      .set({ Level: TargetLevel, Status: "Verified", Version: Version + 1 })
      .where(and(eq(KycProfiles.Id, ProfileId), eq(KycProfiles.TenantId, TenantId), eq(KycProfiles.Version, Version)))
    await WriteAudit(Tx, { TenantId, ActorId: Reviewer.Id, Action: "KycApproved", EntityId: ProfileId, Data: { TargetLevel } })
  })
}

export async function ConsumeDailyLimit(Tx: TTx, TenantId: string, CustomerId: string, Kind: string, CairoDay: string, Amount: bigint, Limit: TKycLimit) {
  if (Amount <= 0n || Amount > Limit.PerTxnMinor || Amount > Limit.DailyMinor) throw new AppError("KYC_LIMIT_EXCEEDED", 409)
  const Rows = await Tx.insert(CustomerDailyTotals)
    .values({ TenantId, CustomerId, Kind, Day: CairoDay, TotalMinor: Amount })
    .onConflictDoUpdate({
      target: [CustomerDailyTotals.TenantId, CustomerDailyTotals.CustomerId, CustomerDailyTotals.Kind, CustomerDailyTotals.Day],
      set: { TotalMinor: sql`${CustomerDailyTotals.TotalMinor} + ${Amount}` },
      setWhere: sql`${CustomerDailyTotals.TotalMinor} + ${Amount} <= ${Limit.DailyMinor}`,
    })
    .returning({ TotalMinor: CustomerDailyTotals.TotalMinor })
  if (!Rows.length) throw new AppError("KYC_LIMIT_EXCEEDED", 409)
}
```

`ConsumeDailyLimit` runs in the same transaction as the wallet debit, so a rollback returns the limit too. Monthly totals use the same upsert keyed by the Cairo month.

Other stacks: the conditional upsert is `INSERT … ON CONFLICT … DO UPDATE … WHERE` in any driver.

## Verify

- [ ] `[M]` A second profile with an existing national ID hash returns `409 KYC_DUPLICATE_IDENTITY` without naming the other account.
- [ ] `[M]` Approving to a level with an expired required check returns `409 KYC_CHECKS_MISSING`.
- [ ] `[M]` 20 parallel spends that together exceed the daily limit: only those within it succeed.
- [ ] `[S]` A screening hit freezes debits and the customer sees only a generic reason.
- [ ] `[S]` Evidence URLs expire and are never present in logs.
- [ ] `[A]` A high-risk approval by one reviewer stays pending until a second reviewer approves.

## Pitfalls

- **Level stored only on the user row and edited by any admin screen** → limits bypassed with no trail → guarded transition plus audit.
- **Limit check by summing today's ledger then debiting** → parallel spends pass together → conditional upsert in the debit transaction.
- **Trusting the provider's pass as approval** → a spoofed or stale result upgrades the account → evidence plus the owner's rule.
- **Telling the customer "sanctions match"** → tipping off → generic reason.

## Related

`domains/egypt/national-id.md` · `domains/fintech/wallets.md` · `domains/fintech/fraud-velocity-rules.md` · `security/personal-data.md` · `backend/files/uploads.md` · `backend/data/audit-log.md` · `backend/auth/rbac.md`
