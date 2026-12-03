# Unit tests for pure logic

- **Situation:** pricing rules, delivery fees, discounts, eligibility, permission policies, state transitions, parsers and validators, "this function has 12 ifs", "how do I unit test this service", tests that need the database just to check a rule.
- **Skip when:** the code is mostly SQL or provider calls with little branching; an integration test covers it better (`quality/testability/integration-db.md`). What to test overall: `quality/testability/test-strategy.md`.
- **Decision:** logic with many branches is pulled out of services into pure functions that take everything they need as arguments (the row values, a settings snapshot, `Now`) and return a value or throw an `AppError`; each is tested by a table of cases, one test per row, covering every branch and both sides of every boundary, with no database, network, clock or mocks. The project's existing test runner, file layout and naming win over the defaults here.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any rule that touches money, permissions or parsing of outside input |
| Standard | Every function with three or more branches or a numeric boundary |
| Advanced | Rule engines and calculators shared by several modules: property tests on top (`quality/testability/property-based-tests.md`) |

## Rules

### Minimum — always, never cut

- A rule function takes inputs and returns outputs; it never imports `db`, `fetch`, `Bun.env`, `GetSetting` or calls `new Date()` / `Math.random()` inside. The service reads those once and passes them in.
- Each case row names its input and its exact expected output (`210n`, or the `AppError` code); assertions check values, never "is defined" or "did not throw".
- Every numeric boundary is tested on both sides and on the value itself (threshold − 1, threshold, threshold + 1), with the inclusive/exclusive choice written in the case name.
- Money inputs and outputs are `bigint` minor units in the tests too (`backend/data/money.md`); a test that compares `Number(...)` on an amount is wrong.
- The input schema at the edge (Zod) gets its own rows: negative, zero, above the cap, 16-digit amount, wrong enum, string over the length limit → each fails with the expected `Field` and `Code`.
- No module-level mutable state in rule modules (caches, counters); tests run in any order and in parallel and give the same result.

### Standard — adds

- Rule tables live next to the function as data (`DELIVERY_FEE_CASES`), and the test loops over them, so adding a business case is one row, reviewed with the owner when the rule is theirs.
- Every `switch` over a status or enum ends in an exhaustiveness check (`const _: never = Status`); the test file has one row per enum value, so a new status breaks the build and the table.
- A bug report becomes a row first (failing), then the fix.
- Rules that depend on dates take `Now: Date` and the tenant zone; rows include the tenant-day boundary in `Africa/Cairo` (`quality/testability/clock-time-tests.md`).
- Arabic inputs appear in parser rows: Arabic-Indic digits, `٫` decimal separator, mixed Latin/Arabic, leading and trailing spaces.
- Unit tests stay under 5 ms each; the whole unit suite under 10 seconds. Anything slower is hiding I/O.

### Advanced — adds

- Shared calculators (tax, payroll, commission) carry a golden table reviewed by the owner's accountant, versioned with the rule (`quality/testability/golden-snapshot-tests.md`).
- Mutation testing (Stryker) once per quarter on the rule modules; surviving mutants on money or permission code become new rows.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Subtotal exactly at the free-delivery threshold (`50000n`) | The row states the rule ("free from 500.00 inclusive"): fee `0n` at `50000n`, normal fee at `49999n` |
| Governorate code not in the fee table | `AppError("DELIVERY_ZONE_UNSUPPORTED", 400)`; never a fee of `0n` or `undefined` |
| Settings snapshot missing a key the rule needs | The service fails at load with the missing key's name; the rule never falls back to a hidden default |
| Quantity `-1`, `0`, `1_000_001`, or `1.5` at the edge schema | `400 VALIDATION_FAILED` with `Details[0].Field = "Items.0.Quantity"`; the rule is never called with them |
| Attacker: client sends `DeliveryFeeMinor: "0"` or `IsMember: true` in the body | The schema strips unknown keys; membership comes from the database row the service loaded, so the rule row for a non-member still charges |
| Amount at the 15-digit cap (`999999999999999n`) times a percentage | `bigint` arithmetic, exact result; no `Number` conversion anywhere in the path |
| New order status added to the enum | Typecheck fails at the exhaustive `switch`; the table test lacks a row and fails |
| Rule depends on "today" at 23:30 Cairo | The row passes `Now` = 21:30Z or 20:30Z (DST) and the zone; the expected day is the Cairo day |
| Data at 100×: the table grows to 500 cases | Still one loop over data; 500 tests run in well under a second, no database, no setup per row |
| Twice / parallel: the runner executes files in parallel and shuffled | Same results: no shared mutable state, no dependence on test order |

## Example — Standard, Bun + Hono + Drizzle

```ts
export type TDeliveryInput = { SubtotalMinor: bigint; Governorate: string; IsMember: boolean }
export type TDeliverySettings = { FreeFromMinor: bigint; FeeByGovernorate: ReadonlyMap<string, bigint>; MemberDiscountBps: bigint }

export function DeliveryFeeMinor(Input: TDeliveryInput, Settings: TDeliverySettings): bigint {
  const Base = Settings.FeeByGovernorate.get(Input.Governorate)
  if (Base === undefined) throw new AppError("DELIVERY_ZONE_UNSUPPORTED", 400)
  if (Input.SubtotalMinor >= Settings.FreeFromMinor) return 0n
  if (!Input.IsMember) return Base
  return Base - ApplyBasisPoints(Base, Settings.MemberDiscountBps)
}
```

```ts
import { describe, expect, test } from "bun:test"

const Settings: TDeliverySettings = { FreeFromMinor: 50_000n, FeeByGovernorate: new Map([["CAI", 4_000n], ["ASW", 9_000n]]), MemberDiscountBps: 2_500n }

const CASES = [
  { Name: "below threshold, Cairo", In: { SubtotalMinor: 49_999n, Governorate: "CAI", IsMember: false }, Out: 4_000n },
  { Name: "at threshold is free (inclusive)", In: { SubtotalMinor: 50_000n, Governorate: "CAI", IsMember: false }, Out: 0n },
  { Name: "member gets 25% off", In: { SubtotalMinor: 10_000n, Governorate: "ASW", IsMember: true }, Out: 6_750n },
  { Name: "member above threshold still free", In: { SubtotalMinor: 60_000n, Governorate: "ASW", IsMember: true }, Out: 0n },
] as const

describe("DeliveryFeeMinor", () => {
  for (const C of CASES) test(C.Name, () => expect(DeliveryFeeMinor(C.In, Settings)).toBe(C.Out))

  test("unknown governorate is rejected", () => {
    const Err = CaughtError(() => DeliveryFeeMinor({ SubtotalMinor: 1n, Governorate: "XXX", IsMember: false }, Settings))
    expect(Err).toBeInstanceOf(AppError)
    expect((Err as AppError).Code).toBe("DELIVERY_ZONE_UNSUPPORTED")
  })
})
```

The service loads the order and the customer through the tenant filter, builds `Settings` from the snapshot once, and calls the rule; the route test covers that wiring once (`quality/testability/test-strategy.md`). `ApplyBasisPoints` is the half-up helper from `backend/data/money.md` (9,000 × 25% = 2,250, fee 6,750). `CaughtError` is a two-line test helper that runs the function and returns what it threw (or `undefined`); the assertion assumes `AppError` exposes `Code`, so use the project's error class.

Other stacks: Vitest `test.each`; xUnit `[Theory]` + `[InlineData]`; PHPUnit data providers; pytest `parametrize`.

## Verify

- [ ] `[M]` `grep -rnE "\bdb\b|Bun\.env|GetSetting|new Date\(\)|Date\.now|fetch\(|Math\.random" Src --include="*.Rules.ts"` finds nothing in rule modules (adjust the glob to the project's naming).
- [ ] `[M]` Each boundary in the rule has rows on both sides and on the value.
- [ ] `[S]` Adding a value to the status enum fails typecheck until the rule and its table handle it.
- [ ] `[S]` `bun test Rules` (path filter; or the project's unit filter) finishes in under 10 seconds.
- [ ] `[A]` Stryker report on rule modules: no surviving mutant on money or permission branches.

## Pitfalls

- **Mocking `db` to unit test a service** → tests pass, SQL and tenant filters untested → pure rule plus one integration test.
- **One test with 20 assertions** → the first failure hides the rest → one test per row.
- **Expected values computed with the same formula as the code** → the bug is copied into the test → literal expected values worked out by hand or by the owner.
- **`new Date()` inside the rule** → tests break at midnight or on DST days → `Now` as a parameter.

## Related

`quality/testability/test-strategy.md` · `quality/testability/property-based-tests.md` · `quality/testability/money-rounding-tests.md` · `quality/testability/clock-time-tests.md` · `quality/maintainability/complexity-limits.md` · `backend/data/money.md`
