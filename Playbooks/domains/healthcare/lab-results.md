# Lab results

- **Situation:** ordering lab tests for a visit (طلب تحاليل), sample collection, entering results with units and normal ranges (المعدل الطبيعي), high/low flags, critical values, results imported from an analyzer, "the lab corrected a result after it was sent", the patient seeing results online.
- **Skip when:** results arrive as PDFs from an outside lab and are only attached to the file (`backend/files/uploads.md`).
- **Decision:** each ordered test has analyte results stored as entered (value as text plus a parsed numeric when numeric, the unit as reported, and a snapshot of the reference range that applied to this patient's sex and age on the collection date); flags are computed by the server. A released (final) result is never overwritten: an amendment is a new version that becomes current, the old one stays visible as amended, and everyone who saw it is notified. Units, statuses and release rules the owner or the lab director states win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Doctor orders tests and types results by hand, no patient portal |
| Standard | In-house lab: specimen tracking, reference ranges by sex and age, verification before release, amendments |
| Advanced | Analyzer (LIS/HL7/ASTM) import, critical-value call-back workflow, patient portal release, delta checks |

## Rules

### Minimum — always, never cut

- Every query filters by `TenantId`; results are clinical data under `domains/healthcare/patient-records.md` access rules, with reads logged.
- `LabOrders` → `LabOrderTests(TestId, snapshot TestName, Status)` → `LabResults(OrderTestId, AnalyteCode, ValueText, ValueNumeric numeric null, Unit, RefLow, RefHigh, RefText, Flag, Version, IsCurrent)`.
- Keep the value as reported: `"<0.5"`, `">1000"`, `"Positive"`, `"1+"` go to `ValueText`; `ValueNumeric` is set only when the text is a plain number. Never coerce `"<0.5"` to `0.5`.
- Never convert units silently (mg/dL vs mmol/L). The unit is stored with each value; a conversion, if any, is a separate displayed value with its factor.
- Arabic-Indic digits and `٫` normalised at the edge before parsing. Bounds at the edge: `ValueText` 1–64 chars, `AnalyteCode` ≤ 32 from the tenant's catalog, amendment `Reason` 3–500 chars, `BaseVersion` a positive integer; a `ValueNumeric` that is not finite is null.
- Ids (order, test, result) are looked up with `TenantId` and, for portal users, the caller's `PatientId` in the same `WHERE`; a foreign id → 404, never 403 or the result.

### Standard — adds

- Test status: `Ordered → Collected → InProgress → Preliminary → Final`, and `Final → Amended`. Each move is a conditional update on the current status; results can be entered only for `Collected` or later, never for `Cancelled`.
- Reference ranges live in `ReferenceRanges(AnalyteCode, Sex, AgeFromDays, AgeToDays, Low, High, Unit, ValidFrom)`; the matching row is copied onto the result when entered, using the patient's age in days on the **collection** date. Later range edits never change past results.
- `Flag` (`L`, `H`, `LL`, `HH`, `N`, or `A` for abnormal text) is computed server-side from the numeric value and the snapshot range; the client never sends it.
- Release to `Final` needs a user with `Lab.Verify` other than the one who entered (four-eyes), unless the owner disables it for a one-person lab.
- Amendment: insert version N+1 with `IsCurrent = true`, set the previous `IsCurrent = false` in the same transaction (partial unique index on `(TenantId, OrderTestId, AnalyteCode) WHERE "IsCurrent"`), require a reason, set the test `Amended`, and enqueue a notification to the ordering doctor and to the patient if they had access.
- Printed reports show "Amended" with the date and the previous value on request.

### Advanced — adds

- Analyzer import: messages carry the instrument's sample id and result id; unique `(TenantId, InstrumentId, InstrumentResultId)` makes re-sends no-ops. Imported results land as `Preliminary` until verified.
- Critical values (`LL`/`HH` or the lab's list) create a task that someone must acknowledge with who was called and when; unacknowledged after N minutes escalates.
- Patient portal shows only `Final`/`Amended` results, after the owner's delay for sensitive tests.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Value `"<0.5"` for CRP with range 0–5 | `ValueText = "<0.5"`, `ValueNumeric` null, flag `N` by a text rule for `<` below the low bound; never stored as 0.5 |
| Value `"١٢٫٥"` | Normalised to `12.5`; both columns set |
| Analyzer sends glucose in mmol/L, the range is in mg/dL | Range lookup is by unit too; no matching range → flag empty and the result needs manual verification; no silent conversion |
| Range updated next month | Past results keep their snapshot; reprinting an old report shows the old range |
| Patient's birth date unknown | Ranges with no age band apply; if all ranges are age-banded, the flag is empty and the result is marked "range not applicable" |
| Result amended after the patient saw it in the portal | New version current; patient and doctor notified once; the old value is visible as amended |
| Result entry for a test cancelled at collection | 409 `TEST_CANCELLED` |
| The same person enters and verifies | 403 `VERIFY_SELF` when four-eyes is on |
| Portal patient requests `/results/:id` of another patient or tenant | 404 `NOT_FOUND`; the lookup carries `TenantId` and the caller's `PatientId` |
| Data at 100×: 50M result rows, 200 history reads/s | `LabResults` carries denormalised `PatientId` and `CollectedAt`; history reads partial index `(TenantId, PatientId, CollectedAt DESC) WHERE "IsCurrent"`, trend reads `(TenantId, PatientId, AnalyteCode, CollectedAt DESC) WHERE "IsCurrent"`, both keyset-paginated, 50 rows per page |
| Twice / parallel: two technicians amend the same result | Partial unique index on current rows plus a lock on the order test: the second gets 409 `RESULT_CHANGED` with the latest version |
| Twice / parallel: analyzer re-sends the same message | Unique `(TenantId, InstrumentId, InstrumentResultId)`: the duplicate is acknowledged and ignored |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function ComputeFlag(Value: string | null, Low: string | null, High: string | null): string | null {
  if (Value === null || Low === null || High === null) return null
  const [V, L, H] = [Number(Value), Number(Low), Number(High)]
  if (!Number.isFinite(V) || !Number.isFinite(L) || !Number.isFinite(H)) return null
  if (V < L) return "L"
  if (V > H) return "H"
  return "N"
}

export async function AmendResult(Ctx: TCtx, OrderTestId: string, AnalyteCode: string, Input: TResultInput, Reason: string) {
  return db.transaction(async (Tx) => {
    const [Test] = await Tx.select().from(LabOrderTests)
      .where(and(eq(LabOrderTests.TenantId, Ctx.TenantId), eq(LabOrderTests.Id, OrderTestId), inArray(LabOrderTests.Status, ["Final", "Amended"])))
      .for("update")
    if (!Test) throw new AppError("TEST_NOT_FINAL", 409)
    const [Old] = await Tx.update(LabResults).set({ IsCurrent: false })
      .where(and(eq(LabResults.TenantId, Ctx.TenantId), eq(LabResults.OrderTestId, OrderTestId), eq(LabResults.AnalyteCode, AnalyteCode), eq(LabResults.IsCurrent, true), eq(LabResults.Version, Input.BaseVersion)))
      .returning()
    if (!Old) throw new AppError("RESULT_CHANGED", 409)
    const Numeric = ParseNumericOrNull(Input.ValueText)
    const [New] = await Tx.insert(LabResults).values({
      ...PickRange(Old), TenantId: Ctx.TenantId, OrderTestId, AnalyteCode, ValueText: Input.ValueText, ValueNumeric: Numeric,
      Unit: Old.Unit, Flag: ComputeFlag(Numeric, Old.RefLow, Old.RefHigh), Version: Old.Version + 1, IsCurrent: true,
      AmendReason: Reason, EnteredBy: Ctx.UserId,
    }).returning()
    await Tx.update(LabOrderTests).set({ Status: "Amended" }).where(and(eq(LabOrderTests.TenantId, Ctx.TenantId), eq(LabOrderTests.Id, Test.Id)))
    await Enqueue(Tx, Ctx.TenantId, "NotifyAmendedResult", { ResultId: New.Id }, `Amended:${New.Id}`)
    return New
  })
}
```

Comparing as `Number` is safe here because flags are display, not money; values stay stored as `numeric` and text.

Other stacks: the same version-and-current pattern; HL7 parsing through a maintained library, never hand-split strings.

## Verify

- [ ] `[M]` `"<0.5"` round-trips exactly; `ValueNumeric` is null for it.
- [ ] `[S]` Editing a reference range leaves old results' ranges and flags unchanged.
- [ ] `[S]` Amending creates version 2, keeps version 1, and exactly one row has `IsCurrent = true`.
- [ ] `[S]` The entering user cannot verify their own result.
- [ ] `[A]` Re-importing an analyzer message adds no row.

## Pitfalls

- **Overwriting a final result** → the doctor acted on a value that no longer exists → versioned amendment.
- **Flag sent by the client** → wrong high/low on reports → computed server-side.
- **Range looked up at print time** → old reports change when ranges change → snapshot on the result.
- **Age computed from today** → a child's result printed later uses adult ranges → age on the collection date.

## Related

`domains/healthcare/patient-records.md` · `domains/messaging/notifications.md` · `backend/data/concurrency.md` · `backend/reliability/idempotency.md` · `backend/data/audit-log.md`
