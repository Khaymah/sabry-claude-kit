# Contract lifecycle (supplier and service contracts)

- **Situation:** contracts with suppliers, service providers or clients (ادارة العقود): drafting and review, approval, signature, the active term, auto-renewal ("العقد اتجدد لوحده سنة كمان"), the notice deadline nobody noticed, framework agreements with a value cap and call-off orders, amendments (ملاحق), termination, "which version did we sign?", "the contract expired and we kept ordering".
- **Skip when:** unit sale contracts in real estate (`domains/real-estate/contracts.md`), employment contracts (`domains/hr/contracts-probation.md`), lease renewals (`domains/real-estate/lease-renewals-escalations.md`); a contract stored only as a PDF with nothing depending on its dates or value.
- **Decision:** a contract is a header with a guarded status (`Draft → InReview → Approved → PendingSignature → Active → Expired | Terminated`), its text lives in immutable document versions with the signed one frozen, each term is a `ContractTerms` row numbered per contract, and the notice deadline (`NoticeBy` = term end − notice days, a local date) is stored and drives alerts, so renewal is decided before the window closes; framework contracts carry a value cap that call-off POs consume by a guarded relative update. Statuses, alert offsets and codes are defaults when the project has none and the owner's rules win; signed versions never change, the guarded cap, the tenant filter and validation at the edge are absolute. Whether a notice or an auto-renewal clause is enforceable is a question for the owner's lawyer, never a rule in code.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Register with dates, owner, signed file, expiry and notice alerts |
| Standard | Approval, versions and signature, auto-renewal terms, framework caps, amendments, confidential contracts |
| Advanced | Obligation tracking, price escalation clauses, clause library, counterparty portal |

## Rules

### Minimum — always, never cut

- `Contracts(Id, TenantId, Number, CounterpartyId, Type, Status, OwnerId, StartsOn, EndsOn, TermNo, AutoRenew, RenewalMonths, FirstRenewalStartsOn, NoticeDays, NoticeBy, NonRenewalNoticeAt, Currency, ValueCapMinor, CommittedMinor, CurrentVersionNo, Confidential, Version)`; dates are local `date`s in the tenant zone with `EndsOn` inclusive; `Number` from `NextNumber(Tx, TenantId, "Contract", Year)`.
- Status moves only by guarded transitions (`backend/workflows/state-machines.md`); `Active` requires a signed, frozen version (`backend/files/document-versions.md`, `domains/projects/e-signature.md`).
- `NoticeBy = EndsOn − NoticeDays` is computed and stored whenever a term starts or the notice clause changes; alerts go to the owner at 60, 30 and 7 days before `NoticeBy` (not before `EndsOn`), each once per term by a unique key `(TenantId, ContractId, TermNo, Offset)` (`backend/workflows/reminders-escalations.md`).
- A PO or call-off against a contract requires the contract `Active` and the PO date inside the current term → else `409 CONTRACT_NOT_ACTIVE`.
- Each contract has one accountable `OwnerId`; offboarding an owner creates a reassignment task, and contracts without an active owner appear on an exceptions report.
- Confidential contracts are visible only to their owner, legal and listed viewers; for anyone else the contract and its files answer `404`, also in search and exports.

### Standard — adds

- Approval at the total value over the term through `domains/procurement/approval-limits.md` (monthly fee × months, or the cap for frameworks); counterparty must be an approved supplier (`domains/procurement/vendor-management.md`).
- Renewal terms are anchored: the original term is `TermNo` 1, renewal term k (k ≥ 2) starts at `FirstRenewalStartsOn + (k − 2) × RenewalMonths` and ends the day before term k + 1, so 31 January terms never drift to the 28th; the renewal job inserts the next `ContractTerms` row (unique `(TenantId, ContractId, TermNo)`) and moves `EndsOn` and `NoticeBy` in one statement.
- Non-renewal is recorded with the date the notice was sent and how (`NonRenewalNoticeAt`, evidence file); recording it after `NoticeBy` → `409 NOTICE_PERIOD_PASSED`, unless legal overrides with a reason.
- Framework caps: a call-off PO runs `UPDATE "Contracts" SET "CommittedMinor" = "CommittedMinor" + $a WHERE … AND "CommittedMinor" + $a <= "ValueCapMinor"` in the PO's approval transaction → else `409 CONTRACT_CAP_EXCEEDED`; cancelling the PO releases the amount once. Prices on call-offs come from the contract's price rows, never typed.
- Amendments are new versions with their own approval and signature and an effective date; the signed original stays frozen; value or term changes re-run approval on the new total.
- Termination is a guarded transition with an effective date and reason; open POs and pending bills against it are listed for the owner to close.

### Advanced — adds

- Obligations (`ContractObligations(ContractId, Kind, DueOn, Status)`): insurance certificates, bank guarantees, SLA reports, price reviews, with reminders and evidence files.
- Price escalation clauses (fixed % or an index) as dated rows applied at each term start and recorded on the term; index values confirmed with the owner's accountant.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Term ends 31 Dec 2026, notice 90 days | `NoticeBy` = 2026-10-02; first alert 2026-08-03; nothing waits for December |
| Auto-renewing 12-month terms from 31 Jan | Terms start 31 Jan each year from the anchor; none shifts to 28 Feb permanently |
| Renewal job down for two days | Next run renews every contract whose `EndsOn` is before today, in batches; unique `(TenantId, ContractId, TermNo)` stops a double term |
| Owner records non-renewal three days after `NoticeBy` | `409 NOTICE_PERIOD_PASSED`; legal may override with a reason, audited |
| Call-off of 40,000 when 30,000 of the 500,000 cap remains | `409 CONTRACT_CAP_EXCEEDED { RemainingMinor: "3000000" }` |
| PO dated after the contract's `EndsOn` (not renewed) | `409 CONTRACT_NOT_ACTIVE` |
| Draft edited after it was sent for signature | Signature envelope voided (`409 DOCUMENT_CHANGED` for signers); new version needs approval again |
| Viewer without access opens a confidential contract id, or another tenant's id | `404 CONTRACT_NOT_FOUND` |
| `NoticeDays` 5,000 or `RenewalMonths` 0 | `400 VALIDATION_FAILED` (notice 0–366 days, renewal 1–60 months) |
| Data at 100×: 200k contracts, daily alert and renewal jobs | Partial indexes `("TenantId", "NoticeBy") WHERE "Status" = 'Active' AND "NonRenewalNoticeAt" IS NULL` and `("TenantId", "EndsOn") WHERE "Status" = 'Active'`; batches of 500 with `FOR UPDATE SKIP LOCKED` |
| Twice / parallel: two call-offs take the last 50,000 of a cap | The guarded relative update lets one through; the other gets `409 CONTRACT_CAP_EXCEEDED` |
| Twice / parallel: two renewal workers on one contract | `SKIP LOCKED` hands it to one; the unique term key blocks a second term anyway |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function RenewDueContracts(Tx: TTx, TenantId: string, Today: string) {
  const Renewed = await Tx.execute<{ Id: string; TermNo: number }>(sql`
    WITH Due AS (
      SELECT "Id", "TermNo" + 1 AS "TermNo",
        ("FirstRenewalStartsOn" + make_interval(months => "RenewalMonths" * ("TermNo" - 1)))::date AS "StartsOn",
        ("FirstRenewalStartsOn" + make_interval(months => "RenewalMonths" * "TermNo"))::date - 1 AS "EndsOn"
      FROM "Contracts"
      WHERE "TenantId" = ${TenantId} AND "Status" = 'Active' AND "AutoRenew" AND "NonRenewalNoticeAt" IS NULL AND "EndsOn" < ${Today}::date
      ORDER BY "Id" LIMIT 500 FOR UPDATE SKIP LOCKED
    ), Terms AS (
      INSERT INTO "ContractTerms" ("TenantId", "ContractId", "TermNo", "StartsOn", "EndsOn")
      SELECT ${TenantId}::uuid, "Id", "TermNo", "StartsOn", "EndsOn" FROM Due
      ON CONFLICT ("TenantId", "ContractId", "TermNo") DO NOTHING
      RETURNING "ContractId", "TermNo", "EndsOn"
    )
    UPDATE "Contracts" C SET "TermNo" = T."TermNo", "EndsOn" = T."EndsOn", "NoticeBy" = T."EndsOn" - C."NoticeDays", "Version" = C."Version" + 1
    FROM Terms T WHERE C."TenantId" = ${TenantId} AND C."Id" = T."ContractId"
    RETURNING C."Id", C."TermNo"`)
  await EnqueueMany(Tx, TenantId, Renewed.map((R) => ({ Name: "ContractRenewed", Data: { ContractId: R.Id, TermNo: R.TermNo }, DedupeKey: `ContractRenewed:${R.Id}:${R.TermNo}` })))
  return Renewed.length
}

export async function CommitCallOff(Tx: TTx, TenantId: string, ContractId: string, AmountMinor: bigint, PoDate: string) {
  const [Row] = await Tx.update(Contracts).set({ CommittedMinor: sql`${Contracts.CommittedMinor} + ${AmountMinor}` })
    .where(and(eq(Contracts.TenantId, TenantId), eq(Contracts.Id, ContractId), eq(Contracts.Status, "Active"),
      lte(Contracts.StartsOn, PoDate), gte(Contracts.EndsOn, PoDate), sql`(${Contracts.ValueCapMinor} IS NULL OR ${Contracts.CommittedMinor} + ${AmountMinor} <= ${Contracts.ValueCapMinor})`))
    .returning({ Id: Contracts.Id })
  if (Row) return
  const [Current] = await Tx.select({ Status: Contracts.Status, CapMinor: Contracts.ValueCapMinor, CommittedMinor: Contracts.CommittedMinor, StartsOn: Contracts.StartsOn, EndsOn: Contracts.EndsOn }).from(Contracts)
    .where(and(eq(Contracts.TenantId, TenantId), eq(Contracts.Id, ContractId)))
  if (!Current) throw new AppError("CONTRACT_NOT_FOUND", 404)
  if (Current.Status !== "Active" || PoDate < Current.StartsOn || PoDate > Current.EndsOn) throw new AppError("CONTRACT_NOT_ACTIVE", 409)
  throw new AppError("CONTRACT_CAP_EXCEEDED", 409, { RemainingMinor: String((Current.CapMinor ?? 0n) - Current.CommittedMinor) })
}
```

The scheduler calls `RenewDueContracts` per tenant with that tenant's local date (`LocalToday`, `backend/data/working-days-holidays-calendar.md`) until it returns 0, so a long outage catches up term by term. A contract without auto-renewal is moved `Active → Expired` by the same job through the guarded transition. `StartsOn` here is the start of the whole contract; for per-term checks use the current `ContractTerms` row. `ValueCapMinor` is null for contracts without a cap.

## Verify

- [ ] `[M]` A contract ending 31 Dec with 90 days' notice alerts on the offsets before 2 Oct, once each.
- [ ] `[M]` A PO dated after `EndsOn` of a non-renewed contract returns 409.
- [ ] `[S]` Running the renewal job twice on the same day creates one term.
- [ ] `[S]` 20 parallel call-offs never push `CommittedMinor` above the cap.
- [ ] `[S]` A non-renewal recorded after `NoticeBy` returns 409.
- [ ] `[A]` An escalation clause raises the next term's prices from the dated index row.

## Pitfalls

- **Alerts keyed on the end date** → the notice window closed weeks ago when the alert fires → alert on `NoticeBy`.
- **Next term = previous end + 12 months** → month-end dates drift → anchored term starts.
- **Cap checked with a `SELECT` before the PO** → two call-offs pass together → guarded relative update.

## Related

`backend/files/document-versions.md` · `domains/projects/e-signature.md` · `domains/procurement/approval-limits.md` · `domains/procurement/vendor-management.md` · `backend/workflows/reminders-escalations.md` · `backend/data/time-zones.md`
