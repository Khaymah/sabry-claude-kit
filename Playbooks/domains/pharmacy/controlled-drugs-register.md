# Controlled drugs register

- **Situation:** narcotic and psychotropic drugs (الادوية المخدرة / ادوية الجداول), the register book (دفتر المخدرات), every box in and out with the patient and the prescription, keeping the original prescription, the daily balance, the inspector's visit (التفتيش الصيدلي), "the count is short by one ampoule", destroying expired controlled stock.
- **Skip when:** the pharmacy or clinic stocks no controlled drugs; a hospital where a separate certified system owns the register and we only mirror stock.
- **Decision:** for every product flagged controlled, each stock movement writes, in the same transaction, one append-only register entry numbered gaplessly per `(Branch, Product)` with the running balance taken from a register head row updated by a guarded relative `UPDATE … RETURNING`; dispensing entries require the prescription and patient identity fields, a second person's confirmation when the tenant requires it, and a correction is a new entry, never an edit. Which drugs are controlled, the required fields, prescription validity, quantity limits, retention years and whether an electronic register replaces the paper book are regulatory facts, stored as dated `LegalRules` rows and marked "confirm with the owner's pharmacist/lawyer" against the current Egyptian Drug Authority rules, never constants; codes and names here are defaults when the project has none.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any business that stocks a controlled drug: register entries, balance, prescription fields |
| Standard | Several branches, witness confirmation, daily count reconciliation, printable register for inspection |
| Advanced | Hospital wards, destruction committee workflow, discrepancy investigations, anomaly reports per prescriber or patient |

## Rules

### Minimum — always, never cut

- `ControlledSchedule` on the drug is set only by the client's pharmacist (`domains/pharmacy/drug-catalog-substitutes.md`); a product with it set cannot move stock except through `PostControlledEntry` inside the movement's transaction (`domains/inventory/stock-ledger.md`). No movement without an entry, no entry without a movement.
- `ControlledRegisterHeads(TenantId, BranchId, ProductId, LastEntryNo, BalanceBase)` with `CHECK ("BalanceBase" >= 0)`; `ControlledRegisterEntries(TenantId, BranchId, ProductId, EntryNo, MovementId, Kind, BatchId, DeltaBase, BalanceAfter, PrescriberName, PrescriberLicenseNo, PrescriptionRef, PrescriptionImageFileId, PatientName, PatientNationalIdEnc, PatientNationalIdHash, CorrectsEntryNo, Reason, CreatedBy, WitnessId, CreatedAt)`, unique `(TenantId, BranchId, ProductId, EntryNo)` and unique `MovementId`.
- The head update and the entry insert run in the movement's transaction, so a rollback leaves no gap in `EntryNo`; a register starts with one `Opening` entry from a physical count signed by the pharmacist in charge.
- Entries are never updated or deleted (revoke `UPDATE, DELETE` from the app role). A wrong field is fixed by a `Correction` entry with `DeltaBase = 0`, `CorrectsEntryNo` and a reason; a wrong quantity by a reversing entry plus a new one.
- Patient national id: encrypted, searched by keyed hash, shown masked (`security/personal-data.md`, `domains/egypt/national-id.md`); the register is visible only to `Pharmacy.ControlledRegister` holders and every view or print writes `RecordAccessLogs`.
- Regulatory values are dated `LegalRules` rows (`Key`, `Value`, `EffectiveFrom`, `ConfirmedBy`), each confirmed with the owner's pharmacist/lawyer: required entry fields, prescription validity days, maximum quantity per prescription, `RetentionYears` (entries and prescription images are never purged before it), and whether the electronic register replaces the paper book. A missing row blocks controlled dispensing with `409 REGISTER_RULES_MISSING`, never a guessed default.
- Every query and UPDATE filters by `TenantId` and the user's branches; ids outside them → `404`. Quantities are integers 1–100,000 in base units (ampoule, tablet), reasons 3–500 chars, licence numbers ≤ 32 chars.

### Standard — adds

- Witness: when the tenant setting `RequireWitness` is on, the second person confirms on the same terminal with their own PIN or step-up (`backend/auth/step-up-auth.md`); `WitnessId` comes from that server-verified check, never from the request body, and must differ from `CreatedBy`.
- Daily count: a pharmacist records counted quantities per controlled product at close of day (Cairo date); a difference from `BalanceBase` opens a `Discrepancy` that blocks nothing but stays open until the pharmacist in charge resolves it with an `Adjustment` entry, an incident reason and their approval, all audited.
- A nightly job checks `BalanceBase = StockLevels.Quantity` for every controlled pair and `BalanceAfter` continuity of the day's entries; any mismatch alerts, never auto-fixes.
- Expired or returned controlled stock has its batch set to `Quarantine` (no quantity change, so no entry; the print shows quarantined quantity per batch); it leaves stock only by a `Destruction` entry carrying the committee or authority reference.
- The print view renders entries in `EntryNo` order with page numbers per product, for the official book if the authority still requires paper.

### Advanced — adds

- Ward cabinets are register locations of their own; transfers write an out entry and an in entry with the same transfer id.
- Reports: dispensing per prescriber, per patient hash and per pharmacist over 90 days, for the pharmacist in charge to review.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Dispense of 2 ampoules with balance 1 | Guarded head update affects no row → `409 OUT_OF_STOCK`; the sale and its movement roll back; no entry number used |
| Dispense entry without prescriber licence or patient identity | `409 PRESCRIPTION_REQUIRED` with the missing fields; nothing moves |
| `RequireWitness` on and the same user confirms | `403 CONFIRM_SELF` |
| `RequireWitness` on, witness missing or PIN wrong | `409 WITNESS_REQUIRED`; PIN attempts are rate-limited per witness |
| Patient's name misspelt in entry 57 | Entry 58: `Correction`, `DeltaBase = 0`, `CorrectsEntryNo = 57`, reason; entry 57 unchanged |
| Daily count 98, register balance 100 | `Discrepancy` opened, pharmacist in charge alerted; balance unchanged until an approved `Adjustment` entry with an incident reason |
| Product flagged controlled after it already has stock | Movements refused (`409 REGISTER_NOT_OPEN`) until the `Opening` entry from a count is posted |
| User of branch A opens branch B's register, or another tenant's, by product id | `404`; nothing logged against B's patients |
| Data at 100×: 200 branches × 300 controlled products, 5M entries a year | Head rows are 60,000 small rows hit by primary key; register pages read `(TenantId, BranchId, ProductId, EntryNo)` 100 at a time; the nightly check streams per branch |
| Twice / parallel: two pharmacists dispense the same product at once | The head row update serialises them: entries 41 and 42, balances strictly decreasing, no duplicate numbers |
| Twice / parallel: the same sale retried after a timeout | The movement's unique key returns the first result; unique `MovementId` on the entry stops a second entry |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TEntry = { BranchId: string; ProductId: string; BatchId: string; MovementId: string; DeltaBase: number; Kind: "Receive" | "Dispense" | "Return" | "Transfer" | "Destruction" | "Adjustment"; WitnessId: string | null; Rx?: { PrescriberName: string; PrescriberLicenseNo: string; PrescriptionRef: string; PatientName: string; PatientNationalId: string } }

export async function PostControlledEntry(Tx: TTx, Ctx: TCtx, E: TEntry) {
  if (!Number.isSafeInteger(E.DeltaBase) || E.DeltaBase === 0 || Math.abs(E.DeltaBase) > 100_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "DeltaBase", Code: "out_of_range" }])
  const Missing = E.Kind === "Dispense" ? (["PrescriberName", "PrescriberLicenseNo", "PrescriptionRef", "PatientName", "PatientNationalId"] as const).filter((F) => !E.Rx?.[F]?.trim()) : []
  if (Missing.length > 0) throw new AppError("PRESCRIPTION_REQUIRED", 409, { Missing })
  const Settings = await GetRegisterSettings(Tx, Ctx.TenantId)
  if (Settings.RequireWitness && !E.WitnessId) throw new AppError("WITNESS_REQUIRED", 409)
  if (E.WitnessId === Ctx.UserId) throw new AppError("CONFIRM_SELF", 403)
  const [Head] = await Tx.update(ControlledRegisterHeads)
    .set({ LastEntryNo: sql`${ControlledRegisterHeads.LastEntryNo} + 1`, BalanceBase: sql`${ControlledRegisterHeads.BalanceBase} + ${E.DeltaBase}` })
    .where(and(eq(ControlledRegisterHeads.TenantId, Ctx.TenantId), eq(ControlledRegisterHeads.BranchId, E.BranchId), eq(ControlledRegisterHeads.ProductId, E.ProductId),
      sql`${ControlledRegisterHeads.BalanceBase} + ${E.DeltaBase} >= 0`))
    .returning({ EntryNo: ControlledRegisterHeads.LastEntryNo, Balance: ControlledRegisterHeads.BalanceBase })
  if (!Head) throw (await RegisterHeadExists(Tx, Ctx.TenantId, E.BranchId, E.ProductId)) ? new AppError("OUT_OF_STOCK", 409) : new AppError("REGISTER_NOT_OPEN", 409)
  await Tx.insert(ControlledRegisterEntries).values({
    TenantId: Ctx.TenantId, BranchId: E.BranchId, ProductId: E.ProductId, EntryNo: Head.EntryNo, MovementId: E.MovementId, Kind: E.Kind,
    BatchId: E.BatchId, DeltaBase: E.DeltaBase, BalanceAfter: Head.Balance, CreatedBy: Ctx.UserId, WitnessId: E.WitnessId,
    PrescriberName: E.Rx?.PrescriberName, PrescriberLicenseNo: E.Rx?.PrescriberLicenseNo, PrescriptionRef: E.Rx?.PrescriptionRef, PatientName: E.Rx?.PatientName,
    PatientNationalIdEnc: E.Rx ? Encrypt(E.Rx.PatientNationalId) : null, PatientNationalIdHash: E.Rx ? KeyedHash(E.Rx.PatientNationalId) : null,
  })
  return Head
}
```

The caller is the movement path (sale close, receipt, transfer), already inside its transaction and holding the stock row lock; `WitnessId` is the id returned by the server-side PIN check. The national id is validated by `domains/egypt/national-id.md` before this call. Typechecked against drizzle-orm 0.44.7 (tables, `Encrypt`, `KeyedHash` as stubs).

Other stacks: any database with row-level locks; the guarded update on the head row is what makes numbering gapless and the balance exact.

## Verify

- [ ] `[M]` A controlled product cannot move stock through `MoveStock` alone (test asserts the entry exists for every movement).
- [ ] `[M]` `UPDATE` on `ControlledRegisterEntries` as the app role fails.
- [ ] `[S]` Fifty parallel dispenses → entry numbers 1..50 without gaps; final balance equals stock.
- [ ] `[S]` Self-witnessing returns 403; a failed sale leaves no entry and no used number.
- [ ] `[A]` The prescriber report lists each prescriber's controlled dispenses over 90 days.

## Pitfalls

- **Register as a separate screen typed after the sale** → stock and register disagree at inspection → entry in the movement's transaction.
- **`MAX(EntryNo) + 1`** → duplicate or skipped numbers under load → head row counter.
- **Editing a wrong entry** → the register loses its evidential value → correction entries.
- **Witness id taken from the request body** → anyone can claim a second signature → server-verified PIN or step-up.

## Related

`domains/healthcare/medical-inventory.md` · `domains/pharmacy/dispensing.md` · `domains/inventory/stock-ledger.md` · `domains/inventory/stock-counts.md` · `backend/auth/step-up-auth.md` · `security/personal-data.md` · `backend/data/audit-log.md`
