# Parts compatibility (fitment)

- **Situation:** a spare-parts shop, dealer parts counter or workshop store (قطع غيار): "does this filter fit a 2018 Elantra 1.6?", searching parts by car or by VIN, OEM part numbers typed in many ways, a part number replaced by a newer one (supersession, الرقم اتغير), aftermarket equivalents (بديل / تجاري vs اصلي / وكالة), the wrong part issued to a job.
- **Skip when:** the shop sells universal items only (oils, wipers by length) with no vehicle link; stock quantities themselves are `domains/inventory/stock-ledger.md`.
- **Decision:** fitment is data, not text: `Fitments` rows link a part to make, model, an inclusive model-year range and optional engine or body code; OEM numbers are stored normalised per brand; supersessions form a one-way chain (one successor per part, cycles rejected) resolved by a depth-limited query; aftermarket equivalents are a separate `Interchanges` table never shown as OEM. Issuing a part whose fitment does not match the job's vehicle is a warning that needs a recorded override, not a silent pass. Field names and codes are defaults when the project has none; normalisation, the tenant filter and loop protection are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A few hundred parts, fitment typed by staff for the makes the shop serves |
| Standard | Thousands of parts, supersessions, aftermarket equivalents, vehicle-based search at the counter, fitment check on job cards |
| Advanced | Imported catalogues with millions of fitment rows, catalogue versions, VIN-based lookup through a decoder |

## Rules

### Minimum — always, never cut

- Part numbers normalised at the edge: NFKC, upper-case, Arabic-Indic digits to ASCII, spaces, dashes, dots and slashes removed, 3–40 `[A-Z0-9]` → else `400 VALIDATION_FAILED`; stored as `PartNoKey` beside the display form, unique `(TenantId, BrandCode, PartNoKey)`.
- `Fitments(TenantId, PartId, MakeId, ModelId, YearFrom, YearTo, EngineCode, BodyCode, Note)` with `CHECK ("YearFrom" <= "YearTo")`, years 1950 to next year; ranges are inclusive on both ends; a null engine or body code means "all engines" and is stated on screen.
- Make and model come from a reference table, not free text, so "Hyundai", "هيونداي" and "HYUNDAI" are one make; Arabic names are matched with `NameKeyV2` (`domains/egypt/arabic-text-search.md`).
- Every query filters `TenantId`; parts, fitments or catalogues of another tenant → `404`.
- A part (not flagged `Universal`) sold or issued for a vehicle it does not fit → `409 FITMENT_MISMATCH` unless the request carries an override reason (5–300 characters); overrides are logged with user and vehicle (`backend/data/audit-log.md`).

### Standard — adds

- `Supersessions(TenantId, OldPartId, NewPartId, EffectiveFrom, TwoWay)` with unique `(TenantId, OldPartId)`; adding one that would close a loop → `409 SUPERSESSION_CYCLE`; resolution follows the chain at most 20 steps.
- A search for an old number shows the current number first and the old one as "replaced by". Old stock is still sold for the cars its own fitment rows cover; one-way means the new part may replace the old, never the reverse; two-way means either may fill a request for the other.
- `Interchanges(TenantId, PartId, EquivalentPartId, Kind ('OEM','Aftermarket'), Source)` lists equivalents; aftermarket parts carry their own brand and are labelled as such on screens and invoices; never priced or described as OEM.
- Counter search by vehicle: the job card's or customer's car (`domains/automotive/vehicle-history.md`) gives make, model, year and engine; results come from `Fitments`, paged, with stock per branch beside each part.
- "Available for this need" sums stock across the part, its supersession chain and its two-way equivalents, each shown separately so the clerk picks a specific item.
- A replacement that is a kit (one old number replaced by two new ones) is a `Kit` row in `domains/inventory/assembly-bom.md`, not two supersessions.

### Advanced — adds

- Catalogue imports (supplier or TecDoc-style files) upsert by `(Source, SourceRef)` in batches of 5,000, each import with a version id; a bad import is rolled back by version (`backend/files/idempotent-imports.md`).
- VIN decoding to engine and trim runs after commit through the Outbox and fills the vehicle record; fitment then narrows by engine code.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Part number typed `26300-35505`, `2630035505` and `26300 35505` | One `PartNoKey` `2630035505`; the same part |
| Fitment 2016–2020 and a 2020 car | Fits (inclusive range); a 2021 car does not |
| Fitment row with `YearFrom` 2022 and `YearTo` 2018 | `400 VALIDATION_FAILED`; the `CHECK` also rejects it |
| A supersedes B, B supersedes C, then someone adds C supersedes A | `409 SUPERSESSION_CYCLE`; nothing written |
| Search for an old number whose chain is A → B → C | Shows C first, then B and A as "replaced by"; stock of A and B listed for cars their own fitments cover, and offered for a C request only if two-way |
| Universal part (engine oil) with no `Fitments` rows and `Universal = true` | No fitment check; never `FITMENT_MISMATCH` |
| Clerk issues a 1.6 engine filter to a 2.0 engine job | `409 FITMENT_MISMATCH`; with an override reason it proceeds and is logged |
| Aftermarket equivalent offered for an OEM part | Shown with its own brand and an "aftermarket" label; invoice line says so |
| Make typed `هيونداى` vs `هيونداي` | Same make through the reference table and `NameKeyV2` |
| Another tenant's part id in a search or issue | `404 PART_NOT_FOUND` |
| Data at 100×: 20M fitment rows, 50 counter searches/s | Index `(TenantId, MakeId, ModelId, YearFrom, YearTo)` plus engine filter; results keyset-paged 50 at a time; supersession lookups by the unique `OldPartId` index; no `LIKE '%…%'` on part numbers (prefix search on `PartNoKey`) |
| Twice / parallel: the same catalogue file imported twice | Upsert by `(Source, SourceRef)`; the second run changes nothing |
| Twice / parallel: two staff add supersessions for the same old part | Unique `(TenantId, OldPartId)`: the second gets `409` and sees the first |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function NormalisePartNo(Raw: string) {
  const S = Raw.normalize("NFKC").toUpperCase().replace(/[٠-٩]/g, (D) => String(D.charCodeAt(0) - 0x0660)).replace(/[\s.\-/]/g, "")
  if (!/^[A-Z0-9]{3,40}$/.test(S)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "PartNo", Code: "part_no_invalid" }])
  return S
}

export async function CurrentPart(TenantId: string, PartId: string) {
  const Rows = await Db.execute<{ PartId: string; Depth: number; Path: string[] }>(sql`
    WITH RECURSIVE Chain("PartId", "Depth", "Path") AS (
      SELECT ${PartId}::uuid, 0, ARRAY[${PartId}::uuid]
      UNION ALL
      SELECT S."NewPartId", C."Depth" + 1, C."Path" || S."NewPartId"
      FROM Chain C JOIN "Supersessions" S ON S."TenantId" = ${TenantId} AND S."OldPartId" = C."PartId"
      WHERE C."Depth" < 20 AND NOT (S."NewPartId" = ANY (C."Path"))
    )
    SELECT "PartId", "Depth", "Path" FROM Chain ORDER BY "Depth" DESC LIMIT 1`)
  return Rows[0]
}

export async function PartsForVehicle(TenantId: string, V: { MakeId: string; ModelId: string; Year: number; EngineCode: string | null }, AfterPartId: string | null) {
  return Db.selectDistinctOn([Fitments.PartId], { PartId: Fitments.PartId, Note: Fitments.Note }).from(Fitments)
    .where(and(eq(Fitments.TenantId, TenantId), eq(Fitments.MakeId, V.MakeId), eq(Fitments.ModelId, V.ModelId),
      lte(Fitments.YearFrom, V.Year), gte(Fitments.YearTo, V.Year),
      V.EngineCode ? or(isNull(Fitments.EngineCode), eq(Fitments.EngineCode, V.EngineCode)) : undefined,
      AfterPartId ? gt(Fitments.PartId, AfterPartId) : undefined))
    .orderBy(Fitments.PartId).limit(50)
}
```

`C."Path"` is a SQL array built inside the query, so `= ANY` is safe here; a JS array would go through `inArray`. Adding `Old → New` runs `CurrentPart(New)` inside the same transaction, under an advisory lock per tenant, and returns `409 SUPERSESSION_CYCLE` when `Old` equals `New` or appears in the returned `Path`. `DISTINCT ON` keeps a part that matches two fitment rows (all engines and its own engine) on one row, so the `PartId` keyset never skips or repeats.

Other stacks: a graph database is not needed for chains of a few steps; the recursive CTE with a depth limit is enough.

## Verify

- [ ] `[M]` Three spellings of one OEM number resolve to one part.
- [ ] `[M]` The year range is inclusive at both ends in a table-driven test.
- [ ] `[S]` Adding a supersession that closes a loop returns 409; a 25-step chain stops at 20.
- [ ] `[S]` Issuing a non-fitting part without an override returns 409; with one it is logged.
- [ ] `[A]` Re-importing a catalogue version leaves row counts unchanged.

## Pitfalls

- **Fitment as a text column "Elantra 2016-2020"** → no search, no check → rows with year ranges.
- **Supersession followed with an unbounded loop in code** → a cycle hangs the counter → depth limit and cycle check.
- **Aftermarket listed under the OEM number** → misleading invoices and warranty disputes → separate `Interchanges` with a label.
- **`LIKE '%123%'` on part numbers** → full scans at catalogue scale → normalised key with prefix search.

## Related

`domains/automotive/workshop-job-cards.md` · `domains/automotive/vehicle-history.md` · `domains/inventory/assembly-bom.md` · `domains/commerce/catalog-categories-attributes.md` · `backend/data/hierarchies-trees.md` · `backend/files/idempotent-imports.md`
