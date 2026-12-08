# Inbound remittances and FX conversion

- **Situation:** money sent from abroad (USD, SAR, AED, KWD…) through a partner money-transfer operator or correspondent bank and paid in Egyptian pounds to a wallet, a bank account or for cash pickup: exchange-rate quotes with an expiry, spread and fee, rate source and its age, partner prefunding, screening sender and receiver, unclaimed transfers returned, "سعر الصرف اتغير قبل ما اأكد", "التحويل من السعودية متعلق".
- **Skip when:** invoices in a foreign currency in the books (`domains/accounting/multi-currency.md`, `domains/accounting/fx-revaluation.md`); a partner bank converts and credits EGP and we only see the EGP credit (treat it as an incoming transfer). Outgoing remittances from Egypt run only through the licensed bank's own process.
- **Decision:** a conversion uses a stored quote: a rate held as a scaled integer (`RateE8`, target units per source unit × 10^8) from a dated rate source, a spread and fee, a short expiry and single use; the target amount is computed once with integer arithmetic and floored to the target's minor unit, with the sub-piaster remainder and the spread kept explicitly on the FX position account; each remittance is idempotent on the partner's reference, screened before credit, and posted as one journal balanced separately in each currency through `FxPosition` accounts. Which rates may be used (the licensed bank's rate), limits on conversions, partner obligations and reporting of inbound remittances are dated rows confirmed with the compliance officer against current CBE rules; names and codes the project uses win, while integer conversion, quote-once use, per-currency balance and screening before credit stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One partner, one corridor (USD → EGP), payout to our wallets only |
| Standard | Several currencies, quotes with spread and fee, prefunding, screening holds, bank and cash-pickup payouts, returns |
| Advanced | Several partners per corridor, FX position management and hedging with the bank, real-time rate feeds, corridor limits |

## Rules

### Minimum — always, never cut

- Rates are integers: `FxRates (Pair, RateE8, Source, ValidFrom, FetchedAt)`; never a float column or `Number` arithmetic. A rate older than the configured age (for example 15 minutes) cannot be quoted: `503 FX_RATE_STALE` with `Retry-After`.
- Conversion: `Target = Source × RateE8 × 10^TargetExp ÷ (10^8 × 10^SourceExp)`, floored, all `bigint`, exponents from the currency table (`backend/data/money.md`: USD 2, KWD 3, JPY 0, EGP 2). The floored remainder is not lost: it is part of the FX position difference posted below.
- `FxQuotes (Id, TenantId, OwnerId, Pair, SourceMinor, TargetMinor, MidRateE8, CustomerRateE8, SpreadBps, FeeMinor, ExpiresAt, UsedAt)`; `CustomerRateE8 = MidRateE8 × (10,000 − SpreadBps) ÷ 10,000` floored. `OwnerId` is the customer or partner it was issued to. Consumed once by a conditional `UPDATE … WHERE "TenantId" = $t AND "OwnerId" = $o AND "UsedAt" IS NULL AND "ExpiresAt" > now()`; otherwise `409 FX_QUOTE_STALE`, so someone else's quote id is never usable.
- `Remittances (Id, TenantId, PartnerId, PartnerRef, SenderName, SenderCountry, ReceiverId, SourceMinor, SourceCurrency, TargetMinor, QuoteId, Status)` unique `(TenantId, PartnerId, PartnerRef)`: a repeated instruction returns the first remittance.
- Journal per currency (`domains/fintech/wallet-double-entry.md` checks each currency sums to zero): source side Dr `PartnerPrefund` (source currency) Cr `FxPosition` (source); target side Dr `FxPosition` (EGP) Cr the receiver's `CustomerWallet` target amount, Cr `FeeRevenue` fee. The EGP value of the position at mid rate minus what was paid out is the spread plus rounding, recognised when the position is sold to the bank (`domains/accounting/multi-currency.md`).
- Sender and receiver are screened (`domains/fintech/aml-sanctions-screening.md`) before any credit; a potential match holds the remittance as `Held`, never credits and then freezes.
- Receiver limits apply (`domains/fintech/p2p-transfer-limits.md`, scope `RemittanceIn`); a receiver over a limit or maximum balance makes the remittance `Held` with a reason, not rejected back to the partner automatically.

### Standard — adds

- Partner prefunding: `PartnerPrefund` per partner and currency, debited by a conditional update (`WHERE "Balance" >= $a`); short funding holds remittances as `AwaitingFunds` and alerts treasury.
- Statuses: `Received → Screening → Approved → Paid`, side branches `Held`, `AwaitingFunds`, `Returned`, `Rejected`; every move is a conditional update, and the partner is notified through our outgoing webhooks (`backend/reliability/webhooks-outgoing.md`).
- Partner-quoted flows (the partner locks the rate for its customer) still store our quote at the partner's rate and amount; a target amount differing from ours by more than one minor unit is `409 FX_AMOUNT_MISMATCH` and goes to review.
- Cash pickup and bank payouts follow `domains/fintech/payouts.md`; an unclaimed pickup past its expiry is returned: reversing journals, and the source amount returned to the partner as the contract states (at the original source amount by default, so the FX difference stays with us).
- Corrections never edit a remittance; a wrong receiver is fixed by a return and a new remittance under a new partner reference.
- Rates are fetched by a job from the configured bank feed, validated against the previous rate (a move above the configured percentage pauses quoting and alerts) and stored with the source.

### Advanced — adds

- FX position per currency is reported intraday; selling to the bank posts the realised spread and rounding to `FxGainLoss`; limits on open position are dated rows from treasury.
- Corridor and partner limits per day are conditional counters like customer limits.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 100.00 USD at mid 48.5123 EGP, spread 50 bp, fee 0 | `CustomerRateE8` 4,826,973,850; target 4,826.97 EGP (floored from 4,826.97385); the remainder stays in the FX position |
| 1.000 KWD at 160.12345678 EGP | Exponents 3 and 2 handled: 160.12 EGP floored, never 1,601.23 or 16.01 |
| Quote expired when the customer confirms | `409 FX_QUOTE_STALE`; a new quote at the current rate |
| Rate feed last updated 40 minutes ago, or the rate jumps 9% between two fetches | Quoting stops with `503 FX_RATE_STALE` (stale) or is paused with a treasury alert (jump); partner instructions wait in `Received`; unexpired quotes are honoured only if the owner says so |
| Partner sends the same instruction three times | Unique `(TenantId, PartnerId, PartnerRef)`: one remittance, the same response each time |
| Receiver name matches a sanctions entry | `Held`; receiver sees "processing"; credited only after a false-positive decision; returned if confirmed |
| Attacker requests many quotes and uses one only after the market moves in his favour | Quotes expire in 60 seconds (customer flows), single use, at most 3 open per customer; expired quotes cannot be revived |
| Sender splits 50,000 USD into many small remittances to several relatives to stay below thresholds | Receiver identity limits and `domains/fintech/transaction-monitoring.md` fan-in on the sender name and country |
| Attacker takes over the receiver's account and switches the bank payout before a large remittance | Bank details changed within the cooling period are not used (`domains/fintech/payouts.md`); the wallet credit itself is unaffected |
| Partner or customer from another tenant reads a remittance id | `404 REMITTANCE_NOT_FOUND`; partner API keys scope to their own `PartnerId` and tenant |
| Data at 100×: 200,000 remittances a day around Eid | Each is one quote update, one prefund update, one wallet credit and one journal; screening is index-backed; the prefund row is hot, so prefunding is split per partner sub-account if contention shows |
| Twice / parallel: the same quote used by two confirmations | The conditional update admits one; the other gets `409 FX_QUOTE_STALE` |

## Example — Standard, Bun + Hono + Drizzle

```ts
const Pow10 = (N: number) => 10n ** BigInt(N)

export function ConvertMinor(SourceMinor: bigint, RateE8: bigint, SourceExp: number, TargetExp: number) {
  if (SourceMinor <= 0n || RateE8 <= 0n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Amount", Code: "out_of_range" }])
  return (SourceMinor * RateE8 * Pow10(TargetExp)) / (100_000_000n * Pow10(SourceExp))
}

export const CustomerRate = (MidRateE8: bigint, SpreadBps: bigint) => (MidRateE8 * (10_000n - SpreadBps)) / 10_000n

export async function ConsumeFxQuote(Tx: TTx, TenantId: string, OwnerId: string, QuoteId: string, SourceMinor: bigint) {
  const [Quote] = await Tx.update(FxQuotes).set({ UsedAt: sql`now()` })
    .where(and(eq(FxQuotes.Id, QuoteId), eq(FxQuotes.TenantId, TenantId), eq(FxQuotes.OwnerId, OwnerId), isNull(FxQuotes.UsedAt), gt(FxQuotes.ExpiresAt, sql`now()`)))
    .returning()
  if (!Quote) throw new AppError("FX_QUOTE_STALE", 409)
  if (Quote.SourceMinor !== SourceMinor) throw new AppError("FX_AMOUNT_MISMATCH", 409)
  return Quote
}
```

The remittance transaction consumes the quote, debits `PartnerPrefund` conditionally, credits the receiver's wallet and posts the two-currency journal; the network call to the partner (status webhook) is an Outbox job after commit. `ConvertMinor(10_000n, CustomerRate(4_851_230_000n, 50n), 2, 2)` returns `482_697n` and `ConvertMinor(1_000n, 16_012_345_678n, 3, 2)` returns `16_012n`, both checked by running them.

Other stacks: rates as scaled integers, one floor at the named step, the remainder visible on the FX position.

## Verify

- [ ] `[M]` No float or `Number` touches a rate or amount in the FX module.
- [ ] `[M]` The same partner reference sent twice credits once.
- [ ] `[M]` A remittance with a screening hit is never credited before the decision.
- [ ] `[S]` Each currency's postings for a remittance sum to zero.
- [ ] `[S]` A stale rate stops quoting with `503 FX_RATE_STALE`.
- [ ] `[A]` Selling the day's USD position to the bank posts the spread and rounding to `FxGainLoss`, and the position returns to zero.

## Pitfalls

- **`Amount * 48.5123` in JavaScript** → off by piasters and inconsistent between screens → scaled integer rate, one floor.
- **Mixing USD and EGP lines in one balance check** → journals look balanced while each currency is not → per-currency sums through `FxPosition`.
- **Reusable or long-lived quotes** → free option for arbitrage → 60-second single-use quotes.
- **Crediting first and screening later** → sanctioned funds already spent → screen, then credit.

## Related

`domains/accounting/multi-currency.md` · `domains/accounting/fx-revaluation.md` · `domains/fintech/aml-sanctions-screening.md` · `domains/fintech/p2p-transfer-limits.md` · `domains/fintech/payouts.md` · `domains/fintech/wallet-double-entry.md` · `backend/data/money.md` · `backend/reliability/webhooks-outgoing.md`
