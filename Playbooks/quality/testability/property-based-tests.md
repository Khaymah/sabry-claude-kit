# Property-based tests

- **Situation:** "the tests pass but production found an input we never thought of", money splits and allocations, parsers of user input (amounts, phones, dates, Arabic names), normalisation functions, state machines, sort and pagination logic, fast-check, fuzzing.
- **Skip when:** the rule is a short table of business cases with no invariant beyond them (`quality/testability/unit-tests-pure-logic.md`), or the code is mostly I/O.
- **Decision:** for logic with a law that must hold for every input (parts sum to the total, parse never crashes, fold is idempotent, no transition leaves the allowed states), write the law as a fast-check property over generated inputs bounded to the values the edge schema accepts; pull requests run a fixed seed so CI is deterministic, a nightly job runs random seeds with more runs, and every counterexample found becomes a permanent table row. The project's existing property tool wins where it already has one.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Money allocation and any parser of outside input |
| Standard | Normalisers, state machines, date-range and pagination helpers |
| Advanced | Model-based tests of a stateful service (cart, wallet) against a simple in-memory model |

## Rules

### Minimum — always, never cut

- Each property states one law in its name ("parts sum to the total"), and asserts it exactly; "does not throw" alone is a property only for parsers, where the law is "valid input parses, anything else is our 400 error".
- Generators match the edge contract: amounts `fc.bigInt({ min: 0n, max: 999_999_999_999_999n })`, parts `1…1000`, strings up to the field's max length; out-of-contract values are tested against the schema, not fed to the core.
- Parsers get arbitrary strings including Arabic-Indic digits, `٫`, `٬`, whitespace, emoji and very long input; the only allowed failure is the expected `AppError` code, never `TypeError`, `RangeError` or a `bigint` above the cap.
- A counterexample is copied into the unit table as a named row in the same PR that fixes it; the property alone is not the regression test.
- Properties use pure functions or in-memory models; a property that touches the database keeps `numRuns` ≤ 20 and runs in its own file.

### Standard — adds

- PR CI sets `fc.configureGlobal({ seed: Number(Bun.env.FC_SEED ?? 42), numRuns: 200 })` in the test preload; the nightly job sets a random `FC_SEED`, `numRuns: 5000`, and prints the seed on failure.
- A failure is reproduced with the `seed` and `path` fast-check prints (`{ seed, path, endOnFailure: true }`), never by rerunning until green.
- Inverse pairs are tested together: the project's amount formatter fed back into `ToMinor` returns the same minor units; `Decode(Encode(X))` equals `X`.
- Idempotence for normalisers: `NameKeyV2(NameKeyV2(X)) === NameKeyV2(X)`; for phones, `NormalizePhone(NormalizePhone(X).Phone).Phone` equals `NormalizePhone(X).Phone`.
- State machines: generate random sequences of commands; after each, the state is one of the allowed ones and every forbidden transition was refused with the documented code (`backend/workflows/state-machines.md`).

### Advanced — adds

- Model-based tests (`fc.commands` + `fc.asyncModelRun`) for a wallet or cart: the real service and a 20-line model receive the same commands; balances and totals must agree after each.
- Pagination property on a seeded table: walking all keyset pages returns every row exactly once, in order, for random sort keys with ties (`backend/api/pagination.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| `Allocate(1n, 3)` or `Allocate(0n, 7)` | Parts sum to the total, each part ≥ 0, parts differ by at most `1n`; the remainder sits on the parts the rule names |
| Total at the cap `999_999_999_999_999n` split in 997 parts | Exact `bigint` result; the property covers the cap because the generator's `max` is the cap |
| Parser fed `"١٢٣٫٤٥"`, `"12.3.4"`, `"\u0000"`, 10,000 digits | Valid forms parse to minor units; the rest throw `400 VALIDATION_FAILED` (`invalid_amount`); nothing else escapes |
| Attacker-shaped input: 1 MB string or deeply nested JSON at a parser | Rejected by the schema length cap before the parser; the property on the parser runs only up to the cap, and one schema test proves the cap |
| Property fails only in the nightly run | The printed seed and path reproduce it locally; the fix adds the shrunk counterexample as a unit row |
| Generator too wide (any `bigint`) | Fails on values the edge never accepts; narrow the generator to the contract and add a schema test instead |
| Property passes trivially because the generator rarely hits the interesting case | Bias with `fc.oneof` (boundaries, zero, max, Arabic digits) so the edge values appear in every run |
| Data at 100×: 5,000 runs nightly on 30 properties | Pure properties finish in seconds; DB-backed properties stay at ≤ 20 runs with 50 seeded rows each, in their own file, under a minute |
| Twice / parallel: two CI jobs run the same seed | Same inputs, same result: properties have no hidden state and no wall clock |

## Example — Standard, Bun + Hono + Drizzle

```ts
import { expect, test } from "bun:test"
import fc from "fast-check"

const Amount = fc.oneof(fc.constantFrom(0n, 1n, 999_999_999_999_999n), fc.bigInt({ min: 0n, max: 999_999_999_999_999n }))

test("Allocate: parts sum to the total and differ by at most one", () => {
  fc.assert(fc.property(Amount, fc.integer({ min: 1, max: 1_000 }), (Total, Parts) => {
    const Out = Allocate(Total, Parts)
    expect(Out).toHaveLength(Parts)
    expect(Out.reduce((A, B) => A + B, 0n)).toBe(Total)
    const Min = Out.reduce((A, B) => (B < A ? B : A))
    const Max = Out.reduce((A, B) => (B > A ? B : A))
    expect(Min >= 0n && Max - Min <= 1n).toBe(true)
  }))
})

test("ToMinor: major.minor parses exactly", () => {
  fc.assert(fc.property(fc.bigInt({ min: 0n, max: 999_999_999_999_999n }), fc.integer({ min: 0, max: 99 }), (Major, Minor) => {
    expect(ToMinor(`${Major}.${String(Minor).padStart(2, "0")}`, "EGP")).toBe(Major * 100n + BigInt(Minor))
  }))
})

test("ToMinor: any string parses or fails with our code", () => {
  const Input = fc.oneof(fc.string({ unit: "grapheme", maxLength: 40 }), fc.stringMatching(/^[0-9٠-٩.,٫٬ ]{0,20}$/))
  fc.assert(fc.property(Input, (Input) => {
    try {
      const Value = ToMinor(Input, "EGP")
      expect(Value >= 0n && Value <= 99_999_999_999_999_999n).toBe(true)
    } catch (Err) {
      expect(Err).toBeInstanceOf(AppError)
      expect((Err as AppError).Code).toBe("VALIDATION_FAILED")
    }
  }))
})
```

`Allocate` and `ToMinor` are the helpers in `backend/data/money.md`. In fast-check v4 a plain `fc.string()` yields ASCII only, so the parser property asks for `unit: "grapheme"` (Arabic, emoji) and adds a digits-and-separators generator that actually reaches the valid forms. The seed and run count come from the preload's `fc.configureGlobal`, so these tests are identical on every PR run.

Other stacks: fast-check is the same in Vitest and Jest; Hypothesis for Python; FsCheck for .NET; `rapid` or `gopter` for Go.

## Verify

- [ ] `[M]` Breaking `Allocate` (drop the remainder) makes the property fail with a shrunk counterexample.
- [ ] `[M]` Every parser of outside input has a "parses or fails with our code" property.
- [ ] `[S]` PR runs print the same seed every time; the nightly job uses a random one and its last seed is visible in the log.
- [ ] `[S]` Each past counterexample exists as a named unit row.
- [ ] `[A]` The model-based wallet test runs 1,000 command sequences with no divergence.

## Pitfalls

- **Re-implementing the function inside the property** → the bug is copied into the oracle → assert laws (sums, inverses, idempotence), not the formula.
- **Random seed in PR CI with no record** → a red build nobody can reproduce → fixed seed on PRs, printed seed nightly.
- **Generators wider than the contract** → noise failures, then the property is deleted → generate what the schema accepts.
- **Properties instead of business examples** → nobody sees the expected numbers → keep the table rows too.

## Related

`quality/testability/unit-tests-pure-logic.md` · `quality/testability/money-rounding-tests.md` · `backend/data/money.md` · `domains/egypt/arabic-text-search.md` · `domains/egypt/phone-numbers.md` · `backend/workflows/state-machines.md` · `backend/api/pagination.md`
