# Zakat, campaigns and restricted funds

- **Situation:** a charity or NGO (جمعية خيرية / مؤسسة) collects zakat, sadaqa, zakat al-fitr and campaign donations ("حملة الشتا", "شنطة رمضان", "كفالة"), shows a progress bar towards a target, spends on cases and programmes, "فلوس الزكاة اتصرفت على مرتبات", "الحملة خلصت وفاضل فلوس", the auditor asks how much zakat is still unspent.
- **Skip when:** the organisation takes only unrestricted general donations and spends them freely (plain income in `domains/accounting/general-ledger.md`). Monthly pledges: `domains/nonprofit/recurring-donations.md`; goods: `domains/nonprofit/in-kind-distribution.md`.
- **Decision:** every donation line lands in exactly one `Funds` row (kind `Zakat`, `ZakatFitr`, `Sadaqa`, `General`, or `Restricted` per campaign or purpose) chosen by the donor and never reclassified by staff; each fund is an append-only `FundEntries` sub-ledger with a cached balance that cannot go negative, spending from a fund must match the uses its dated `FundPolicies` row allows, and transfers between funds follow a fixed allow-list in which zakat never flows to another fund and restricted money moves only by a recorded board release. What zakat may be spent on, any admin share and the zakat al-fitr amount are rows the organisation's sharia board confirms and dates, never values we state; table and code names are defaults when the project has none.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Zakat and general donations kept apart, one campaign at a time |
| Standard | Several campaigns and purposes, online payments, disbursements to cases, auditor reports |
| Advanced | Several branches and bank accounts per fund kind, zakat al-fitr season, holding-age alerts, board approvals in the system |

## Rules

### Minimum — always, never cut

- `Funds(Id, TenantId, Kind, Name, CampaignId null, Purpose, Currency, BalanceMinor bigint CHECK >= 0, Status: Open | Closed)`; `FundEntries(Id, TenantId, FundId, AmountMinor signed, Kind: Donation | Disbursement | Transfer | Fee | Refund | Reversal, ReferenceType, ReferenceId, BusinessDate, CreatedBy)` with unique `(TenantId, ReferenceType, ReferenceId, Kind, FundId)`; the app role has no `UPDATE` or `DELETE` on entries.
- A payment covering zakat and sadaqa is two `DonationLines`, one per fund; a line never spans funds, and the line's fund comes from the donor's choice on the form or receipt, not from staff later.
- Money leaves a fund only by `UPDATE "Funds" SET "BalanceMinor" = "BalanceMinor" - $1 WHERE "TenantId" = $t AND "Id" = $f AND "BalanceMinor" >= $1 RETURNING`, with its entry in the same transaction; no row → `409 FUND_INSUFFICIENT` (`backend/data/concurrency.md`).
- `FundPolicies(TenantId, FundKind, AllowedUses text[], AdminShareBps, MaxHoldingDays, EffectiveFrom, BoardDecisionRef, ConfirmedBy)` are dated rows (`backend/data/effective-dating.md`); with no row confirmed for the date, spending from that fund kind is refused (`409 FUND_POLICY_MISSING`), never defaulted. Screens and receipts say "per the organisation's sharia board", never a ruling of ours.
- A disbursement names a `UseCode` from the policy row in force on its date; a use outside it → `409 FUND_USE_NOT_ALLOWED`. Zakat disbursements to a person also need the case's zakat eligibility decision (`domains/nonprofit/beneficiary-cases.md`) → else `409 ZAKAT_NOT_ELIGIBLE`.
- Transfers use one allow-list in code: `General → Sadaqa | Restricted`, `Sadaqa → General | Restricted`, nothing into `Zakat` or `ZakatFitr` (only donors create zakat), nothing out of `Zakat` or `ZakatFitr` (they leave only as disbursements to allowed uses), and out of `Restricted` only by a board-approved release recorded with its decision reference; anything else → `409 FUND_TRANSFER_FORBIDDEN`.
- Every query and UPDATE filters `TenantId`; a fund, campaign or disbursement id of another tenant → `404`. Amounts are integer piasters (`backend/data/money.md`), 1 to 15 digits, validated at the edge.

### Standard — adds

- Gateway and bank fees on a zakat or restricted donation are posted to the `General` fund's expenses by default, so the zakat fund records the gross amount; charging them to the fund itself needs the policy row's explicit permission.
- The admin share (if any) is taken by one allocation job per period: the period's receipts × the policy's `AdminShareBps` ÷ 10,000, rounded down per fund, spent through `SpendFromFund` with `UseCode = AdminShare` (so the policy row must list that use) and `ReferenceId` = fund and period; with `AdminShareBps = 0` (the default until the board sets a value) the job takes nothing.
- Campaigns: `Campaigns(Id, TenantId, FundId, TargetMinor, RaisedMinor, StartsOn, EndsOn, OverTargetRule: KeepInFund | CloseDonations, Status)`; `RaisedMinor` moves by relative update in the donation's transaction; the public bar reads it, never `SUM` per page view.
- A campaign that ends keeps its fund restricted; leftover money is spent on the same purpose or released only by a recorded board decision, and donors above the owner's threshold are told before a release.
- A donation tagged wrongly is corrected by a `Reversal` entry and a new line with the donor's confirmation reference (`ConfirmationRef`), never by editing the line; `backend/data/audit-log.md` records who did it.
- Zakat al-fitr: `ZakatFitrRates(Year, PerPersonMinor, AnnouncedBy, EffectiveFrom, DistributeBy timestamptz)`; donations are `Persons × PerPersonMinor`; a payment received after `DistributeBy` goes to a `FitrLate` holding state and follows the board's dated rule for late fitr, never counted as fitr silently.
- `BusinessDate` is the Africa/Cairo date of the receipt; reports per fund and campaign group by it and give opening balance, received, spent, transferred and closing balance.
- Export to the books is one journal per day per fund kind with the fund as a cost-centre dimension (`domains/accounting/cost-centres.md`).

### Advanced — adds

- Holding age: a daily job alerts when the oldest unspent zakat (FIFO over entries) is older than the policy's `MaxHoldingDays`.
- A separate bank account per fund kind, reconciled per fund (`domains/accounting/bank-reconciliation.md`).
- Board decisions (release, use list, admin share) go through `backend/workflows/approvals.md` and become the policy rows they approve.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Finance tries to pay salaries (`UseCode = Salaries`) from the zakat fund, policy has no such use | `409 FUND_USE_NOT_ALLOWED`; nothing posted |
| Transfer of 50,000.00 from `Zakat` to `General` to cover a cash gap, even with a board decision | `409 FUND_TRANSFER_FORBIDDEN`; zakat has no transfer path, only disbursements to allowed uses |
| Zakat disbursement to a case approved for aid but not marked zakat-eligible | `409 ZAKAT_NOT_ELIGIBLE` |
| 1,000.00 zakat by card, gateway fee 2.75% | Zakat fund +100,000 piasters; `General` −2,750 as `Fee` with the same `ReferenceId`; zakat fund never shows the fee |
| Admin-share job with `AdminShareBps = 0` on zakat and 500 on a campaign fund that received 333.33 in the period | Zakat: no entry. Campaign: 1,666 piasters (16.66, rounded down) as one `AdminShare` disbursement; a rerun for the same period changes nothing (the entry's unique key rolls it back) |
| Donor ticked sadaqa, calls next day saying it was zakat | Reversal of the sadaqa line and a zakat line with `ConfirmationRef`; both entries visible in the fund statements |
| Fitr paid after `DistributeBy` (Eid prayer time stored as an instant) | Held as `FitrLate`; allocated by the board's late-fitr rule; the donor's receipt says so |
| No `FundPolicies` row confirmed for this year when a zakat payout is made | `409 FUND_POLICY_MISSING`; finance sees which row is missing |
| Refund of a zakat donation larger than the zakat fund's current balance | `409 FUND_INSUFFICIENT`; finance decides; never drawn from another fund automatically |
| Fund id of another tenant in a disbursement or report | `404 FUND_NOT_FOUND`; same body as an unknown id |
| Data at 100×: 5M entries, 40 campaigns, 300 donations/s on the 27th night of Ramadan | Donations touch one fund and one campaign row each (relative updates, short transactions); statements read `(TenantId, FundId, BusinessDate, Id)` keyset-paged; a hot campaign's `RaisedMinor` can be split into 8 bucket rows summed on read |
| Twice / parallel: two caseworkers pay out the last 3,000.00 of a fund at once; or one payment webhook delivered twice | Payout: the guarded decrement lets one through, the other gets `409 FUND_INSUFFICIENT`. Webhook: unique `(TenantId, ReferenceType, ReferenceId, Kind, FundId)` on entries gives one entry and one receipt |

## Example — Standard, Bun + Hono + Drizzle

```ts
const TransferAllowed: Record<string, string[]> = { General: ["Sadaqa", "Restricted"], Sadaqa: ["General", "Restricted"], Zakat: [], ZakatFitr: [], Restricted: [] }

export async function SpendFromFund(Tx: TTx, Ctx: TCtx, In: { FundId: string; AmountMinor: bigint; UseCode: string; ReferenceType: string; ReferenceId: string; BusinessDate: string }) {
  const [Fund] = await Tx.select({ Kind: Funds.Kind, Status: Funds.Status }).from(Funds)
    .where(and(eq(Funds.TenantId, Ctx.TenantId), eq(Funds.Id, In.FundId))).for("update")
  if (!Fund) throw new AppError("FUND_NOT_FOUND", 404)
  const [Policy] = await Tx.select({ AllowedUses: FundPolicies.AllowedUses }).from(FundPolicies)
    .where(and(eq(FundPolicies.TenantId, Ctx.TenantId), eq(FundPolicies.FundKind, Fund.Kind), lte(FundPolicies.EffectiveFrom, In.BusinessDate), isNotNull(FundPolicies.ConfirmedBy)))
    .orderBy(desc(FundPolicies.EffectiveFrom)).limit(1)
  if (!Policy) throw new AppError("FUND_POLICY_MISSING", 409)
  if (!Policy.AllowedUses.includes(In.UseCode)) throw new AppError("FUND_USE_NOT_ALLOWED", 409, { UseCode: In.UseCode })
  const Debited = await Tx.update(Funds).set({ BalanceMinor: sql`${Funds.BalanceMinor} - ${In.AmountMinor}` })
    .where(and(eq(Funds.TenantId, Ctx.TenantId), eq(Funds.Id, In.FundId), gte(Funds.BalanceMinor, In.AmountMinor)))
    .returning({ BalanceMinor: Funds.BalanceMinor })
  if (Debited.length === 0) throw new AppError("FUND_INSUFFICIENT", 409)
  await Tx.insert(FundEntries).values({ TenantId: Ctx.TenantId, FundId: In.FundId, AmountMinor: -In.AmountMinor, Kind: "Disbursement", ReferenceType: In.ReferenceType, ReferenceId: In.ReferenceId, BusinessDate: In.BusinessDate, CreatedBy: Ctx.UserId })
  await WriteAudit(Tx, { TenantId: Ctx.TenantId, ActorId: Ctx.UserId, Action: "Fund.Disbursed", EntityType: "Fund", EntityId: In.FundId })
  return Debited[0].BalanceMinor
}

export function AssertTransferAllowed(FromKind: string, ToKind: string, BoardDecisionRef?: string) {
  if (TransferAllowed[FromKind]?.includes(ToKind)) return
  if (FromKind === "Restricted" && BoardDecisionRef && !["Zakat", "ZakatFitr"].includes(ToKind)) return
  throw new AppError("FUND_TRANSFER_FORBIDDEN", 409, { From: FromKind, To: ToKind })
}
```

The policy row is read under the fund lock, so a policy edit and a payout cannot interleave unseen. The caller validates `AmountMinor > 0` at the edge, and the disbursement row's own unique key makes a retried payout a no-op before this runs. Zakat eligibility of the case is checked by the case module before `SpendFromFund`.

Other stacks: the same guarded decrement and allow-list in any ORM; fund accounting packages in an ERP are fine when they enforce the same allow-list.

## Verify

- [ ] `[M]` A payout with a use not on the zakat policy row returns 409 and posts nothing.
- [ ] `[M]` Zakat → General transfer is refused by the API and by a direct call to the service.
- [ ] `[M]` 20 parallel payouts over a fund holding 5 payouts' worth: 5 succeed, balance 0, never negative.
- [ ] `[S]` A card zakat donation shows gross in the zakat fund and the fee in `General`.
- [ ] `[S]` Per fund, `BalanceMinor` equals `SUM(AmountMinor)` of its entries after a mixed test.
- [ ] `[A]` The holding-age alert fires for zakat older than `MaxHoldingDays`.

## Pitfalls

- **One "donations" balance with a type column** → zakat silently funds rent → a fund per kind with its own balance.
- **Netting gateway fees into the zakat line** → zakat fund pays processing costs → gross to the fund, fee to `General`.
- **Hard-coded zakat uses or fitr amount** → the system issues religious rulings → dated board rows.
- **Staff retagging donations in place** → donor intent lost, audit broken → reversal plus donor confirmation.

## Related

`domains/nonprofit/recurring-donations.md` · `domains/nonprofit/beneficiary-cases.md` · `domains/nonprofit/sponsorships.md` · `domains/fintech/wallet-double-entry.md` · `backend/data/effective-dating.md` · `domains/accounting/cost-centres.md` · `backend/data/money.md`
