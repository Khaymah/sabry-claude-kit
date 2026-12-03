# Contract renewals

- **Situation:** yearly or monthly customer contracts that must be renewed ("العقد بيخلص امتى"), renewal opportunities for the account manager 60 or 90 days before the end, auto-renewal unless the customer gives notice, price increase on renewal, "the customer cancelled one day after the notice deadline", churn and renewal-rate reports, a contract that started on 31 January.
- **Skip when:** software plans billed by a subscription engine (`domains/billing/subscriptions.md`), or maintenance contracts with covered assets and visits (`domains/field-service/service-contracts-amc.md`); this file is the sales side: who renews what, when and at what price.
- **Decision:** each term of a contract is its own row (`CustomerContracts`) with inclusive `StartDate`/`EndDate` dates computed from the first term's anchor date, `RenewalType`, `NoticeDays` and the stored value; a daily job creates exactly one renewal deal per term `LeadDays` before the end (unique on the contract), and renewal (won deal or auto-renewal after the notice deadline passes without notice) inserts the next term once, guarded by a unique `PreviousContractId` and a conditional status update, with the new price stored, never recomputed. Names and defaults apply when the project has none; the owner's contract terms win. Integer money, tenant filter, one renewal per term and validation at the edge are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A list of contracts with end dates and a "renewing soon" view |
| Standard | Renewal deals assigned to the account owner, auto-renew with notice periods, uplift, expiry and churn reports |
| Advanced | Mid-term amendments (upsell, extra seats), co-terming several contracts, renewal forecasting, customer self-service notice |

## Rules

### Minimum — always, never cut

- `CustomerContracts(TenantId, Id, Number, AccountId, OwnerId, TeamId, TermNo, AnchorDate, StartDate, EndDate, TermMonths, RenewalType, NoticeDays, ValueMinor, Currency, Status, PreviousContractId)`; dates are `date` columns in the tenant's calendar, `EndDate` inclusive; `CHECK ("EndDate" >= "StartDate")`.
- Validation at the edge: `TermMonths` 1–60, `NoticeDays` 0–365, `UpliftBps` 0–10,000, value per `backend/data/money.md` → else `400 VALIDATION_FAILED`.
- "Today" for every date comparison is the tenant zone's date (`backend/data/time-zones.md`), never the server's UTC date.
- Every read and write carries the tenant and the CRM scope (`domains/crm/territories-teams.md`); another tenant's contract id → `404`.

### Standard — adds

- Term dates come from the anchor: term `k` starts at `AnchorDate + k × TermMonths` months (clamped to the month's last day) and ends the day before term `k+1` starts. Computing from the previous end drifts (31 Jan → 28 Feb → 28 Mar); the anchor never does.
- Notice deadline = `EndDate - NoticeDays`; stored on the row when the term is created, shown on the contract and in reminders.
- Renewal deal: the daily job (07:xx tenant time) creates a deal in the tenant's renewals pipeline when `EndDate - LeadDays <= today` (default 90 days), with `Source = 'ContractRenewal'` and `ExternalId = <ContractId>` under the unique `(TenantId, Source, ExternalId)` of `leads-pipeline.md`, assigned to the account owner or, if inactive, the team pool (`domains/crm/lead-assignment.md`). Its amount is the proposed renewal value.
- Proposed value = `ValueMinor × (10,000 + UpliftBps) / 10,000`, rounded half-up once (`backend/data/money.md`); a rep may change it on the deal, and the accepted amount is what the new term stores.
- Renewal happens once: insert the next term with unique `(TenantId, PreviousContractId)`, under a lock on the old term taken first (`SELECT … FOR UPDATE`), then `UPDATE … SET "Status" = 'Renewed' WHERE "Id" = $1 AND "TenantId" = $t AND "Status" IN ('Active', 'RenewalCommitted')`; a second attempt finds the existing term and returns it.
- Auto-renew: on the day after the notice deadline, `Auto` contracts with no recorded notice are marked `RenewalCommitted`; the next term is inserted on `EndDate + 1` by the same guarded insert, and the renewal deal is closed as won with that amount.
- Notice of non-renewal stores `NoticeReceivedOn` (date, not in the future) and who recorded it; on or before the deadline it stops auto-renewal; after it, the contract renews per its terms and is flagged `LateNotice` for a manager decision (default; the owner's contract wording wins).
- Whether the customer must be reminded before auto-renewal, and how long before, is a dated legal rule the owner's lawyer confirms (`security/privacy-law-egypt.md` pattern of `LegalRules`); default: a reminder 30 days before the notice deadline.
- Manual contracts with no won renewal by `EndDate` become `Expired` the next day; renewal rate and churn reports read term rows (`Renewed` versus `Expired` per month of `EndDate`), per currency.
- The new term emits an outbox event; invoicing follows `domains/billing/subscriptions.md` or the project's invoicing, never inside this transaction.

### Advanced — adds

- Amendments (upsell mid-term) are `ContractAmendments` rows with their own start date and pro-rated value (`domains/billing/proration.md`); renewal value = base plus active amendments.
- Co-terming: an amendment can align a contract's end date to a master contract; the anchor moves with an audited change.
- Renewal forecast feeds the renewals pipeline into `domains/crm/deal-forecasting.md`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Monthly contract anchored on 31 January 2027 | Terms 31 Jan–27 Feb, 28 Feb–30 Mar, 31 Mar–29 Apr, 30 Apr–30 May: every start comes from the anchor, no drift |
| Yearly contract anchored on 29 February 2028 | Next start 28 February 2029 (clamped); 2032 starts on 29 February again |
| Notice deadline is today and the customer calls at 23:00 Cairo | Recorded with today's tenant date; on time; auto-renew stopped |
| Notice recorded the day after the deadline | Contract renews; flagged `LateNotice`; the manager decides and the decision is audited |
| Renewal deal is lost, contract `Manual` | Contract becomes `Expired` the day after `EndDate`; counted as churn in that month |
| `UpliftBps` of 25,000 or a negative value | `400 VALIDATION_FAILED`; nothing saved |
| Account owner left before the renewal window | Renewal deal goes to the team pool and the manager is notified |
| Old contracts imported with no anchor | Migration sets `AnchorDate = StartDate` of the earliest known term; contracts with no end date are listed for review, never renewed automatically |
| Rep opens a contract of another team or another tenant | `404` |
| Data at 100×: 300k active contracts, daily jobs | Partial index `("TenantId", "EndDate") WHERE "Status" IN ('Active', 'RenewalCommitted')`; jobs scan only the window and create deals in batches of 1,000 |
| Twice / parallel: the auto-renew job and a rep winning the renewal deal at the same moment | Both use the unique `(TenantId, PreviousContractId)` insert; one term exists, the other path reads it |

## Example — Standard, Bun + Hono + Drizzle

```ts
function AddMonthsClamped(Day: string, Months: number) {
  const [Y, M, D] = Day.split("-").map(Number)
  const Target = new Date(Date.UTC(Y, M - 1 + Months, 1))
  const Last = new Date(Date.UTC(Target.getUTCFullYear(), Target.getUTCMonth() + 1, 0)).getUTCDate()
  Target.setUTCDate(Math.min(D, Last))
  return Target.toISOString().slice(0, 10)
}

export function TermDates(AnchorDate: string, TermMonths: number, TermNo: number) {
  const Start = AddMonthsClamped(AnchorDate, TermMonths * TermNo)
  const NextStart = AddMonthsClamped(AnchorDate, TermMonths * (TermNo + 1))
  const End = new Date(Date.parse(`${NextStart}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10)
  return { Start, End }
}

export async function RenewContract(Tx: TTx, TenantId: string, ContractId: string, ValueMinor: bigint) {
  const [Old] = await Tx.select().from(CustomerContracts)
    .where(and(eq(CustomerContracts.TenantId, TenantId), eq(CustomerContracts.Id, ContractId))).for("update")
  if (!Old) throw new AppError("NOT_FOUND", 404)
  const Existing = await Tx.select().from(CustomerContracts)
    .where(and(eq(CustomerContracts.TenantId, TenantId), eq(CustomerContracts.PreviousContractId, ContractId)))
  if (Existing[0]) return Existing[0]
  if (Old.Status !== "Active" && Old.Status !== "RenewalCommitted") throw new AppError("CONTRACT_NOT_RENEWABLE", 409, { Status: Old.Status })
  const { Start, End } = TermDates(Old.AnchorDate, Old.TermMonths, Old.TermNo + 1)
  const Year = Number(Start.slice(0, 4))
  const Seq = await NextNumber(Tx, TenantId, "Contract", Year)
  const [New] = await Tx.insert(CustomerContracts).values({
    ...PickTerms(Old), TenantId, Number: `CON-${Year}-${String(Seq).padStart(6, "0")}`, TermNo: Old.TermNo + 1, StartDate: Start, EndDate: End,
    ValueMinor, Status: "Active", PreviousContractId: Old.Id,
  }).returning()
  await Tx.update(CustomerContracts).set({ Status: "Renewed" })
    .where(and(eq(CustomerContracts.TenantId, TenantId), eq(CustomerContracts.Id, Old.Id)))
  await Enqueue(Tx, TenantId, "Contracts.Renewed", { ContractId: New.Id })
  return New
}
```

The old term is locked first, so the auto-renew job and a won deal serialise on it; the second caller sees the existing term and returns it. The unique `(TenantId, PreviousContractId)` index is the real guard. The counter year is the new term's start year; `NextNumber` runs last before the insert, as `backend/data/ids-and-numbers.md` requires. `PickTerms` copies account, owner, team, anchor, term months, renewal type, notice days and currency.

## Verify

- [ ] `[M]` Term dates for an anchor of 31 January follow the table above for 12 terms (unit test).
- [ ] `[S]` Running the renewal-deal job twice creates one deal per contract term.
- [ ] `[S]` An `Auto` contract with notice on the deadline does not renew; with notice a day later it renews and is flagged.
- [ ] `[S]` Parallel `RenewContract` calls create one new term.
- [ ] `[A]` Renewal value includes active amendments and nothing from expired ones.

## Pitfalls

- **Extending `EndDate` in place on renewal** → the old term's value, owner and history are lost → one row per term.
- **Next term from the previous end date** → day-of-month drift → compute from the anchor.
- **Deadlines compared in UTC** → a notice at 23:00 Cairo counted as late → tenant-zone date.

## Related

`domains/crm/leads-pipeline.md` · `domains/crm/lead-assignment.md` · `domains/billing/subscriptions.md` · `domains/field-service/service-contracts-amc.md` · `backend/data/money.md` · `backend/data/ids-and-numbers.md`
