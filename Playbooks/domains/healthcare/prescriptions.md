# Prescriptions

- **Situation:** writing a prescription (روشتة), drug lines with dose, unit, frequency and duration, "the doctor wants to change a drug after printing", reprinting a prescription, the pharmacy dispensing it, Arabic instructions for the patient.
- **Skip when:** the clinic prints free-text prescriptions with no drug catalogue and nothing reads them back; a signed clinical entry (`domains/healthcare/patient-records.md`) is enough.
- **Decision:** a prescription is a draft until issued; issuing freezes it (lines, drug snapshots, doctor, number) and any later change is a new prescription that supersedes the old one, which stays readable. Doses are structured (amount as an exact decimal, a unit from a fixed list, frequency, duration), and a reprint renders the stored snapshot marked as a copy. Units, numbering and statuses the owner stated or the project already uses win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Printed prescription with structured lines, no pharmacy link |
| Standard | Drug catalogue, issue/supersede, reprints, numbering, an in-house pharmacy dispenses |
| Advanced | Interaction and allergy checks, external pharmacy verification by code, controlled drugs |

## Rules

### Minimum — always, never cut

- Line columns: `DrugId`, snapshot `DrugName`, `Strength`, `Form`; `DoseAmount numeric(10,3)`; `DoseUnit` from an enum (`mg`, `g`, `mcg`, `ml`, `IU`, `Tablet`, `Capsule`, `Drop`, `Puff`, `Sachet`, `Application`); `Route`; `FrequencyPerDay` or `EveryHours`; `IsPrn`; `DurationDays`; `Instructions` text. Never one free-text "dose" field on a structured system.
- Dose input is parsed from a string at the edge: Arabic-Indic digits and `٫` normalised, `"1/2"` and `"½"` → `0.5`; more than 3 decimals, zero or negative → 400. Never JS float arithmetic on doses.
- The unit must be allowed for the drug's form (`Tablet` form → `Tablet` or a mass unit; `Syrup` → `ml`); a mismatch is `400 VALIDATION_FAILED` (`invalid_value` on `DoseUnit`).
- Every read and write filters by `TenantId`; prescriptions are clinical data under the access rules of `domains/healthcare/patient-records.md`; another tenant's or an unreadable patient's prescription id → 404.
- Edge bounds: 1–30 lines per prescription, `FrequencyPerDay` 1–24, `EveryHours` 1–168, `DurationDays` 1–365, `Instructions` ≤ 500 chars, `QuantityBase` 1–100,000.

### Standard — adds

- Status: `Draft → Issued → (Superseded | Cancelled)`. Issue is a conditional update `WHERE "Status" = 'Draft'` that sets `IssuedAt`, `IssuedBy`, `Number`. After that, lines are read-only (409 `PRESCRIPTION_ISSUED` on edit).
- Changing an issued prescription: one transaction creates a new draft copied from it with `SupersedesId`, the doctor edits, and issuing the new one marks the old `Superseded`. Lines already dispensed cannot be removed from the new one; the response says which.
- Numbers are per tenant per year, `RX-2026-000123`, from a counter row updated atomically (`INSERT … ON CONFLICT DO UPDATE SET "Last" = "Last" + 1 RETURNING`). Gaps from rolled-back issues are acceptable unless the owner needs gapless.
- Drug names, strength and form are copied onto the line at issue; later catalogue edits never change an issued prescription.
- Reprint renders the stored snapshot (or the stored PDF) with "نسخة / Copy" and the reprint count, writes an access-log row, and never re-reads the catalogue.
- Dispensing (in-house pharmacy) needs `QuantityBase int` on each line (total to dispense in the drug's base unit, entered or computed from dose × frequency × duration and confirmed by the doctor) and writes `DispenseLines(PrescriptionLineId, QuantityBase, BatchId)`; dispensed quantity per line never exceeds `QuantityBase`, checked under a row lock (`domains/healthcare/medical-inventory.md`).

### Advanced — adds

- Allergy and interaction checks at issue produce warnings the doctor must acknowledge; the acknowledgement is stored on the line.
- Verification code (at least 10 characters from `crypto.randomInt` over a 32-symbol alphabet, never `Math.random` or the number; stored unique per tenant, looked up by index) on the print for an external pharmacy to check status (Issued vs Superseded) on a rate-limited public endpoint showing no patient details beyond initials.
- Controlled drugs need a second signature or a stricter permission and cannot be reprinted without a reason.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Dose typed `"٢٫٥"` ml | Parsed to `2.5` with unit `ml`; stored exactly as `2.500` |
| Dose `"1/2"` tablet, or `"0"`, or `"-1"`, or `"2.5555"` | `0.5` accepted; the rest → 400 |
| `mg` dose on a syrup line | `400 VALIDATION_FAILED` (`invalid_value` on `DoseUnit`) unless the drug's allowed units include `mg` |
| Doctor edits an issued prescription | 409 `PRESCRIPTION_ISSUED`; the UI offers "replace" which creates a superseding draft |
| Replacement issued while the pharmacy is dispensing the original | Dispense locks the original prescription row and its line; superseding updates that same row, so the two serialise; if it commits first, the new prescription must keep the dispensed line; if supersede commits first, the dispense gets 409 `PRESCRIPTION_SUPERSEDED` |
| Drug discontinued or renamed in the catalogue after issue | The issued prescription prints with its snapshot; new drafts cannot pick the discontinued drug |
| Reprint three times | Three access-log rows; the third copy shows "Copy 3"; content identical to the original |
| Prescription issued at 23:59 on 31 December Cairo | Number uses the year of `IssuedAt` in `Africa/Cairo`: 2026, not 2027 |
| Old prescriptions stored as free text before structured lines | Kept as read-only text entries; never parsed into structured lines automatically |
| Doctor of tenant A calls issue or reprint with a prescription id of tenant B | 404 `NOT_FOUND`; the locked lookup carries `TenantId`, nothing is numbered or logged against B |
| Data at 100×: 10M prescription lines, 30 issues/s | Patient history pages 20 at a time by keyset on `(TenantId, PatientId, IssuedAt DESC, Id)`; lines load for the page with one `inArray(PrescriptionId, ids)` query; dispensing reads `(TenantId, PrescriptionLineId)`; the counter row is the only hot row and is held for one statement |
| Twice / parallel: "issue" clicked twice | The draft row is locked first; the second waits, finds it `Issued`, takes no number and returns the issued prescription |

## Example — Standard, Bun + Hono + Drizzle

```ts
const FRACTIONS: Record<string, string> = { "½": "0.5", "¼": "0.25", "1/2": "0.5", "1/4": "0.25", "3/4": "0.75" }

export function ParseDose(Input: string): string {
  const Clean = Input.trim().replace(/[٠-٩]/g, (D) => String(D.charCodeAt(0) - 0x0660)).replace(/٫/g, ".")
  const Value = FRACTIONS[Clean] ?? Clean
  if (!/^\d{1,6}(\.\d{1,3})?$/.test(Value) || /^0+(\.0+)?$/.test(Value)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Dose", Code: "invalid_format" }])
  return Value
}

export async function IssuePrescription(Ctx: TCtx, Id: string) {
  return db.transaction(async (Tx) => {
    const [Draft] = await Tx.select({ Id: Prescriptions.Id, SupersedesId: Prescriptions.SupersedesId }).from(Prescriptions)
      .where(and(eq(Prescriptions.TenantId, Ctx.TenantId), eq(Prescriptions.Id, Id), eq(Prescriptions.AuthorId, Ctx.UserId), eq(Prescriptions.Status, "Draft")))
      .for("update")
    if (!Draft) return GetIssuedOrThrow(Tx, Ctx, Id)
    if (Draft.SupersedesId) {
      const [Old] = await Tx.update(Prescriptions).set({ Status: "Superseded" })
        .where(and(eq(Prescriptions.TenantId, Ctx.TenantId), eq(Prescriptions.Id, Draft.SupersedesId), eq(Prescriptions.Status, "Issued")))
        .returning({ Id: Prescriptions.Id })
      if (!Old) throw new AppError("PRESCRIPTION_NOT_ISSUED", 409)
      await AssertDispensedLinesKept(Tx, Old.Id, Draft.Id)
    }
    const Year = CairoYear(new Date())
    const [Counter] = await Tx.insert(RxCounters).values({ TenantId: Ctx.TenantId, Year, Last: 1 })
      .onConflictDoUpdate({ target: [RxCounters.TenantId, RxCounters.Year], set: { Last: sql`${RxCounters.Last} + 1` } })
      .returning({ Last: RxCounters.Last })
    const RxNumber = `RX-${Year}-${String(Counter.Last).padStart(6, "0")}`
    const [Rx] = await Tx.update(Prescriptions)
      .set({ Status: "Issued", IssuedAt: new Date(), IssuedBy: Ctx.UserId, Number: RxNumber })
      .where(and(eq(Prescriptions.TenantId, Ctx.TenantId), eq(Prescriptions.Id, Draft.Id), eq(Prescriptions.Status, "Draft")))
      .returning()
    await SnapshotLines(Tx, Rx.Id)
    return Rx
  })
}
```

The old prescription is locked by its `UPDATE` before the dispensed-lines check, so a dispense of it either committed before (and is checked) or waits and then sees `Superseded`. `DoseAmount` travels as a string in JSON (`"2.500"`) unless the project already sends it as a number.

Other stacks: `decimal`/`Decimal` types for the dose; same conditional status updates.

## Verify

- [ ] `[M]` `"٢٫٥"` stores `2.500`; `"0"`, `"-1"`, `"2.5555"` return 400.
- [ ] `[S]` Editing an issued prescription returns 409; a catalogue rename does not change its print.
- [ ] `[S]` Fifty parallel issues in one tenant produce fifty distinct numbers.
- [ ] `[S]` Superseding marks the old one `Superseded`; both stay readable.
- [ ] `[A]` The public verification endpoint shows "Superseded" for the old code and is rate-limited.

## Pitfalls

- **Free-text dose** → pharmacy and reports cannot read it; "5" without a unit → structured amount and unit.
- **Updating lines after printing** → the patient's paper and the system disagree → supersede.
- **Reprint from today's catalogue** → a different drug name on the copy → snapshot.
- **Dose as JS number** → `0.1 + 0.2` style errors in totals → decimal string, `numeric` column.

## Related

`domains/healthcare/patient-records.md` · `domains/healthcare/medical-inventory.md` · `backend/data/concurrency.md` · `backend/data/audit-log.md` · `backend/reliability/rate-limit.md`
