# Drug interaction warnings

- **Situation:** warning the pharmacist or doctor that two drugs interact (تداخل دوائي), the patient's allergy (حساسية من البنسلين), the same ingredient twice in one basket (two paracetamol products), checking against what the patient already takes, "the warning pops up for everything so nobody reads it", overriding a warning with a reason, updating the interaction database.
- **Skip when:** the business sells no medicines; the client has no licensed interaction source and does not want one (then show nothing and say so, never improvise).
- **Decision:** checks are deterministic lookups in a licensed, versioned interaction knowledge base the client chooses, keyed by active ingredient (never trade name), run on the server at prescribing or verification time against the basket, the patient's active medicines and recorded allergies; each result stores the knowledge-base version, warnings at the severities the client's pharmacist marks as blocking need an override with a reason by an authorised user before the sale or prescription can complete, and with no knowledge base loaded the result is "not checked", never "no interactions". The system never writes, infers or generates interaction content (no model output); severity names and the blocking threshold are the client's, and codes are defaults when the project has none.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Duplicate-ingredient and recorded-allergy checks from our own composition data |
| Standard | A licensed interaction source, checks against active medicines, overrides with reasons, version on every check |
| Advanced | Prescriber-side checks at issue, alert-fatigue review per warning, chain-wide medication history |

## Rules

### Minimum — always, never cut

- Checks run on the server in the verify or issue action (`domains/pharmacy/dispensing.md`, `domains/healthcare/prescriptions.md`); the client never decides whether a warning exists or is blocking.
- Ingredients come from `DrugIngredients` (`domains/pharmacy/drug-catalog-substitutes.md`); a drug without a composition yields `NotChecked` for that drug, shown as such.
- Duplicate therapy (the same ingredient in two items of the basket or the active list) and recorded allergies (`PatientAllergies(TenantId, PatientId, IngredientId null, AllergyClassId null)`) are identity matches and need no external content; allergy classes come from the source or the pharmacist.
- `InteractionChecks(Id, TenantId, PatientId null, OrderId or PrescriptionId, BasketVersion, KbVersionId null, Status: Checked | NotChecked, Warnings jsonb, CreatedBy, CreatedAt)` is clinical data: patient access rules and `RecordAccessLogs` of `domains/healthcare/patient-records.md` apply. Logs and errors carry the check id only, never drug or patient names.
- Patient and order ids are looked up with `TenantId` and the user's scope; another tenant's or an unreadable patient → `404`. The checked drugs are read from the order's own lines on the server, never sent by the client; more than 50 drugs → `409 BASKET_TOO_LARGE`; override reason 3–500 chars.

### Standard — adds

- `KbVersions(Id, Source, SourceVersion, LoadedAt, IsActive)` and `KbInteractions(KbVersionId, IngredientA, IngredientB, Severity, MonographRef)` with `IngredientA < IngredientB` (pairs normalised on load) and primary key `(KbVersionId, IngredientA, IngredientB)`. A new version loads beside the old and is switched by one `SystemSettings` row; old checks keep their version.
- Active medicines = items dispensed or prescribed to the patient within their duration or the pharmacist's lookback (default 90 days), plus a chronic list the pharmacist maintains; the lookback and the blocking severities are dated settings the client's pharmacist confirms; anonymous OTC sales check the basket only.
- Blocking severities (default `Contraindicated`, `Major`) need `InteractionOverrides(CheckId, WarningKey, Reason, OverriddenBy)` by a user with `Pharmacy.Verify` (or the prescriber); others are shown and acknowledged in the UI. Close or issue with an unhandled blocking warning on the current `BasketVersion` → `409 INTERACTION_NOT_ACKNOWLEDGED`.
- A knowledge base older than the client's refresh limit shows a "stale source" banner and is reported to the owner weekly.

### Advanced — adds

- Override statistics per warning (how often overridden) for the pharmacist in charge to tune which severities block; tuning is a dated setting, audited.
- Prescriber-side checks at issue use the same function; the pharmacy re-checks at dispense because the active list may have changed.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Knowledge base never loaded | `Status = NotChecked`; the UI shows "interaction check not available"; duplicate and allergy checks still run |
| Basket has two products both containing paracetamol | Duplicate-therapy warning naming the ingredient, from compositions alone |
| Patient allergic to the penicillin class; basket has amoxicillin | Allergy warning (class membership from the source), blocking by default |
| KB pair stored as (B, A) in the source file | Normalised to (A, B) on load; found either way |
| A drug with no composition in the basket | That drug is listed under "not checked"; the rest are checked |
| Blocking warning, cashier without `Pharmacy.Verify` tries to override | `403 OVERRIDE_NOT_ALLOWED` |
| Override with an empty or 2-char reason | `400 VALIDATION_FAILED` on `Reason` |
| Item added after the override | Basket version changes; a new check runs; the old override does not cover it → `409 INTERACTION_NOT_ACKNOWLEDGED` on close |
| Pharmacist sends a `PatientId` of another tenant or branch scope | `404`; no medicines are read and nothing is logged against that patient |
| Data at 100×: KB with 2M pairs, 30 checks/s, 10 basket drugs × 40 active ingredients | One indexed query on the primary key with `inArray` on both ingredient columns; active ingredients from index `(TenantId, PatientId, DispensedAt DESC)` limited to the lookback; under 20 ms |
| Twice / parallel: verify tapped twice on the same basket version | The second reuses the check for that `BasketVersion`; one check row, one override set |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function CheckInteractions(Tx: TTx, Ctx: TCtx, In: { PatientId: string | null; OrderId: string; BasketVersion: number }) {
  if (In.PatientId) await AssertCanReadPatient(Tx, Ctx, In.PatientId)
  const Basket = await Tx.selectDistinct({ DrugId: TenantProducts.DrugId }).from(OrderLines)
    .innerJoin(TenantProducts, and(eq(TenantProducts.TenantId, Ctx.TenantId), eq(TenantProducts.Id, OrderLines.ProductId)))
    .where(and(eq(OrderLines.TenantId, Ctx.TenantId), eq(OrderLines.OrderId, In.OrderId), eq(OrderLines.Status, "Active"), isNotNull(TenantProducts.DrugId))).limit(51)
  const DrugIds = Basket.flatMap((B) => (B.DrugId ? [B.DrugId] : []))
  if (DrugIds.length > 50) throw new AppError("BASKET_TOO_LARGE", 409, { Max: 50 })
  const New = await Tx.select({ DrugId: DrugIngredients.DrugId, IngredientId: DrugIngredients.IngredientId }).from(DrugIngredients).where(inArray(DrugIngredients.DrugId, DrugIds))
  const Active = In.PatientId ? await ActiveIngredients(Tx, Ctx.TenantId, In.PatientId) : []
  const NewIds = [...new Set(New.map((N) => N.IngredientId))]
  const All = [...new Set([...NewIds, ...Active.map((A) => A.IngredientId)])]
  const Sources = [...New, ...Active]
  const Duplicates = NewIds.filter((I) => new Set(Sources.filter((S) => S.IngredientId === I).map((S) => S.DrugId)).size > 1)
  const Allergies = In.PatientId ? await MatchingAllergies(Tx, Ctx.TenantId, In.PatientId, NewIds) : []
  const Kb = await ActiveKbVersion(Tx)
  const Pairs = Kb && NewIds.length > 0 ? await Tx.select({ A: KbInteractions.IngredientA, B: KbInteractions.IngredientB, Severity: KbInteractions.Severity, Ref: KbInteractions.MonographRef })
    .from(KbInteractions)
    .where(and(eq(KbInteractions.KbVersionId, Kb.Id), inArray(KbInteractions.IngredientA, All), inArray(KbInteractions.IngredientB, All),
      or(inArray(KbInteractions.IngredientA, NewIds), inArray(KbInteractions.IngredientB, NewIds)))) : []
  const Unchecked = DrugIds.filter((D) => !New.some((N) => N.DrugId === D))
  const [Check] = await Tx.insert(InteractionChecks).values({
    TenantId: Ctx.TenantId, PatientId: In.PatientId, OrderId: In.OrderId, BasketVersion: In.BasketVersion, KbVersionId: Kb?.Id ?? null,
    Status: Kb ? "Checked" : "NotChecked", Warnings: { Pairs, Duplicates, Allergies, Unchecked }, CreatedBy: Ctx.UserId,
  }).onConflictDoNothing({ target: [InteractionChecks.TenantId, InteractionChecks.OrderId, InteractionChecks.BasketVersion] }).returning({ Id: InteractionChecks.Id })
  if (In.PatientId) await Tx.insert(RecordAccessLogs).values({ TenantId: Ctx.TenantId, PatientId: In.PatientId, UserId: Ctx.UserId, Action: "InteractionCheck", RequestId: Ctx.RequestId })
  return Check ? { CheckId: Check.Id, Status: Kb ? "Checked" : "NotChecked", Pairs, Duplicates, Allergies, Unchecked } : ExistingCheck(Tx, Ctx.TenantId, In.OrderId, In.BasketVersion)
}
```

The caller is the verify or issue action, inside its transaction with the order already locked through the tenant and branch scope, passing that order's `Version`; the drugs come from the order's own lines, never from the request. `AssertCanReadPatient` is the `CanReadClinical` predicate from `domains/healthcare/patient-records.md` and throws `404`. `inArray` handles an empty list; the KB query is skipped when nothing new has a composition. Unique `(TenantId, OrderId, BasketVersion)` makes a double verify reuse the first check. Typechecked against drizzle-orm 0.44.7 (tables and helpers as stubs).

Other stacks: the same pair table and normalised order; vendor SDKs for licensed sources still run server-side, with their version stored.

## Verify

- [ ] `[M]` With no KB loaded the response says `NotChecked`, never an empty "safe" list.
- [ ] `[M]` Two products sharing an ingredient raise a duplicate warning.
- [ ] `[S]` A blocking warning without an override stops close with 409; an override by a cashier returns 403.
- [ ] `[S]` Switching the KB version leaves old checks pointing at their version.
- [ ] `[A]` The override report lists each warning's override rate per month.

## Pitfalls

- **Warnings generated by an LLM or typed from memory** → invented or missed interactions on real patients → licensed source, versioned.
- **Matching by trade name** → combination products and generics slip through → ingredient keys.
- **Every warning blocking** → alert fatigue, staff override everything blindly → blocking severities set by the pharmacist, the rest informational.
- **"No interactions" when the check did not run** → false reassurance → explicit `NotChecked`.

## Related

`domains/pharmacy/drug-catalog-substitutes.md` · `domains/pharmacy/dispensing.md` · `domains/healthcare/prescriptions.md` · `domains/healthcare/patient-records.md` · `backend/data/system-settings-table.md` · `backend/data/audit-log.md`
