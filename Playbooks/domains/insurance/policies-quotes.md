# Insurance quotes and policies

- **Situation:** quoting motor, medical, property or travel insurance ("عرض سعر تامين", "شامل ولا اجباري"), issuing the policy (اصدار الوثيقة), policy numbers, premium with taxes, stamp duty and fees, sum insured, cover start and end, "the premium changed after we sent the quote", broker or insurer back office.
- **Skip when:** the app only resells an insurer's embedded product and stores the insurer's policy id and premium as received; mid-term changes and renewals are `domains/insurance/renewals-endorsements.md`; employer group medical as an HR benefit is `domains/hr/medical-insurance-benefits.md`.
- **Decision:** a quote is a priced, expiring snapshot (validated inputs, rating-table and rule-set versions, premium lines) that issuing turns into a `Policies` header plus an immutable `PolicyVersions` row 1; no issued version is ever updated. Premium is integer piasters: `NetPremiumMinor` from the rating plus one `PremiumCharges` row per tax or fee, each computed from a dated `ChargeRates` row the owner's accountant confirmed, with `GrossPremiumMinor = NetPremiumMinor + charges` enforced by a `CHECK`. Statuses, codes, validity days and the cover-start rule are defaults when the project or owner has none; snapshot-on-issue, the tenant filter and integer money are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One insurer, a few products, staff quote and issue by hand |
| Standard | Several products and insurers, quote versions, online acceptance, charge tables, referral to underwriting |
| Advanced | Aggregator or public quoting at volume, several currencies, co-insurance shares |

## Rules

### Minimum — always, never cut

- `Quotes(TenantId, QuoteGroupId, VersionNo, ProductCode, Inputs jsonb, RatingTableVersionId, UwRuleSetId, NetPremiumMinor, SumInsuredMinor, InceptionDate date, ValidUntil timestamptz, Status)`; statuses `Draft → Quoted → (Referred) → Accepted → Issued`, plus `Expired`, `Declined`, `Superseded`.
- Inputs are validated at the edge with bounds: sum insured a decimal string of at most 13 integer digits parsed once to piasters (`backend/data/money.md`), vehicle model year 1950 to next year, dates real `YYYY-MM-DD`, free text at most 500 characters → else `400 VALIDATION_FAILED` with `Details`.
- Issuing locks the quote (`FOR UPDATE`, tenant in the `WHERE`), accepts only `Accepted` with `ValidUntil > now()`; an expired quote → `409 QUOTE_EXPIRED` and a new quote version priced on today's tables. The old quote is never re-priced.
- The issued premium is the quote's snapshot. A rating table changed between quote and issue does not change it; that is what quote validity means.
- Cover is never backdated by default: an inception date before today in `Africa/Cairo` → `409 BACKDATED_COVER`, unless an underwriter with that authority approved it with a signed no-known-loss declaration (`domains/insurance/underwriting-rules.md`).
- Every charge (stamp duty, supervision or regulator fees, issue fee, policy tax) comes from `ChargeRates(TenantId, ProductCode, ChargeCode, Basis, RateBps, AmountMinor, ValidFrom, ValidTo, Source, ConfirmedBy)`; no row in force for a required charge → `409 CHARGE_RATE_MISSING` naming the codes, never a silent zero. The rates themselves are the accountant's or lawyer's to enter; this file states none.
- The policy number comes from `NextNumber` (`backend/data/ids-and-numbers.md`) after every check, in the issuing transaction; `UNIQUE (TenantId, QuoteId)` on `Policies` makes a second issue impossible.
- Every read and write filters `TenantId`; a client portal also filters the client; another tenant's or client's quote or policy id → `404`.

### Standard — adds

- Rating is a pure function `Rate(Inputs, Table) → Lines` in piasters: base rate in bps of sum insured, loadings and discounts in bps applied in a stated order (multiplicative by default, each step rounded half-up), then the product's minimum premium. Every step is kept in `RatingSnapshot`, so "why 7,350.00" is answerable years later.
- Changing any input after `Quoted` creates `VersionNo + 1` in the same group and marks the old one `Superseded`; accepting a superseded version → `409 QUOTE_SUPERSEDED`.
- Term: `InceptionDate` and `ExpiryDate` are Cairo calendar dates (expiry exclusive, one year later; a 29 February start ends on 1 March); `InceptionAt` is 00:00 Cairo of the start date, or the issue instant when issued on that same day; `ExpiryAt` is 00:00 Cairo of `ExpiryDate`, converted by the zone (`backend/data/time-zones.md`), never a fixed `+02:00`. `TermDays` is stored for pro-rata.
- `PolicyVersions` stores `WordingVersionId`, so a claim reads the clauses that were sold, not today's wording.
- Binding rule is the owner's, stated once: issue only after the full premium or the first installment is captured (`domains/insurance/premium-installments.md`), or on an approved broker credit line.
- Compulsory third-party motor (اجباري) and comprehensive motor (شامل) are separate products with separate charge rows; never one premium for both.
- The policy PDF and notifications go through the Outbox after commit (`architecture/events-side-effects.md`, `backend/files/pdf-generation.md`).

### Advanced — adds

- Public or aggregator quoting is rate-limited per IP and API key (`backend/reliability/rate-limit.md`); anonymous quotes hold no name or national ID until acceptance.
- Policies in USD or EUR keep their currency; charges follow the accountant's rule per currency (`domains/accounting/multi-currency.md`).
- Co-insurance: `PolicyShares(PolicyVersionId, InsurerId, ShareBps)` summing to 10,000, remainder on the lead insurer.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Client accepts one minute after `ValidUntil` | `409 QUOTE_EXPIRED`; a new version is rated on today's table and rules |
| Rating table changed after the quote, client accepts within validity | Issued at the quoted snapshot price; the new table applies to new quotes only |
| Stamp-duty row ends 31 December, policy incepts 1 January, no new row entered | `409 CHARGE_RATE_MISSING { Codes: ["StampDuty"] }`; nothing issued; finance alerted to confirm the new value |
| Inception date set to yesterday by a sales user | `409 BACKDATED_COVER`; only an approved backdating step with a no-loss declaration passes |
| Policy starting 29 February 2028 | `ExpiryDate` 1 March 2029, `TermDays` 366; `ExpiryAt` is 00:00 Cairo that day |
| Sum insured `"1,500,000.555"` or `"9999999999999999"` | `400 VALIDATION_FAILED`; never rounded or truncated |
| Client changes the car's model year after `Quoted`, then accepts the old link | Old version is `Superseded`: `409 QUOTE_SUPERSEDED` |
| Policies migrated from a legacy system without a charge breakdown | One `Legacy` charge row equal to gross minus net as imported; never recomputed from today's rates |
| Broker user of tenant A opens tenant B's quote id | `404 QUOTE_NOT_FOUND`; same answer as an unknown id |
| Data at 100×: 50,000 aggregator quotes a day | Rating runs in memory on a table cached by immutable version id; quotes indexed `(TenantId, Status, ValidUntil)`; expired anonymous quotes purged after the retention period (`backend/data/data-retention.md`) |
| Twice / parallel: "Issue" clicked twice, or the payment callback and staff issue at once | The quote row lock serialises them; the second sees `Issued` and returns the same policy; `UNIQUE (TenantId, QuoteId)` is the backstop |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TRate = { ChargeCode: string; Basis: string | null; RateBps: number | null; AmountMinor: bigint | null }

export function ChargeAmount(R: TRate, NetMinor: bigint, SumInsuredMinor: bigint) {
  if (R.Basis === "Fixed" && R.AmountMinor !== null) return R.AmountMinor
  if (R.RateBps === null) throw new AppError("CHARGE_RATE_MISSING", 409, { Codes: [R.ChargeCode] })
  const Base = R.Basis === "PercentOfNet" ? NetMinor : R.Basis === "PercentOfSumInsured" ? SumInsuredMinor : null
  if (Base === null) throw new AppError("CHARGE_RATE_MISSING", 409, { Codes: [R.ChargeCode] })
  return (Base * BigInt(R.RateBps) + 5_000n) / 10_000n
}

export async function IssuePolicy(TenantId: string, QuoteId: string, UserId: string, IssueYear: number) {
  return Db.transaction(async (Tx) => {
    const [Q] = await Tx.select().from(Quotes).where(and(eq(Quotes.TenantId, TenantId), eq(Quotes.Id, QuoteId))).for("update")
    if (!Q) throw new AppError("QUOTE_NOT_FOUND", 404)
    if (Q.Status === "Issued") return { PolicyId: Q.PolicyId }
    if (Q.Status !== "Accepted") throw new AppError("INVALID_TRANSITION", 409, { Current: Q.Status, Requested: "Issued" })
    if (Q.ValidUntil.getTime() <= Date.now()) throw new AppError("QUOTE_EXPIRED", 409)
    const Rates = await Tx.select({ ChargeCode: ProductCharges.ChargeCode, Basis: ChargeRates.Basis, RateBps: ChargeRates.RateBps, AmountMinor: ChargeRates.AmountMinor })
      .from(ProductCharges)
      .leftJoin(ChargeRates, and(eq(ChargeRates.TenantId, ProductCharges.TenantId), eq(ChargeRates.ProductCode, ProductCharges.ProductCode),
        eq(ChargeRates.ChargeCode, ProductCharges.ChargeCode), lte(ChargeRates.ValidFrom, Q.InceptionDate),
        or(isNull(ChargeRates.ValidTo), gt(ChargeRates.ValidTo, Q.InceptionDate))))
      .where(and(eq(ProductCharges.TenantId, TenantId), eq(ProductCharges.ProductCode, Q.ProductCode)))
    const Missing = Rates.filter((R) => R.Basis === null).map((R) => R.ChargeCode)
    if (Missing.length) throw new AppError("CHARGE_RATE_MISSING", 409, { Codes: Missing })
    const Charges = Rates.map((R) => ({ ChargeCode: R.ChargeCode, AmountMinor: ChargeAmount(R, Q.NetPremiumMinor, Q.SumInsuredMinor) }))
    const Gross = Charges.reduce((S, C) => S + C.AmountMinor, Q.NetPremiumMinor)
    const Seq = await NextNumber(Tx, TenantId, "Policy", IssueYear)
    const [Policy] = await Tx.insert(Policies).values({ TenantId, QuoteId, PolicyNumber: `${Q.ProductCode}-${IssueYear}-${String(Seq).padStart(6, "0")}`, ClientId: Q.ClientId, CurrentVersionNo: 1 }).returning({ Id: Policies.Id })
    const [Version] = await Tx.insert(PolicyVersions).values({ TenantId, PolicyId: Policy.Id, VersionNo: 1, Kind: "New", EffectiveDate: Q.InceptionDate, EffectiveAt: Q.InceptionAt, ExpiryAt: Q.ExpiryAt,
      SumInsuredMinor: Q.SumInsuredMinor, AnnualNetMinor: Q.NetPremiumMinor, NetPremiumMinor: Q.NetPremiumMinor, ChargesMinor: Gross - Q.NetPremiumMinor, GrossPremiumMinor: Gross, IssuedBy: UserId }).returning({ Id: PolicyVersions.Id })
    if (Charges.length) await Tx.insert(PremiumCharges).values(Charges.map((C) => ({ TenantId, PolicyVersionId: Version.Id, ...C })))
    await Tx.update(Quotes).set({ Status: "Issued", PolicyId: Policy.Id }).where(and(eq(Quotes.TenantId, TenantId), eq(Quotes.Id, QuoteId), eq(Quotes.Status, "Accepted")))
    await Enqueue(Tx, TenantId, "PolicyDocument", { PolicyVersionId: Version.Id })
    return { PolicyId: Policy.Id }
  })
}
```

`PolicyVersions` has `CHECK ("GrossPremiumMinor" = "NetPremiumMinor" + "ChargesMinor")` (`ChargesMinor` equals the sum of its `PremiumCharges` rows, written in the same insert), unique `(TenantId, PolicyId, VersionNo)`, and a trigger that rejects any `UPDATE` or `DELETE`. `ChargeRates` ranges per `(TenantId, ProductCode, ChargeCode)` cannot overlap: an exclusion constraint on `daterange("ValidFrom", "ValidTo")` with `btree_gist`. The backdating and acceptance checks run when the quote moves to `Accepted`.

Other stacks: the same snapshot-then-issue in one transaction; a rules engine product does not remove the stored snapshot.

## Verify

- [ ] `[M]` Changing a rating table or charge rate leaves every issued `PolicyVersions` row and its `PremiumCharges` unchanged.
- [ ] `[M]` Issuing an expired quote returns 409 `QUOTE_EXPIRED`; issuing twice in parallel yields one policy.
- [ ] `[M]` A missing charge rate blocks issue with 409 and lists the code.
- [ ] `[S]` For every issued version, gross equals net plus the sum of its charge rows.
- [ ] `[S]` A 29 February inception gives a 366-day term ending 1 March.
- [ ] `[A]` Anonymous public quotes contain no personal data and are rate-limited.

## Pitfalls

- **Re-rating at issue from today's tables** → the client pays a price never quoted → issue the snapshot.
- **Tax or stamp-duty percentages as constants in code** → wrong premiums from the day the law changes → dated `ChargeRates` rows confirmed by the accountant.
- **`UPDATE "Policies" SET "SumInsured" = …`** → claims and commissions read a state that never existed → new version.
- **Cover start as `new Date()` in UTC at midnight** → two hours of cover missing or added → Cairo date through the zone.

## Related

`domains/insurance/underwriting-rules.md` · `domains/insurance/renewals-endorsements.md` · `domains/insurance/premium-installments.md` · `domains/insurance/broker-commissions.md` · `backend/data/money.md` · `backend/data/ids-and-numbers.md` · `backend/workflows/state-machines.md`
