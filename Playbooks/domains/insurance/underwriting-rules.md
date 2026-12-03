# Underwriting rules and authority

- **Situation:** which risks we accept, load, refer or decline ("نقبل العربية دي؟", "سن السواق اقل من 25", "العربية عمرها اكتر من 10 سنين", "الحالة دي محتاجة موافقة الاكتتاب"), loadings and discounts, no-claims discount, underwriter authority limits, a referral queue, rules that change during the year.
- **Skip when:** the insurer prices and accepts everything on its side and the app only forwards applications; one product with a fixed price and no acceptance rules.
- **Decision:** underwriting rules are versioned data per product (`UwRuleSets` + typed `UwRules`), evaluated by one pure function over server-validated inputs into `Accept`, `Refer` or `Decline` plus loadings in basis points and the ids of the rules that fired; the result is stored on the quote with the rule-set version, a `Refer` is decided only by an underwriter whose dated authority covers the sum insured and the loading or discount, and a decided quote is never re-evaluated. Outcome names, codes and the combination method are defaults when the project has none; typed rules (never `eval`), server-derived inputs, authority checks and the tenant filter are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A handful of hard declines and referrals, one underwriter |
| Standard | Several products, loadings and discounts, NCD ladder, authority levels, referral queue |
| Advanced | Underwriters edit rule sets themselves, back-testing before activation, aggregate exposure limits |

## Rules

### Minimum — always, never cut

- Outcome precedence: any `Decline` fired → `Decline`; else any `Refer` → `Refer`; else `Accept`. A rule whose input field is missing counts as `Refer`; missing data never passes silently.
- Inputs that decide risk are derived on the server, not typed by sales: driver age from the national ID birth date (`domains/egypt/national-id.md`) as of the **inception date**, vehicle age from the model year as of inception, claims history from our own claims table.
- Every evaluation writes `UwDecisions(TenantId, QuoteId, RuleSetId, Outcome, FiredRuleIds, LoadingBps, DecidedBy, Reason, CreatedAt)`; `DecidedBy` is `System` or the underwriter.
- A `Referred` quote cannot be accepted or issued → `409 QUOTE_REFERRED`; a `Declined` one → `409 QUOTE_DECLINED`.
- Authority: `UnderwriterAuthorities(TenantId, UserId, ProductCode, MaxSumInsuredMinor, MaxDiscountBps, MaxLoadingBps, CanOverrideDecline, ValidFrom, ValidTo)`; a decision outside it → `403 AUTHORITY_EXCEEDED` and the referral escalates through `backend/workflows/approvals.md`. Limits are inclusive (`<=`) and in piasters.
- The person who created the quote cannot decide its referral → `403 SELF_APPROVAL_FORBIDDEN`.
- Rules are typed JSON with a closed set of fields per product and operators (`lt`, `lte`, `gt`, `gte`, `eq`, `in`), validated on save → else `400 VALIDATION_FAILED`; never `eval`, `new Function` or SQL built from rule text.
- Every query filters `TenantId`; a quote or rule set of another tenant → `404`.

### Standard — adds

- Rule sets move `Draft → Active → Retired`, each `Active` set with `ValidFrom`; the quote stores the set in force when it was rated. Activating a new set never touches quotes already rated.
- Loadings combine by the set's stated `Method`: `Multiplicative` (default, rules applied in `Priority` order, each step rounded half-up) or `Additive` (bps summed, the total floored at −5,000, applied once). Each rule's loading is bounded on save to −5,000…+50,000 bps, so a premium can never reach zero or go negative.
- No-claims discount: a dated ladder table `(ProductCode, ClaimFreeYears, DiscountBps, ValidFrom)`; claim-free years count terms with no at-fault paid claim; NCD claimed from another insurer needs an uploaded letter and is `Refer` until verified.
- Medical products: age bands, waiting periods and pre-existing condition exclusions are recorded as clauses on the policy version, not as free text (`domains/insurance/medical-network-approvals.md` reads them).
- Factors the law forbids (confirm the list with the owner's lawyer) are not in the field catalogue at all, so no rule can use them.
- The referral queue is a list of `Referred` quotes for the underwriter's products, oldest first, with the fired rule texts; an SLA reminder runs from `backend/workflows/scheduled-jobs.md`.

### Advanced — adds

- Back-test a draft set against the last N quotes before activation and show how many outcomes and premiums change.
- Aggregate exposure: total sum insured per client, fleet or location across active policies, read in SQL under an advisory lock per risk key; above the treaty or owner limit → `Refer`.
- Blacklists of VINs or national IDs are stored as keyed hashes and matched by hash.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Driver turns 25 the day after inception, rule "age < 25 → +2,500 bps" | Age at inception is 24: loading applies; age computed on the Cairo inception date, not today |
| Sum insured exactly 2,000,000.00 with authority 2,000,000.00 | Allowed (`<=`); 2,000,000.01 → `403 AUTHORITY_EXCEEDED` and escalation |
| Two loadings +2,000 and +1,000 bps on 10,000.00, multiplicative | 12,000.00 then 13,200.00; additive would give 13,000.00; the set's method decides, stored on the decision |
| Rule for `ClaimsLast3Years` but the client is new and the field is absent | `Refer`, with the rule id listed; never `Accept` by default |
| Rule set activated at 12:00 while 30 quotes are open | Those quotes keep their set and price; only new or re-rated quotes use the new set |
| Rule saved as `{ "Field": "Age", "Op": "process.exit()" }` | `400 VALIDATION_FAILED`; nothing executes |
| Sales calls accept on a `Referred` quote through the API | `409 QUOTE_REFERRED` |
| Underwriter applies a 3,000 bps discount with 2,000 authority | `403 AUTHORITY_EXCEEDED`; nothing written |
| Quote or rule set id of another tenant | `404 QUOTE_NOT_FOUND`; no rule text revealed |
| Old quotes rated before rules existed | Not re-evaluated; issuing one requires a new quote version |
| Data at 100×: 300 rules, 50,000 quotes a day | The set is loaded once per immutable version id and cached in memory; evaluation is a loop over rules with no query per rule; the queue uses a partial index `(TenantId, ProductCode, CreatedAt) WHERE "Status" = 'Referred'` |
| Twice / parallel: two underwriters decide the same referral | The quote row lock serialises them; the second finds it no longer `Referred` → `409 ALREADY_DECIDED`; one decision row |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TOp = "lt" | "lte" | "gt" | "gte" | "eq" | "in"
type TValue = number | string
type TRule = { Id: string; Field: string; Op: TOp; Value: TValue | TValue[]; Outcome: "Accept" | "Refer" | "Decline"; LoadingBps: number }
type TRuleSet = { Id: string; Method: "Multiplicative" | "Additive"; Rules: TRule[] }

const Test: Record<TOp, (A: TValue, B: TValue | TValue[]) => boolean> = {
  lt: (A, B) => A < (B as TValue), lte: (A, B) => A <= (B as TValue), gt: (A, B) => A > (B as TValue),
  gte: (A, B) => A >= (B as TValue), eq: (A, B) => A === B, in: (A, B) => Array.isArray(B) && B.includes(A),
}

export function Evaluate(Set: TRuleSet, Inputs: Record<string, TValue>, NetMinor: bigint) {
  const Missing = Set.Rules.filter((R) => !Object.hasOwn(Inputs, R.Field))
  const Fired = Set.Rules.filter((R) => Object.hasOwn(Inputs, R.Field) && Test[R.Op](Inputs[R.Field], R.Value))
  const Outcome = Fired.some((R) => R.Outcome === "Decline") ? "Decline" : Fired.some((R) => R.Outcome === "Refer") || Missing.length ? "Refer" : "Accept"
  const ApplyBps = (Amount: bigint, Bps: number) => (Amount * BigInt(10_000 + Bps) + 5_000n) / 10_000n
  const PremiumMinor = Set.Method === "Additive"
    ? ApplyBps(NetMinor, Math.max(-5_000, Fired.reduce((S, R) => S + R.LoadingBps, 0)))
    : Fired.reduce((P, R) => (R.LoadingBps ? ApplyBps(P, R.LoadingBps) : P), NetMinor)
  return { Outcome, PremiumMinor, RuleIds: [...Fired, ...Missing].map((R) => R.Id) }
}

export async function DecideReferral(TenantId: string, UserId: string, QuoteId: string, Accept: boolean, LoadingBps: number, Reason: string) {
  return Db.transaction(async (Tx) => {
    const [Q] = await Tx.select().from(Quotes).where(and(eq(Quotes.TenantId, TenantId), eq(Quotes.Id, QuoteId))).for("update")
    if (!Q) throw new AppError("QUOTE_NOT_FOUND", 404)
    if (Q.Status !== "Referred") throw new AppError("ALREADY_DECIDED", 409, { Current: Q.Status })
    if (Q.CreatedBy === UserId) throw new AppError("SELF_APPROVAL_FORBIDDEN", 403)
    const Today = sql`(now() AT TIME ZONE 'Africa/Cairo')::date`
    const [Auth] = await Tx.select().from(UnderwriterAuthorities).where(and(eq(UnderwriterAuthorities.TenantId, TenantId),
      eq(UnderwriterAuthorities.UserId, UserId), eq(UnderwriterAuthorities.ProductCode, Q.ProductCode),
      lte(UnderwriterAuthorities.ValidFrom, Today), or(isNull(UnderwriterAuthorities.ValidTo), gt(UnderwriterAuthorities.ValidTo, Today))))
    const Within = Auth && Q.SumInsuredMinor <= Auth.MaxSumInsuredMinor && LoadingBps >= -Auth.MaxDiscountBps && LoadingBps <= Auth.MaxLoadingBps
    if (!Within) throw new AppError("AUTHORITY_EXCEEDED", 403)
    const Net = (Q.NetPremiumMinor * BigInt(10_000 + LoadingBps) + 5_000n) / 10_000n
    await Tx.insert(UwDecisions).values({ TenantId, QuoteId, RuleSetId: Q.UwRuleSetId, Outcome: Accept ? "Accept" : "Decline", LoadingBps, DecidedBy: UserId, Reason })
    await Tx.update(Quotes).set({ Status: Accept ? "Quoted" : "Declined", NetPremiumMinor: Net })
      .where(and(eq(Quotes.TenantId, TenantId), eq(Quotes.Id, QuoteId), eq(Quotes.Status, "Referred")))
  })
}
```

`LoadingBps` (−5,000…+50,000) and `Reason` (1–500 characters) are validated at the edge. Overriding a system `Decline` is a separate action on a `Declined` quote with the same lock and checks plus `CanOverrideDecline`; without it → `403 AUTHORITY_EXCEEDED`.

Other stacks: a decision-table library is fine if rules stay typed data with a version id; the stored decision row is what matters.

## Verify

- [ ] `[M]` A rule set with a `Decline` and a `Refer` rule both firing returns `Decline`.
- [ ] `[M]` A missing input field yields `Refer`, never `Accept`.
- [ ] `[M]` Deciding outside authority returns 403; deciding one's own quote returns 403.
- [ ] `[S]` Activating a new rule set leaves rated quotes' premiums and decisions unchanged.
- [ ] `[S]` Two parallel decisions on one referral: one succeeds, one 409.
- [ ] `[A]` A back-test report lists the quotes whose outcome would change.

## Pitfalls

- **Age from `today − birth date`** → the loading flips during the quote's validity → age at inception.
- **Rules as strings run through `eval`** → remote code execution by anyone who edits rules → typed operators.
- **Re-running rules at issue** → the client's accepted price changes → store the decision with the set version.
- **Authority checked in the UI only** → any underwriter approves any amount through the API → server check per decision.

## Related

`domains/insurance/policies-quotes.md` · `backend/workflows/approvals.md` · `domains/egypt/national-id.md` · `domains/fintech/fraud-velocity-rules.md` · `backend/auth/rbac.md`
