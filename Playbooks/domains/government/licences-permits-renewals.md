# Licences, permits and renewals

- **Situation:** an authority, syndicate or chamber issues licences and permits (رخصة محل / ترخيص مزاولة / تصريح / عضوية نقابة) valid for a period, holders renew yearly, late renewal carries a penalty, a licence is suspended or revoked, an inspector or a member of the public checks a QR code, "the renewed licence starts from today instead of the old expiry", "the shop shows valid but it was suspended last week".
- **Skip when:** customer contracts renewed by sales (`domains/crm/contract-renewals.md`), software seats (`domains/saas/seats-licensing.md`). The application, fee and decision flow for a new licence or a renewal is `domains/government/e-service-applications-fees.md`; this file is the register and its terms.
- **Decision:** a licence is a register row whose validity comes only from `LicenceTerms` rows (inclusive `ValidFrom`/`ValidTo` dates, one per renewal, no overlap by exclusion constraint, each linked to the paid application that created it) and from `LicenceActions` (suspension, revocation) with reason and legal reference; a renewal inserts the next term once (unique `(TenantId, PreviousTermId)`) starting the day after the previous `ValidTo` whenever it is paid within the grace period, but covering only from the payment date (`CoverFrom`) when paid late, late penalties come from dated rows, and "valid on date D" is one query over terms and actions, never a status flag set by a job. Renewal windows, grace periods and penalties are dated rows the owner's legal team confirms; codes are defaults when the project has none.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One licence type, yearly terms, expiry reminders |
| Standard | Several types, renewal window and grace, late penalties, suspension and revocation, public QR verification |
| Advanced | Prerequisites from other systems (inspections, insurance, civil defence), transfers of ownership, bulk renewals for chains |

## Rules

### Minimum — always, never cut

- `Licences(Id, TenantId, Number, LicenceTypeId, HolderId, PremisesId null, VerifyToken, Status: Active | Lapsed | Suspended | Revoked | Surrendered)`; numbers from `NextNumber`; `VerifyToken` is 128 random bits (`backend/data/ids-and-numbers.md`).
- `LicenceTerms(Id, TenantId, LicenceId, ValidFrom date, ValidTo date, CoverFrom date, ApplicationId, PreviousTermId null, PenaltyMinor)` with `CHECK ("ValidFrom" <= "CoverFrom" AND "CoverFrom" <= "ValidTo")`, unique `(TenantId, PreviousTermId)`, and `EXCLUDE USING gist ("TenantId" WITH =, "LicenceId" WITH =, daterange("ValidFrom", "ValidTo", '[]') WITH &&)` (needs `CREATE EXTENSION btree_gist`).
- Validity on date `D` (Cairo date): a term has `CoverFrom <= D <= ValidTo` and no suspension or revocation in `LicenceActions` covers `D`. Every screen, API and the public check use this one query; `Status` is a display cache.
- A term is inserted only from a `Paid` and `Approved` renewal or new-licence application, in the same transaction as `Approved → Issued`.
- Holders read only their own licences; officers only their agency's; any other id → `404`. Dates validated at the edge (real dates, term length 1–120 months).

### Standard — adds

- `LicenceTypeRules(LicenceTypeId, TermMonths, RenewalWindowDays, GraceDays, PenaltyPerMonthMinor, MaxPenaltyMinor, EffectiveFrom, LegalReference, ConfirmedBy)`: renewal applications open `RenewalWindowDays` before `ValidTo`; applying earlier → `409 RENEWAL_NOT_OPEN`.
- Continuity: a renewal paid any time from the window opening to `ValidTo + GraceDays` gets `ValidFrom = previous ValidTo + 1 day`, so early renewal does not lose days and late renewal does not gain them; `CoverFrom` = the later of `ValidFrom` and the payment date, so the unlicensed gap between `ValidTo` and the payment stays invalid in every check, and the late months are charged as penalty.
- Penalty = whole months started after `ValidTo` up to the payment date × `PenaltyPerMonthMinor`, capped at `MaxPenaltyMinor`, from the rule row in force on `ValidTo`; added to the application's frozen fees at submission and recomputed only if payment happens in a later month (the reference is reissued).
- After `ValidTo + GraceDays` without a paid renewal the licence is `Lapsed`; the holder needs a new licence application with the type's full requirements.
- Prerequisites per type (inspection passed within N days, insurance valid, other authority's clearance) are checked at approval and stored with their references.
- Suspension and revocation are `LicenceActions(Kind, StartsOn, EndsOn null, ReasonCode, Text, LegalReference, DecidedBy)` by a role with the permission, never by the officer who issued the term; lifting a suspension is a new action.
- Reminders at 90, 30 and 7 days before `ValidTo` and on the first grace day through `backend/workflows/reminders-escalations.md`, keyed by the term id.
- Public verification `/verify/:Token` returns licence type, trade name, valid today (yes/no), `ValidTo` and, if not valid, since when; never the holder's national ID, address or phone.

### Advanced — adds

- Transfer of ownership closes the current holder's licence (`Surrendered`) and issues a new one, never an edit of `HolderId`.
- Chains renew many licences in one bulk application with one payment, each licence getting its own term row.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Licence valid to 2026-12-31, renewed and paid on 2026-11-20 | New term 2027-01-01 to 2027-12-31; no days lost |
| Same licence paid on 2027-02-10, grace 90 days, penalty 100.00 a month | Term 2027-01-01 to 2027-12-31 with `CoverFrom` 2027-02-10; penalty 200.00 (January and February started); a check for 2027-01-05 made today still says not valid |
| Payment on day 91 after expiry | `409 RENEWAL_GRACE_ENDED`; licence `Lapsed`; new-licence application required |
| Renewal application 200 days before expiry with a 60-day window | `409 RENEWAL_NOT_OPEN` with the opening date |
| Licence suspended 2026-12-01 for 30 days, verified on 2026-12-10 | "Not valid since 2026-12-01"; the term still exists |
| Term with `ValidFrom` after `ValidTo`, or overlapping the previous term | Rejected by the `CHECK` or the exclusion constraint; through `IssueRenewal` the conflict returns `409 ALREADY_RENEWED`; never stored |
| Attacker walks licence numbers on the public verification page | Lookup only by random token; number search requires login; rate limit → `429` |
| Holder reads another holder's licence, or an officer another agency's | `404` |
| Data at 100×: 3M licences, 600k terms ending in the same month | Reminder job on index `(TenantId, ValidTo)` over latest terms, 1,000 per run; validity check is two indexed lookups (term by `(TenantId, LicenceId, ValidTo)`, actions by `(LicenceId, StartsOn)`) |
| Twice / parallel: two renewal applications paid for the same licence | Row lock on the latest term plus unique `(TenantId, PreviousTermId)`: one term, the other `409 ALREADY_RENEWED`; the second payment refunded per `e-service-applications-fees.md` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function LateMonths(ValidTo: string, PaidOn: string) {
  if (PaidOn <= ValidTo) return 0
  const [Y1, M1] = ValidTo.split("-").map(Number)
  const [Y2, M2, D2] = PaidOn.split("-").map(Number)
  const Next = new Date(Date.UTC(Y1, M1 - 1, Number(ValidTo.slice(8)) + 1))
  const Months = (Y2 - Next.getUTCFullYear()) * 12 + (M2 - 1 - Next.getUTCMonth())
  return Months + (D2 >= Next.getUTCDate() ? 1 : 0)
}

export async function IssueRenewal(Tx: TTx, TenantId: string, LicenceId: string, ApplicationId: string, TermMonths: number, PenaltyMinor: bigint, PaidOn: string) {
  const [Last] = await Tx.select({ Id: LicenceTerms.Id, ValidTo: LicenceTerms.ValidTo }).from(LicenceTerms)
    .where(and(eq(LicenceTerms.TenantId, TenantId), eq(LicenceTerms.LicenceId, LicenceId)))
    .orderBy(desc(LicenceTerms.ValidTo)).limit(1).for("update")
  if (!Last) throw new AppError("LICENCE_NOT_FOUND", 404)
  const ValidFrom = NextDay(Last.ValidTo)
  const CoverFrom = PaidOn > ValidFrom ? PaidOn : ValidFrom
  const [Row] = await Tx.insert(LicenceTerms).values({ TenantId, LicenceId, ApplicationId, PreviousTermId: Last.Id, ValidFrom, CoverFrom, ValidTo: sql`(${ValidFrom}::date + make_interval(months => ${TermMonths}))::date - 1`, PenaltyMinor })
    .onConflictDoNothing().returning({ Id: LicenceTerms.Id })
  if (!Row) throw new AppError("ALREADY_RENEWED", 409)
  return Row.Id
}

export const IsValidOn = (TenantId: string, LicenceId: string, Day: string) => sql`
  EXISTS (SELECT 1 FROM "LicenceTerms" T WHERE T."TenantId" = ${TenantId} AND T."LicenceId" = ${LicenceId} AND ${Day}::date BETWEEN T."CoverFrom" AND T."ValidTo")
  AND NOT EXISTS (SELECT 1 FROM "LicenceActions" A WHERE A."TenantId" = ${TenantId} AND A."LicenceId" = ${LicenceId}
    AND A."Kind" IN ('Suspension', 'Revocation') AND A."StartsOn" <= ${Day}::date AND (A."EndsOn" IS NULL OR A."EndsOn" >= ${Day}::date))`
```

`IssueRenewal` runs in the application's `Approved → Issued` transaction after the grace check; the `FOR UPDATE` on the latest term serialises two renewals, and the unique `(TenantId, PreviousTermId)` and the exclusion constraint are the backstop (`ON CONFLICT DO NOTHING` covers both). `PaidOn` is the Cairo date of the verified payment. Adding months in SQL clamps the day (31 January + 1 month = 28 or 29 February).

Other stacks: the same term rows and exclusion constraint; the validity query is plain SQL anywhere.

## Verify

- [ ] `[M]` Inserting an overlapping term fails at the database.
- [ ] `[M]` A suspended licence verifies as not valid while its term is current.
- [ ] `[S]` Early renewal starts the day after the old `ValidTo`; `LateMonths("2026-12-31", "2027-02-10")` is 2 and `LateMonths("2026-12-31", "2027-01-01")` is 1.
- [ ] `[S]` The public verification response contains no personal data.
- [ ] `[A]` A bulk renewal creates one term per licence and one payment.

## Pitfalls

- **New term from the payment date** → early renewers lose days, late renewers gain free months → previous `ValidTo` + 1 day.
- **Validity as a status flag flipped by a nightly job** → a suspended or expired licence verifies as valid until the job runs → query over terms and actions.
- **Editing `ValidTo` to extend** → no record of what was paid for → a new term row.

## Related

`domains/government/e-service-applications-fees.md` · `domains/crm/contract-renewals.md` · `backend/workflows/reminders-escalations.md` · `backend/data/effective-dating.md` · `backend/data/ids-and-numbers.md`
