# Fraud rules and velocity limits

- **Situation:** card testing (many small failed payments), a new account moving money out fast, "حد اقصى للتحويلات في اليوم", the same card on many accounts, a beneficiary added minutes before a big transfer, block lists, a manual review queue, "حد بيجرب كروت مسروقة على الموقع".
- **Skip when:** login brute force and OTP abuse (`backend/reliability/rate-limit.md`, `backend/auth/otp.md`); the payment provider's fraud tool decides alone and we only read its verdict; KYC level limits (`domains/fintech/kyc-onboarding.md`).
- **Decision:** every money-moving request passes one synchronous rule evaluation that reads counters keyed by customer, card fingerprint, device, IP and beneficiary and returns `Allow`, `Review` or `Block` with the rule ids that fired; counters are bumped by atomic conditional upserts in the same transaction as the attempt, and rules and thresholds are versioned data owned by risk staff. Thresholds, windows and the fail-open or fail-closed choice per action are configuration confirmed with the owner (and the licence holder's rules); codes and names the project uses win, while server-derived identifiers, atomic counters and the tenant filter stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Card payments or transfers exist: a few hard velocity limits and a block list |
| Standard | Real volume: review queue, card-testing defence, new-account and new-beneficiary rules, shadow mode |
| Advanced | Wallets or lending at scale: provider risk scores as inputs, shared-device graphs, chargeback feedback |

## Rules

### Minimum — always, never cut

- Evaluate after edge validation and before any provider call, using identifiers we derive: card fingerprint from the provider's token response, IP from the trusted proxy header, customer from the session. Anything the client sends as "device" or "fingerprint" is a weak signal, never a key that can lift a block.
- `RiskCounters (TenantId, Dimension, KeyHash, WindowStart, Count, AmountMinor)` unique `(TenantId, Dimension, KeyHash, WindowStart)`; bumped with a conditional upsert so two parallel requests cannot both pass a limit.
- Keys are stored as keyed HMACs (`security/secrets.md`); raw IPs and card data never reach logs or counters.
- Every decision is stored: `FraudDecisions (AttemptId, Decision, RuleIds, RulesVersion)`, so tuning and disputes can explain it.
- A block answers the same way a bank decline does, `422 PAYMENT_DECLINED` (default code), never which rule fired.
- `BlockList (TenantId, Dimension, KeyHash, Reason, ExpiresAt, CreatedBy)` changes need `Risk.Manage` (`backend/auth/rbac.md`) and are audited (`backend/data/audit-log.md`).
- The failure mode is stated per action: an error in evaluation fails closed for money leaving (transfers, payouts) and opens to `Review` for purchases below the owner's threshold.

### Standard — adds

- Card testing: failed authorisations per IP, device and fingerprint in 10 minutes above the threshold → `Block` and a challenge; a spike in declines per merchant account alerts.
- New accounts and new beneficiaries: outgoing limits for the first hours, and a transfer above the threshold to a beneficiary added within 24 hours goes to `Review`.
- `Review` holds the money (wallet hold or authorisation, `domains/fintech/wallets.md`) with an expiry; a reviewer approves or declines; expiry declines and releases. Approving after expiry is `409 REVIEW_EXPIRED`.
- Rules run in a fixed order, each a pure function of the attempt and the counter snapshot; the first `Block` stops evaluation.
- A new rules version runs in shadow mode first: evaluated and recorded, not enforced.
- Sliding windows are sums of hourly buckets (for example the last 24) so a burst split at midnight is still caught: the closed past buckets are summed first, and only the current hour's row is bumped, with that sum inside its conditional `WHERE`.

### Advanced — adds

- Provider risk scores and 3-D Secure outcomes are inputs to rules, not verdicts on their own.
- Accounts sharing a device or card fingerprint are linked; a lost chargeback raises the risk of every linked account (`domains/fintech/chargebacks.md`).
- Counters move to Redis above a few thousand requests a second, with the database row as the record for audits.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 40 different cards tried from one IP in 5 minutes | `Block` after the threshold; every response is `422 PAYMENT_DECLINED`, identical to a bank decline; the counter keeps counting |
| 10,000 EGP split into ten transfers of 1,000 | The daily amount counter for the customer and the beneficiary catches the total |
| Five transfers at 23:59 and five at 00:01 Cairo | Daily window resets; the 24 hourly buckets rule still sees ten |
| Attacker sends a fresh `DeviceId` with each request | Ignored as a key; IP, card fingerprint and customer counters still apply |
| Many customers behind one mobile carrier IP (CGNAT) | IP thresholds are high and never the only reason for `Block`; they combine with other dimensions |
| Risk evaluation times out | The action's stated mode applies; decision stored as `Error` with the mode used |
| Reviewer approves a transfer whose hold expired | `409 REVIEW_EXPIRED`; the money was already released |
| Risk staff of tenant B reads tenant A's block list or decision | `404`; every query carries `TenantId` |
| Rules changed at noon | Decisions keep the version they ran with; earlier decisions are not re-evaluated |
| Data at 100×: 2,000 attempts a second | Per dimension one read of at most 23 past hourly rows and one upsert, both on the unique `(TenantId, Dimension, KeyHash, WindowStart)` index, in the attempt's transaction; rows older than the longest window are deleted daily in batches of 10,000; hot keys are per customer or card, not per table |
| Twice / parallel: two transfers that are each under the daily limit but over it together | Both bump the current hour's row with past buckets + row + amount `<= Limit` in the upsert's `WHERE`; the second waits on the row lock, fails the check and gets `422 PAYMENT_DECLINED` |
| Existing customers when the rules go live | Counters start empty; nothing is backfilled; block lists start from the owner's list |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function BumpCounter(Tx: TTx, TenantId: string, Dimension: string, KeyHash: string, Hour: Date, WindowHours: number, Amount: bigint, MaxCount: number, MaxAmount: bigint) {
  const Key = and(eq(RiskCounters.TenantId, TenantId), eq(RiskCounters.Dimension, Dimension), eq(RiskCounters.KeyHash, KeyHash))
  const [Prior] = await Tx.select({ Count: sql<number>`COALESCE(SUM(${RiskCounters.Count}), 0)::int`, Amount: sql<string>`COALESCE(SUM(${RiskCounters.AmountMinor}), 0)` })
    .from(RiskCounters).where(and(Key, gte(RiskCounters.WindowStart, new Date(Hour.getTime() - (WindowHours - 1) * 3_600_000)), lt(RiskCounters.WindowStart, Hour)))
  const PriorAmount = BigInt(Prior.Amount)
  if (Prior.Count + 1 > MaxCount || PriorAmount + Amount > MaxAmount) return false
  const Rows = await Tx.insert(RiskCounters)
    .values({ TenantId, Dimension, KeyHash, WindowStart: Hour, Count: 1, AmountMinor: Amount })
    .onConflictDoUpdate({
      target: [RiskCounters.TenantId, RiskCounters.Dimension, RiskCounters.KeyHash, RiskCounters.WindowStart],
      set: { Count: sql`${RiskCounters.Count} + 1`, AmountMinor: sql`${RiskCounters.AmountMinor} + ${Amount}` },
      setWhere: sql`${RiskCounters.Count} + 1 + ${Prior.Count} <= ${MaxCount} AND ${RiskCounters.AmountMinor} + ${Amount} + ${PriorAmount} <= ${MaxAmount}`,
    })
    .returning({ Count: RiskCounters.Count })
  return Rows.length > 0
}

export async function EvaluateTransfer(Tx: TTx, Ctx: TRiskContext, Rules: TRuleSet): Promise<TRiskResult> {
  const Blocked = await Tx.select({ Id: BlockList.Id }).from(BlockList)
    .where(and(eq(BlockList.TenantId, Ctx.TenantId), inArray(BlockList.KeyHash, Ctx.KeyHashes), or(isNull(BlockList.ExpiresAt), gt(BlockList.ExpiresAt, Ctx.Now)))).limit(1)
  if (Blocked.length) return { Decision: "Block", RuleIds: ["BlockList"], Version: Rules.Version }
  const Hour = new Date(Math.floor(Ctx.Now.getTime() / 3_600_000) * 3_600_000)
  for (const Rule of Rules.Velocity) {
    const Ok = await BumpCounter(Tx, Ctx.TenantId, Rule.Dimension, Ctx.Keys[Rule.Dimension], Hour, Rule.WindowHours, Ctx.AmountMinor, Rule.MaxCount, Rule.MaxAmountMinor)
    if (!Ok) return { Decision: Rule.OnExceed, RuleIds: [Rule.Id], Version: Rules.Version }
  }
  if (Ctx.BeneficiaryAgeMs < Rules.NewBeneficiaryMs && Ctx.AmountMinor > Rules.NewBeneficiaryMaxMinor) {
    return { Decision: "Review", RuleIds: ["NewBeneficiary"], Version: Rules.Version }
  }
  return { Decision: "Allow", RuleIds: [], Version: Rules.Version }
}
```

The evaluation runs inside the transfer's transaction; on `Block` the caller stores the decision in a separate short transaction and answers `422 PAYMENT_DECLINED`, so amount counters roll back with the refused transfer (a refused attempt uses no limit) while the decision row stays. Failure counters for card testing are the opposite: they are bumped in their own committed transaction when the provider declines, so they survive.

Other stacks: `INSERT … ON CONFLICT … DO UPDATE … WHERE` and a row-count check.

## Verify

- [ ] `[M]` 20 parallel transfers whose sum exceeds the hourly amount limit: the accepted ones never exceed it.
- [ ] `[M]` A blocked attempt's response body and status equal a bank decline's.
- [ ] `[M]` No raw IP or card number appears in `RiskCounters`, `FraudDecisions` or logs.
- [ ] `[S]` A rules version in shadow mode records decisions and blocks nothing.
- [ ] `[A]` A lost chargeback raises the score of an account sharing the card fingerprint.

## Pitfalls

- **Counting with `SELECT count(*)` then inserting** → a burst passes together → conditional upsert.
- **Trusting a client-sent device id** → attackers rotate it → server-derived keys.
- **Telling the attacker which rule fired** → they tune around it → generic decline.
- **Hard-coded thresholds** → every tweak is a deploy → versioned rule rows.

## Related

`domains/fintech/kyc-onboarding.md` · `domains/fintech/chargebacks.md` · `domains/fintech/wallets.md` · `backend/reliability/rate-limit.md` · `backend/data/concurrency.md` · `security/secrets.md` · `backend/data/audit-log.md`
