# Money and rounding tests

- **Situation:** testing prices, discounts, VAT, installments, refunds, wallet balances and provider amounts; "the invoice is off by one piastre", "our total differs from Paymob's", a rounding rule the accountant gave us, a client asking how we know the numbers are right.
- **Skip when:** the app never computes an amount (a hosted checkout owns the prices). How money is stored and computed: `backend/data/money.md`; VAT rules: `domains/billing/vat-egypt.md`.
- **Decision:** money code is tested with literal expected values in integer minor units worked out by hand or by the owner's accountant, never recomputed with the code's formula: a table per helper (parse, percentage, VAT, allocation) that includes the half-way cases where the named rounding rule decides the result, line-versus-total cases, every currency exponent in use, the caps, and the invariants (parts sum to the total, totals satisfy the `CHECK`, refunds never exceed payments) also as property tests; amounts cross the wire in the project's type and are compared as `bigint`. The owner's or accountant's stated rule and the project's existing values win over every default here.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any computed amount: parse, rounding rule, totals, provider amount check |
| Standard | Discounts, VAT, refunds, installments: half-way cases, line vs total, refund and concurrency tests |
| Advanced | Balances, payouts, several currencies: ledger invariants, reconciliation tests, accountant-reviewed golden invoices |

## Rules

### Minimum — always, never cut

- Expected values are literals (`1228n`), written next to the reasoning in the case name ("100.00 incl. 14% → VAT 12.28"); a test that computes its expected value with the same helper proves nothing.
- Each rounding helper has at least one exact half-way row, where half-up, half-even and floor give different answers, so the rule in use is pinned.
- Parse tests cover the edge contract: Arabic-Indic digits and `٫`, too many decimals (`"10.999"` EGP → `400`), above 15 integer digits → `400 VALIDATION_FAILED` with `Code: "invalid_amount"` (`backend/data/money.md`), negative where not allowed, empty and whitespace.
- A provider callback whose amount or currency differs by one minor unit from the order does not mark it paid; this test exists for every provider adapter.
- No test converts amounts with `Number()` or compares floats; response amounts are compared in the wire type the project uses (`"15050"` strings for a new API).

### Standard — adds

- VAT tests per line: exclusive and inclusive, one zero-rated line, and an invoice whose per-line sum differs from rounding the total, asserting the per-line result is what is stored.
- Rates come from dated rows: an invoice dated before a rate change uses the old row, one after uses the new; the test seeds both rows.
- Allocation: installments and partial refunds sum exactly to the total, the remainder sits on the part the owner named; property test in `quality/testability/property-based-tests.md`.
- Discounts: larger than the subtotal clamps to it; a 100% coupon yields total `0n` and no provider call.
- Refunds: the sum of refunds never exceeds the payment, including two parallel refunds (`quality/testability/concurrency-tests.md`): one `201`, one `409`.
- Database totals: inserting an order whose parts do not add up is rejected by the `CHECK`; a test proves the constraint exists.

### Advanced — adds

- Ledger: after 100 concurrent credits and debits, the cached balance equals the sum of `LedgerEntries`; no balance below zero.
- Golden invoices for the main tax cases reviewed by the owner's accountant (`quality/testability/golden-snapshot-tests.md`).
- Reconciliation job tested with a settlement file that differs by one transaction and by one piastre: both differences alerted.

## Edge cases

| Case | Expected behaviour |
|---|---|
| VAT 14% on net 0.75 EGP (`75n`) | Half-up: `11n` (0.105 → 0.11); half-even would give `10n`; the row pins the project's rule |
| Three lines of 0.75 net at 14% | Per-line VAT `11n` each, total `33n`; rounding the total (`31.5` → `32n`) is not what is stored |
| Inclusive price 100.00 at 14% | `VatMinor = 1228n`, `NetMinor = 8772n` |
| 15% discount on 9.99 | `150n` under half-up; 100.00 split in 3 is `3333n, 3333n, 3334n` |
| `"1.2345"` KWD, `"100.5"` JPY | Both `400`: KWD allows 3 decimals, JPY none; `"1.234"` KWD → `1234n` |
| Rate row changes on 1 July; invoice tax date 30 June, issued 2 July | The rate of the date the project's tax-point rule names (default: the tax date, so the old rate); the test seeds both dated rows; which date decides is confirmed with the owner's accountant |
| Paymob callback `amount_cents: 15049` for an order of `15050n` | Order stays unpaid; anomaly logged; the webhook still answers `200` |
| Attacker: client posts `TotalMinor: "1"` or a negative quantity with the order | Total ignored and recomputed from catalog prices; negative quantity → `400 VALIDATION_FAILED` |
| Two refunds of 60.00 at once on a 100.00 payment | One succeeds, the other `409`; refunded sum `6000n` |
| Data at 100×: an invoice with 1,000 lines and a month of 2M ledger entries | Per-line sums computed in `bigint`, equal to the stored totals; the ledger sum check runs in the reconciliation job on the `(AccountId, CreatedAt)` index, not per request |
| Twice / parallel: the same provider callback processed twice | One payment row; the order total and ledger unchanged by the second |

## Example — Standard, Bun + Hono + Drizzle

```ts
import { describe, expect, test } from "bun:test"

describe("VAT per line, half-up", () => {
  const CASES = [
    { Name: "10.00 net at 14% → 1.40", Net: 1_000n, Bps: 1_400n, Vat: 140n },
    { Name: "0.75 net at 14% → 0.11 (half-way, half-up)", Net: 75n, Bps: 1_400n, Vat: 11n },
    { Name: "zero-rated line", Net: 5_000n, Bps: 0n, Vat: 0n },
  ] as const
  for (const C of CASES) test(C.Name, () => expect(VatExclusive(C.Net, C.Bps).VatMinor).toBe(C.Vat))

  test("100.00 inclusive at 14% → VAT 12.28, net 87.72", () => {
    expect(VatInclusive(10_000n, 1_400n)).toEqual({ NetMinor: 8_772n, VatMinor: 1_228n, GrossMinor: 10_000n })
  })

  test("per-line rounding is stored, not rounding of the total", () => {
    const Lines = [75n, 75n, 75n].map((Net) => VatExclusive(Net, 1_400n).VatMinor)
    expect(Lines.reduce((A, B) => A + B, 0n)).toBe(33n)
  })
})

test("a callback one piastre short does not pay the order", async () => {
  const Order = await CreateOrder({ TotalMinor: 15_050n, SubtotalMinor: 13_202n, TaxMinor: 1_848n })
  await ProcessPaymentEvent(Order.TenantId, { OrderId: Order.Id, AmountMinor: 15_049n, Currency: "EGP", ProviderRef: "t-1" })
  const [Row] = await db.select({ Status: Orders.Status }).from(Orders).where(and(eq(Orders.TenantId, Order.TenantId), eq(Orders.Id, Order.Id)))
  expect(Row.Status).toBe("Pending")
})
```

`VatExclusive` and `VatInclusive` are from `domains/billing/vat-egypt.md` (0.75 × 14% = 0.105 → `(105000 + 5000) / 10000 = 11`). The order factory values satisfy the totals `CHECK` (13,202 + 1,848 = 15,050). `ProcessPaymentEvent` is the job's core function after verification; status names follow the project's state machine.

Other stacks: the same literal tables in Vitest, xUnit or PHPUnit; with `numeric` and a decimal library, set the rounding mode explicitly in the test (`Decimal.ROUND_HALF_UP`) so the default cannot change silently.

## Verify

- [ ] `[M]` Every rounding helper has a half-way row whose expected value changes if the rule changes (switch to floor once and see it fail).
- [ ] `[M]` `grep -rnE "Number\(|parseFloat|toFixed" Test --include="*.ts" | grep -i "minor\|amount\|total"` finds nothing.
- [ ] `[M]` Every provider adapter has the one-piastre-mismatch test.
- [ ] `[S]` Two parallel refunds exceeding the payment yield one `409`.
- [ ] `[A]` Ledger sum equals cached balance after the concurrent run.

## Pitfalls

- **Expected = `Math.round(Net * 0.14)`** → float error and the code's own bug in the oracle → literal values.
- **Only "nice" amounts (10.00, 100.00)** → half-way bugs never appear → half-way rows per helper.
- **Testing totals only** → per-line differences with the provider or the tax portal go unseen → per-line assertions.
- **Rates hard-coded in tests** → a rate change rewrites history unnoticed → dated rows seeded per test.

## Related

`backend/data/money.md` · `domains/billing/vat-egypt.md` · `quality/testability/property-based-tests.md` · `quality/testability/unit-tests-pure-logic.md` · `quality/testability/concurrency-tests.md` · `quality/testability/golden-snapshot-tests.md` · `domains/billing/refunds.md`
