# Characterisation tests for legacy code

- **Situation:** changing old code that has no tests, "nobody knows exactly what this invoice function does", a client's inherited project, refactoring a 900-line service, replacing a library under code with odd behaviour, golden master or approval tests, snapshot tests of an endpoint before rewriting it.
- **Skip when:** the code already has tests that pin the behaviour you will touch; the plan for the refactor itself: `quality/maintainability/refactoring.md`; replacing a whole old system slice by slice: `architecture/legacy-strangler-migration.md`; choosing what to test in general: `quality/testability/test-strategy.md`.
- **Decision:** before changing legacy code, pin what it does today at the nearest seam a client sees (the HTTP endpoint, or the service function when the route is too wide): run a corpus of realistic and boundary inputs through it with the clock, random values and ids frozen, stub the network at `fetch` and record what was sent, and snapshot the response, the database rows it wrote and the outbound calls; a person reviews the snapshots as the specification. Odd behaviour is pinned as it is and fixed later in its own commit, except security and data-leak bugs, which are fixed at once. The seam, corpus size and tools are defaults when the project has its own; masked data only in fixtures, no real provider calls from tests, and immediate fixes for cross-tenant leaks are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any change to untested code: a few characterisation cases around the exact behaviour being changed |
| Standard | Refactoring a module or replacing a library: input corpus with boundaries, database and outbound effects in the snapshot |
| Advanced | Rewriting money, pricing or permission logic: corpus drawn from masked production cases, dual-run comparison before switching |

## Rules

### Minimum — always, never cut

- Write the characterisation tests first, run them green against the unchanged code, commit them, then change the code (`refactoring.md`: tests, refactor and behaviour change are separate commits).
- Freeze what varies: the clock (`setSystemTime`), random ids (seeded or replaced in the snapshot), and the process time zone set to the production server's (`TZ`), because legacy code often uses local time.
- The network is stubbed at the boundary (`fetch` or the provider adapter); the test records each outbound request and never reaches a real SMS, email or payment provider.
- Fixtures contain no real personal data: inputs taken from production pass through masking first (`backend/data/data-masking-nonprod.md`); snapshots are committed to the repo and read by contractors.
- A cross-tenant read, missing permission check or leaked secret found while characterising is not pinned: it is fixed in its own commit with a test asserting `404` for another tenant's id.

### Standard — adds

- The corpus covers the boundaries the code may mishandle: zero and maximum amounts, a discount larger than the subtotal, Arabic and mixed-direction text, empty lists, the last day of a month, a date across the Africa/Cairo DST change, a deleted or archived parent, another tenant's id.
- Snapshot = `{ Status, Body, Rows written, Outbound requests }`, normalised (uuids, timestamps that depend on now, ordering where the code has no `ORDER BY`), with `bigint` amounts as strings.
- Each case runs in its own tenant (or its own rolled-back transaction), so cases can run in any order.
- Odd results get a line in the pull request ("rounds per order, not per line: pinned, ticket #87"), so the owner can decide later; the snapshot is not edited to what the code "should" do.
- Snapshot updates appear in review as diffs; CI never runs with `--update-snapshots`.

### Advanced — adds

- Corpus from production shapes: 200–500 masked real cases chosen to cover each branch (coverage report on the legacy module guides the choice).
- For money, pricing and permissions, dual-run the new code read-only against the old on a sample of live requests before switching (`quality/maintainability/refactoring.md`).
- After the rewrite, characterisation snapshots are replaced by intent tests that name the rule; snapshots that nobody can explain are not kept forever.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Legacy invoice rounds tax per order while the new rule says per line | Pinned as is; the refactor keeps it; a separate commit with the owner's approval changes it and updates the snapshot with a stated reason |
| Snapshot differs on every run because of `new Date()` and uuids | Clock frozen and uuids replaced by `<uuid>`; a remaining difference means real nondeterminism (missing `ORDER BY`), recorded as a bug |
| Legacy code calls the SMS provider directly inside the function | `fetch` stubbed; the recorded request (URL, body with phone masked) is part of the snapshot; no message leaves the test |
| Characterising `GET /orders/:id` shows another tenant's order returned | Not pinned: fixed now in its own commit with a `404` test; the incident process decides whether data was exposed (`practices/incident-postmortem.md`) |
| A case at 23:30 Cairo on the eve of the DST change | Clock frozen at `2026-04-23T21:30:00Z` with `TZ=Africa/Cairo`; the snapshot shows which day the legacy code assigned, and that answer is pinned |
| Fixture copied from production with names and phones | Rejected in review; masked first; a pre-commit scan for phone and national-id patterns runs on fixtures |
| Data at 100×: corpus of 500 cases with database writes | Each case seeds a tiny tenant and runs through `App.request` against the test database; the suite stays under a minute; no case depends on another's rows |
| Someone runs `bun test --update-snapshots` to make CI green | Every snapshot change is a visible diff in the pull request; a reviewer rejects unexplained changes |
| Twice / parallel: cases run in parallel workers on one database | Separate tenants per case, so the same order number or counter never collides between cases |

## Example — Standard, Bun test + Hono

```ts
import { afterEach, beforeEach, expect, mock, setSystemTime, test } from "bun:test"
import Cases from "./Fixtures/InvoiceCases.json"

const Outbound: { Url: string; Body: string }[] = []
const RealFetch = globalThis.fetch

beforeEach(() => {
  setSystemTime(new Date("2026-04-23T21:30:00Z"))
  Outbound.length = 0
  globalThis.fetch = mock(async (Input: string | URL | Request, Init?: RequestInit) => {
    Outbound.push({ Url: String(Input), Body: MaskPhones(String(Init?.body ?? "")) })
    return new Response(JSON.stringify({ Ok: true }), { status: 200 })
  }) as unknown as typeof fetch
})

afterEach(() => {
  setSystemTime()
  globalThis.fetch = RealFetch
})

const Uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g
const Normalise = (Value: unknown) =>
  JSON.parse(JSON.stringify(Value, (_K, V) => (typeof V === "bigint" ? V.toString() : V)).replace(Uuid, "<uuid>"))

for (const Case of Cases) {
  test(`invoice: ${Case.Name}`, async () => {
    const Seeded = await SeedTenantWithOrder(Case.Seed)
    const Res = await App.request(`/api/v1/orders/${Seeded.OrderId}/invoice`, { method: "POST", headers: AuthHeaders(Seeded) })
    const Rows = await db.select({ Number: Invoices.Number, TotalMinor: Invoices.TotalMinor, TaxMinor: Invoices.TaxMinor, Status: Invoices.Status })
      .from(Invoices).where(eq(Invoices.TenantId, Seeded.TenantId)).orderBy(Invoices.Number)
    expect(Normalise({ Status: Res.status, Body: await Res.json(), Rows, Outbound })).toMatchSnapshot()
  })
}
```

Run with `TZ=Africa/Cairo bun test Tests/Characterisation`. `InvoiceCases.json` holds masked, named cases (`"discount above subtotal"`, `"arabic customer name"`, `"dst eve"`). `App.request` runs the real Hono app in-process, so middleware, validation and the tenant filter are part of what is pinned. `SeedTenantWithOrder` and `AuthHeaders` come from the test factories (`quality/testability/test-data.md`); `MaskPhones` keeps snapshots free of numbers.

Other stacks: Jest/Vitest `toMatchSnapshot` with fake timers; ApprovalTests for .NET, Java and Python; `pytest` with `syrupy`; PHP `spatie/phpunit-snapshot-assertions`.

## Verify

- [ ] `[M]` The characterisation commit comes before the change commit, and passes against the old code.
- [ ] `[M]` With the network disabled, the suite still passes (no real provider calls).
- [ ] `[M]` Fixtures and snapshots contain no real names, phones or national ids (scan).
- [ ] `[S]` Running the suite twice, and in reverse order, gives identical snapshots.
- [ ] `[S]` The corpus includes a cross-tenant id case that returns `404`.
- [ ] `[A]` Dual-run difference log is empty for the agreed period before the new money or permission path goes live.

## Pitfalls

- **Testing what the code should do instead of what it does** → the refactor "breaks" tests that were wrong from the start → pin today's behaviour, fix later.
- **Real provider calls from tests** → SMS sent to customers from a laptop → stub `fetch` and record.
- **Unmasked production fixtures** → personal data in the repo forever → mask first.
- **Snapshots updated blindly** → the test pins nothing → reviewed diffs only.

## Related

`quality/maintainability/refactoring.md` · `quality/testability/test-strategy.md` · `quality/testability/integration-db.md` · `quality/testability/test-data.md` · `backend/data/data-masking-nonprod.md` · `architecture/legacy-strangler-migration.md`
