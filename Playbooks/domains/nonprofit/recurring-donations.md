# Recurring donations

- **Situation:** monthly or weekly donations ("تبرع شهري", "صدقة كل جمعة"), donors who save a card, pay a Fawry reference every month, set a bank standing order or hand cash to a collector (مندوب تحصيل); donation receipts and a yearly statement; "اتخصم مني مرتين", "عايز اوقف التبرع", the system was down on the 1st.
- **Skip when:** only one-off donations (checkout plus the fund rules of `domains/nonprofit/zakat-campaigns.md`). Paying for a named child or family builds on this file: `domains/nonprofit/sponsorships.md`. A gateway's own subscription product owns the schedule: mirror its webhooks.
- **Decision:** a pledge is a `DonationPledges` row (donor, fund, amount, frequency, anchor day, method, consent) and a run creates at most one `Donations` row per `(PledgeId, DueOn)`, enforced by a unique index; only the latest due period is ever charged, earlier missed periods are recorded `Missed` and never back-charged, and each paid donation lands in the one fund the donor chose and gets its own receipt number. Cancelling stops every future charge at once. Retry counts, minimums and codes are defaults when the project has none; the owner's rules win; donor consent, server-side amounts, idempotent charges and the tenant filter are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Monthly card pledges to one or two funds, receipts by email or SMS |
| Standard | Several methods (card, Fawry reference, standing order, collector), retries, donor self-service, yearly statements |
| Advanced | Hundreds of thousands of pledges, Ramadan surges, card account updater, collector app with offline receipts |

## Rules

### Minimum — always, never cut

- `DonationPledges(Id, TenantId, DonorId, FundId, CampaignId null, AmountMinor, Currency, Frequency: Weekly | Monthly | Yearly, AnchorDay, NextDueOn date, Method: Card | FawryRef | StandingOrder | Collector, SavedCardId null, Status: Active | Paused | Cancelled | Ended, PauseReason, ConsentVersion, ConsentAt, Version)`; `Donations` status `Pending | Paid | Failed | Missed | Refunded`.
- `Donations` has unique `(TenantId, PledgeId, DueOn) WHERE "PledgeId" IS NOT NULL`; this index, not an `if`, stops a second donation for one period.
- Amount is validated at the edge: integer piasters, at least the tenant's minimum (default 10.00 EGP), at most 15 digits; a larger single charge than the owner's cap (default 100,000.00 EGP) is refused as a pledge and handled by staff.
- The fund is loaded with the tenant filter and must be `Open`; unknown or foreign → `404 FUND_NOT_FOUND`, closed → `409 FUND_CLOSED`. The donation copies `FundId`; the donor's zakat stays zakat (`zakat-campaigns.md`).
- Card charges are merchant-initiated through the saved card only under recurring consent (`domains/payments-egypt/saved-cards-tokenization.md`), for the amount on the pledge row, with idempotency key `Donation:<DonationId>:<Attempt>`; the provider call runs after commit from an Outbox job, never inside the run's transaction.
- Cancel is a guarded update `WHERE "Status" IN ('Active','Paused')`; the run locks the pledge and reads its status after the lock, so a cancel committed first is never charged.
- Donor names are never shown publicly when `Anonymous` is set ("فاعل خير"); phone, email and card data follow `security/personal-data.md`.

### Standard — adds

- No catch-up: when the run finds several due dates behind (downtime, a paused card), it creates `Missed` rows for the older ones and charges only the latest; the donor is never charged for two periods in one day.
- Soft declines retry at most twice over 7 days (owner's values), then the donation is `Failed`; a hard decline or expired card sets the pledge `Paused` with `PauseReason = CardInvalid` and sends a pay link to update the card (`domains/payments-egypt/payment-links.md`); never switch to another saved card without consent.
- `FawryRef`: one reference per due donation with an expiry (`domains/payments-egypt/fawry-reference-pay.md`); unpaid at expiry → `Missed`. `StandingOrder`: incoming bank lines are matched by the donor reference in `domains/accounting/bank-reconciliation.md`; a pledge without a matching line by day 10 is `Missed`, never invoiced.
- `Collector`: the collector's receipt-book number is the receipt; cash sits on the collector's cash account until deposited, as officers' cash in `domains/fintech/microfinance-loans.md`.
- Receipts: `NextNumber(Tx, TenantId, "DonationReceipt", Year)` with the Cairo year, taken last in the paying transaction; a refund issues a reversing receipt, the original stays.
- Amount or fund change is a `Version`-checked edit effective from `NextDueOn`; donations already created keep their amount and fund.
- "Due today" is the Africa/Cairo date; monthly dates clamp to month end and return to `AnchorDay` (31 → 28/29 Feb → 31 Mar).
- Yearly donor statement per fund kind for tax purposes; whether and how far donations are deductible depends on the organisation's registration: wording and limits confirmed with the owner's accountant.
- A campaign pledge whose fund closes is set `Ended` and the donor is offered another fund; money is never redirected without the donor's choice.

### Advanced — adds

- Run sharded by pledge id with an advisory lock per shard; provider calls throttled to the gateway's rate (`backend/reliability/outbound-calls.md`).
- Card account updater refreshes expiry before the due date; Ramadan pledges add a `Daily` frequency and an `EndsOn` date for the last ten nights.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Run down from the 1st to the 4th, monthly pledge due on the 1st | One donation for the 1st created and charged on the 4th; nothing else |
| Run down for two months | Last month's period `Missed`, this month's charged once; the donor's history shows the missed month |
| Donor cancels at 08:59:59, run locks the pledge at 09:00 | Status read after the lock is `Cancelled`; no donation row, no charge |
| Cancel arrives after the charge was submitted to the provider | Charge completes; the donor may ask for a refund (`domains/billing/refunds.md`) with a reversing receipt |
| Pledge on the 31st | Charged 28 Feb (29 in a leap year), then 31 Mar |
| Hard decline (card closed) | Pledge `Paused`, pay link sent once, no retries; reactivated only by the donor |
| Imported pledges from Excel with no consent record | `Paused` with `PauseReason = NoConsent`; never charged until the donor confirms |
| Attacker creates 300 pledges of 1.00 EGP to test stolen cards | Minimum amount, first save through 3-D Secure, rate limit per IP and donor, fraud rules (`domains/fintech/fraud-velocity-rules.md`) → `429` |
| Donor posts another tenant's `FundId` or reads another donor's pledge | `404`; pledges are loaded `WHERE "TenantId" = $t AND "DonorId" = $me` |
| Data at 100×: 300k pledges due on 1 Ramadan | Due ids from partial index `(NextDueOn) WHERE "Status" = 'Active'` in batches of 500; one short transaction per pledge with `SKIP LOCKED`; charges leave through the Outbox at the gateway's rate |
| Twice / parallel: two run workers pick the same pledge | `SKIP LOCKED` plus the unique `(TenantId, PledgeId, DueOn)`: one donation, one Outbox charge (dedupe key), one charge at the provider |
| Payment webhook delivered twice | `ProcessedWebhooks` absorbs it; one receipt number, one fund entry |

## Example — Standard, Bun + Hono + Drizzle

```ts
const DaysInMonth = (Y: number, M: number) => new Date(Date.UTC(Y, M, 0)).getUTCDate()
const Pad = (N: number) => String(N).padStart(2, "0")

export function NextDue(P: { Frequency: string; AnchorDay: number }, Day: string) {
  const [Y, M, D] = Day.split("-").map(Number)
  if (P.Frequency === "Weekly") return new Date(Date.UTC(Y, M - 1, D + 7)).toISOString().slice(0, 10)
  const Step = P.Frequency === "Yearly" ? 12 : 1
  const NY = Y + Math.floor((M - 1 + Step) / 12)
  const NM = ((M - 1 + Step) % 12) + 1
  return `${NY}-${Pad(NM)}-${Pad(Math.min(P.AnchorDay, DaysInMonth(NY, NM)))}`
}

export async function RunPledge(Tx: TTx, TenantId: string, PledgeId: string, TodayCairo: string) {
  const [P] = await Tx.select().from(DonationPledges)
    .where(and(eq(DonationPledges.TenantId, TenantId), eq(DonationPledges.Id, PledgeId), eq(DonationPledges.Status, "Active"), lte(DonationPledges.NextDueOn, TodayCairo)))
    .for("update", { skipLocked: true })
  if (!P) return null
  const Due: string[] = []
  let Day = P.NextDueOn
  while (Day <= TodayCairo && Due.length < 400) { Due.push(Day); Day = NextDue(P, Day) }
  const CaughtUp = Day > TodayCairo
  const Row = (DueOn: string, Status: string) => ({ TenantId: P.TenantId, PledgeId: P.Id, DonorId: P.DonorId, FundId: P.FundId, DueOn, AmountMinor: P.AmountMinor, Currency: P.Currency, Status })
  const Missed = CaughtUp ? Due.slice(0, -1) : Due
  if (Missed.length) await Tx.insert(Donations).values(Missed.map((D) => Row(D, "Missed"))).onConflictDoNothing()
  await Tx.update(DonationPledges).set({ NextDueOn: Day })
    .where(and(eq(DonationPledges.TenantId, P.TenantId), eq(DonationPledges.Id, P.Id)))
  if (!CaughtUp) return null
  const [Donation] = await Tx.insert(Donations).values(Row(Due[Due.length - 1], "Pending")).onConflictDoNothing().returning({ Id: Donations.Id })
  if (!Donation) return null
  await EnqueueMany(Tx, P.TenantId, [{ Name: "Donation.Charge", Data: { DonationId: Donation.Id, Attempt: 1 }, DedupeKey: `DonationCharge:${Donation.Id}:1` }])
  return Donation.Id
}
```

The selection job lists due `(TenantId, Id)` pairs by the partial index and calls `RunPledge` in its own transaction per pledge, so one bad pledge rolls back alone. A pledge more than 400 periods behind is marked `Missed` in chunks and charged only on the run that reaches today. `Donation.Charge` loads the donation and pledge with `TenantId`, skips anything not `Pending`, and calls the provider with the stored amount. `NextDue` advances from the previous due date, never from today, so a late run does not shift the cycle.

Other stacks: the same unique `(TenantId, PledgeId, DueOn)` with `INSERT … ON CONFLICT DO NOTHING` in any SQL client.

## Verify

- [ ] `[M]` Running the job twice, and in two processes at once, gives one donation and one charge per pledge and period.
- [ ] `[M]` A pledge cancelled before the run is never charged.
- [ ] `[S]` With the run stopped for two periods, the restart charges one period and records the other `Missed`.
- [ ] `[S]` `NextDue` gives 2027-02-28 then 2027-03-31 for anchor 31; weekly adds 7 days across month ends.
- [ ] `[S]` A hard decline pauses the pledge and sends no retry.
- [ ] `[A]` 300k due pledges finish in resumable batches with memory flat.

## Pitfalls

- **Subscription-style catch-up** → a donor charged three months at once after downtime → only the latest period, the rest `Missed`.
- **"Already charged this month?" checked in JS** → double charge with two workers → unique `(TenantId, PledgeId, DueOn)`.
- **Fund read from today's campaign instead of the pledge** → zakat lands in a general campaign → fund stored on the pledge and copied to the donation.
- **Provider call inside the run's transaction** → locks held for seconds, duplicates on retry → Outbox job after commit.

## Related

`domains/nonprofit/zakat-campaigns.md` · `domains/nonprofit/sponsorships.md` · `domains/billing/subscriptions.md` · `domains/payments-egypt/saved-cards-tokenization.md` · `domains/payments-egypt/fawry-reference-pay.md` · `backend/reliability/background-jobs.md`
