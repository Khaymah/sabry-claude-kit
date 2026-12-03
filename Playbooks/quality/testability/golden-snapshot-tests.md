# Golden and snapshot tests

- **Situation:** checking a whole generated output at once: an invoice or receipt, the e-invoice (ETA) JSON, a PDF or email template, a CSV or Excel export, a report's rows, a message text in Arabic; "snapshot testing", "approval tests", "the invoice changed and nobody noticed", snapshots everyone updates without reading.
- **Skip when:** the output has two or three fields (assert them directly), or it is an API response shape (`quality/testability/contract-tests.md`), or it is how a screen looks (`quality/testability/visual-regression.md`).
- **Decision:** generated documents are compared with committed golden files: normalised, readable text (pretty JSON, CSV, HTML) built from a fixed fixture with a fixed `Now`, where ids are replaced by stable placeholders and nothing else is hidden; a golden changes only through an explicit local update whose diff is reviewed in the PR, and CI fails on a missing or different golden instead of writing one. The project's existing snapshot tool and file layout win where it already decides this.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any document a customer, the tax authority or an accountant receives |
| Standard | Templates, exports and message texts in several languages or versions |
| Advanced | Regulated outputs (e-invoice, payroll slips): goldens reviewed by the owner's accountant and versioned with the template |

## Rules

### Minimum — always, never cut

- Golden content is deterministic text: `bigint` amounts as strings, dates from the test's `Now` and the tenant zone, arrays in an order the code defines (`ORDER BY`), never insertion luck.
- Only identifiers that change every run (UUIDs, random tokens) are replaced, by first-seen placeholders (`<id-1>`, `<id-2>`), so the same id keeps the same placeholder; totals, dates, tax and text are never masked.
- CI never writes or updates a golden: a missing golden fails, an update flag set in CI fails, and the job also fails if `git status --porcelain` is not empty after tests.
- Updating goldens is a local, deliberate run (`UPDATE_GOLDEN=1 bun test <file>`), and the PR shows the diff; a golden diff on money or tax lines needs a sentence in the PR saying why.
- Fixtures use factory data (`quality/testability/test-data.md`): no real names, phones, national ids or tax numbers end up in committed goldens.
- A golden of an export or document built for tenant A is produced with tenant B's rows present in the database, so a leak shows up as extra lines in the diff.

### Standard — adds

- One golden per behaviour (`invoice.vat-inclusive.ar.json`, `invoice.exempt-line.en.json`), each under 200 lines; a golden nobody can review in a minute is split.
- PDFs are tested through their inputs: the render model (`Doc.Snapshot`) and the rendered HTML are goldens; the PDF bytes are not (they carry creation dates and ids). Layout is a visual test.
- Arabic text is stored as UTF-8, not `\u` escapes, and normalised to NFC before comparing, so reviewers can read it.
- Each template version keeps its golden: `invoice.v3.ar.json` stays while v3 documents can be re-rendered (`backend/files/pdf-generation.md`).
- Small inline values may use the runner's snapshots (`toMatchSnapshot`, `toMatchInlineSnapshot`); business documents use named golden files.

### Advanced — adds

- Goldens for tax and payroll outputs are reviewed with the owner's accountant when the rule changes, and the review date is written in the PR.
- Old issued documents are re-rendered from their stored snapshots in a nightly job and compared with the stored bytes' hash, proving nothing re-computes history.

## Edge cases

| Case | Expected behaviour |
|---|---|
| A developer changes rounding and runs the update | The golden diff shows `VatMinor` moving by a piastre on some lines; the PR must explain it, otherwise review rejects it |
| Fixture created with `new Date()` | The golden changes every run and the test flips; factories take the test's `Now`, never the wall clock |
| Golden file missing in CI | Test fails with `Missing golden <name>`; nothing is written on the runner |
| Someone sets `UPDATE_GOLDEN=1` in the CI config | The helper throws when `CI` is set; the job fails |
| Same invoice rendered in `ar` and `en` | Two goldens; totals identical in both, checked by one extra assertion |
| A new internal column (`CostMinor`) appears in the export | Shows as an added column in the CSV golden; the review rejects it as a leak |
| Attacker-shaped data: a customer name `=HYPERLINK("http://x")` in the export fixture | The golden shows the escaped cell (`'=HYPERLINK…`, `security/csv-formula-injection.md`); unescaped output fails |
| Tenant B's invoice lines in the database during tenant A's export test | Absent from A's golden; any B line in the diff is a tenant leak |
| Data at 100×: an export of 100,000 rows | The golden covers a 20-row fixture; the large run asserts row count, column header and total sum only, and streams in constant memory (`backend/reporting/large-exports.md`) |
| Twice / parallel: two tests update goldens at once | Each test owns its own file name; no two tests write the same golden |

## Example — Standard, Bun + Hono + Drizzle

```ts
import { expect } from "bun:test"

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi

export function Normalize(Value: unknown): string {
  const Seen = new Map<string, string>()
  const Json = JSON.stringify(Value, (_K, V) => (typeof V === "bigint" ? V.toString() : typeof V === "string" ? V.normalize("NFC") : V), 2)
  return Json.replace(UUID, (Id) => Seen.get(Id.toLowerCase()) ?? Seen.set(Id.toLowerCase(), `<id-${Seen.size + 1}>`).get(Id.toLowerCase())!) + "\n"
}

export async function ExpectGolden(Name: string, Value: unknown) {
  const Path = `Test/Golden/${Name}.json`
  const Text = Normalize(Value)
  if (Bun.env.UPDATE_GOLDEN === "1") {
    if (Bun.env.CI) throw new Error("UPDATE_GOLDEN is not allowed in CI")
    await Bun.write(Path, Text)
    return
  }
  const File = Bun.file(Path)
  if (!(await File.exists())) throw new Error(`Missing golden ${Name}: run UPDATE_GOLDEN=1 locally and review the diff`)
  expect(Text).toBe(await File.text())
}
```

```ts
test("VAT-inclusive Arabic invoice", async () => {
  const Now = new Date("2026-03-15T10:00:00Z")
  const Other = await CreateTenant()
  await CreateInvoice({ TenantId: Other.Id, IssuedAt: Now })
  const Invoice = await CreateInvoice({ IssuedAt: Now, PricesIncludeVat: true, Lines: [{ GrossMinor: 10_000n, VatRateBps: 1_400n }] })
  const Doc = await BuildInvoiceDocument(Invoice.TenantId, Invoice.Id, "ar")
  await ExpectGolden("invoice.vat-inclusive.ar", Doc.Snapshot)
  expect(Doc.Snapshot.Lines).toHaveLength(1)
})
```

The golden for this case holds `"VatMinor": "1228"` and `"NetMinor": "8772"` (100.00 inclusive at 14%, `domains/billing/vat-egypt.md`), readable in review. `BuildInvoiceDocument` is the project's builder that loads through the tenant filter; `CreateInvoice` is a factory. The CI step after tests is `test -z "$(git status --porcelain)"`.

Other stacks: Vitest `toMatchFileSnapshot` (does not write new snapshots when `CI` is set); Jest `--ci` refuses to write new snapshots; Verify (.NET) and ApprovalTests follow the same approve-the-diff model.

## Verify

- [ ] `[M]` Deleting one golden and running the CI command fails the job and leaves the working tree clean.
- [ ] `[M]` Running the suite twice produces no golden diff (determinism).
- [ ] `[S]` `grep -rn "\\\\u06" Test/Golden/` finds no escaped Arabic; every golden is under 200 lines.
- [ ] `[S]` A change of one piastre in the tax rule shows up in at least one golden.
- [ ] `[A]` Nightly re-render of stored invoices matches their stored hashes.

## Pitfalls

- **Masking every number and date to make the snapshot stable** → the test passes while totals change → fix `Now` and the fixture, mask ids only.
- **`bun test --update-snapshots` as the fix for a red build** → regressions approved without reading → explain every golden diff in the PR.
- **Snapshotting PDF bytes** → fails on every run, gets deleted → snapshot the model and HTML.
- **One 3,000-line snapshot** → nobody reads the diff → one small golden per behaviour.

## Related

`quality/testability/unit-tests-pure-logic.md` · `quality/testability/money-rounding-tests.md` · `quality/testability/visual-regression.md` · `backend/files/pdf-generation.md` · `domains/accounting/e-invoice-egypt.md` · `domains/billing/vat-egypt.md`
