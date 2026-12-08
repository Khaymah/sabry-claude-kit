# Onboarding import wizards

- **Situation:** "the new client has 8,000 customers and 3 years of invoices in their old system", import step in the setup wizard, "map the Excel columns", moving from a competitor's export, the client re-uploads a corrected file, imported invoices emailed every customer by mistake, a trial tenant importing more than its plan allows.
- **Skip when:** a one-off list import inside a running tenant (`backend/files/import-export.md` and `backend/files/idempotent-imports.md` own parsing, preview, chunked apply, checkpoints and revert); accounting cutover content (`domains/accounting/opening-balances-migration.md`).
- **Decision:** an onboarding import is the standard idempotent import job driven by a resumable wizard that adds three things: a column mapping step saved per tenant and source (`ImportMappings`), a fixed dependency order across entities with every row upserted through `ExternalRefs (TenantId, System, EntityType, ExternalId)` so a corrected file updates instead of duplicating, and an import mode that suppresses side effects (no emails, SMS, webhooks, automations or e-invoice submission, no `NextNumber` consumption) and checks the whole batch against plan limits before anything is written. Names, limits and codes are defaults when the project has none; the owner's rules win. Tenant filter, edge validation and natural-key upserts stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Our own Excel templates for customers and products, mapping confirmed by the user |
| Standard | Historical documents, several entity files in order, known competitor exports, saved mappings, member drafts |
| Advanced | Direct API pull from the old system, staff-assisted migration projects, delta re-imports up to go-live |

## Rules

### Minimum — always, never cut

- Each entity import is an `Imports` row with file hash, preview, chunked apply and `LastRow` checkpoint (`backend/files/idempotent-imports.md`); the wizard records progress in `OnboardingSteps` (`domains/saas/tenant-onboarding.md`).
- Mapping: headers folded with `NameKeyV2` and matched against known Arabic and English names ("اسم العميل", "Customer Name"); the user confirms every column; unmapped required columns block the step.
- Rows pass the same Zod schemas as the API; phones through `NormalizePhone`, amounts through `ToMinor`, names keyed with `NameKeyV2`; dates read in a format the user picks once per file (Excel serials converted) and stored as the tenant-zone date (`backend/data/time-zones.md`).
- Every reference in a file (customer code on an invoice, branch name on a product) resolves through `ExternalRefs` or a natural key inside the session tenant; a raw UUID in a cell is treated as an external code, never as our id, so another tenant's id simply does not resolve.
- Before apply, the preview compares the count of new rows (not matched by `ExternalRefs`) per limited resource with `Limit - Used` (`domains/saas/plans-limits.md`); short → the preview shows `402 PLAN_LIMIT_REACHED { Key, Limit, Used }` and nothing is written unless the owner allows partial. Apply then takes the units per chunk (`TakeUnit` with that chunk's new-row count, at most 1,000), so a create elsewhere during the import stops it at a chunk boundary, never mid-chunk.
- Rows written by an import carry `Source = 'import'` and `ImportId`; outbox topics from import-mode writes are not enqueued, and one audit row records the import.

### Standard — adds

- Order: settings and branches → products and customers → open documents (invoices, bills, orders) → opening balances; a step is enabled only when the entities it references are applied.
- Historical documents keep their original number and date; `NextNumber` is not called for them; after the import the `DocumentCounters` row of a matching series and year is set to `"Last" = GREATEST("Last", highest imported)` (`backend/data/ids-and-numbers.md`), so the next `NextNumber` returns highest + 1, or a new prefix is used if the owner prefers.
- Historical invoices are never submitted to the e-invoice authority again; they are flagged as submitted by the previous system (`domains/accounting/e-invoice-egypt.md`).
- Known exports (our template, Odoo, other competitors) are versioned mappers; an unknown layout falls back to manual mapping, saved in `ImportMappings(TenantId, System, EntityType, Mapping, Version)` for the next file.
- Within-file duplicates (same phone or `NameKey`) are listed in the preview for "merge" or "keep both".
- Members in a people file become draft invitations: nobody is emailed and no seat is taken until an admin sends them (`domains/saas/seats-licensing.md`).
- The wizard offers to remove `IsSample` rows before the first real import.
- Limits: 50 MB and 200,000 rows per file, streamed; bigger files are split by the user or loaded by staff.

### Advanced — adds

- Pull from the old system's API through a tenant connection (`integrations/per-tenant-connections-credentials.md`), mapped by the same mappers.
- Delta re-imports until go-live: only rows changed since the last run, upserted by `ExternalRefs`; cutover plan in `devops/go-live-cutover.md`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Corrected customers file uploaded after the first import | New hash, new import; rows matched by `ExternalRefs` are updated, new ones created; no duplicates |
| Same file uploaded twice | Same `Imports` row returned |
| Invoices file references customer `C-1001` that is not imported | Row error "customer C-1001 not found"; the invoices step stays locked until customers are applied |
| A cell holds another tenant's customer UUID | Treated as an external code; no match in this tenant; row error |
| Trial with `MaxProducts` 500 importing 2,000 products | Preview shows `402 PLAN_LIMIT_REACHED` with `Limit: 500`; nothing written; upgrade offered |
| 3,000 historical invoices imported | No customer emails, no `invoice.created` webhooks, no e-invoice submission; one audit row |
| Imported numbers run to `INV-3000` in the same series | Next new invoice is `INV-3001` after the counter is raised |
| Date `03/04/2025` | Format chosen in the mapping step decides March 4 or April 3; Excel serial `45750` converted, stored as a tenant-zone date |
| Phone `01001234567` and `+20 100 123 4567` for one customer | Both normalise to the same value; flagged as a within-file duplicate |
| Data at 100×: 200k customers | Stream parse; chunks of 1,000 with `LastRow`; one `inArray` lookup of `ExternalRefs` per chunk; dispatched under per-tenant fairness (`backend/reliability/tenant-fairness-noisy-neighbour.md`) |
| Same `ExternalId` on two rows of one file | Preview row error on the second; the file never reaches apply with a duplicate key |
| Twice / parallel: "Apply" clicked twice | Guarded `Previewed → Applying` succeeds once; the second gets `409 IMPORT_ALREADY_STARTED` with the progress (`backend/files/idempotent-imports.md`) |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const ExternalRefs = pgTable("ExternalRefs", {
  TenantId: uuid("TenantId").notNull(),
  System: text("System").notNull(),
  EntityType: text("EntityType").notNull(),
  ExternalId: text("ExternalId").notNull(),
  EntityId: uuid("EntityId").notNull(),
}, (T) => [uniqueIndex("ExternalRefsKey").on(T.TenantId, T.System, T.EntityType, T.ExternalId)])

export async function ApplyCustomerChunk(Tx: TTx, TenantId: string, ImportId: string, System: string, Rows: TCustomerRow[]) {
  if (Rows.length === 0 || Rows.length > 1_000) throw new Error("CHUNK_SIZE")
  const Known = await Tx.select({ ExternalId: ExternalRefs.ExternalId, EntityId: ExternalRefs.EntityId }).from(ExternalRefs)
    .where(and(eq(ExternalRefs.TenantId, TenantId), eq(ExternalRefs.System, System), eq(ExternalRefs.EntityType, "Customer"),
      inArray(ExternalRefs.ExternalId, Rows.map((R) => R.ExternalId))))
  const ById = new Map(Known.map((K) => [K.ExternalId, K.EntityId]))
  const Fresh = Rows.filter((R) => !ById.has(R.ExternalId)).map((R) => ({ ...R, Id: crypto.randomUUID() }))
  if (Fresh.length) {
    await TakeUnit(Tx, TenantId, "MaxCustomers", Fresh.length)
    await Tx.insert(Customers).values(Fresh.map((R) => ({ Id: R.Id, TenantId, Name: R.Name, NameKey: NameKeyV2(R.Name), Phone: R.Phone, ImportId, Source: "import" })))
    await Tx.insert(ExternalRefs).values(Fresh.map((R) => ({ TenantId, System, EntityType: "Customer", ExternalId: R.ExternalId, EntityId: R.Id })))
  }
  const Existing = Rows.filter((R) => ById.has(R.ExternalId))
  if (Existing.length) {
    const Values = sql.join(Existing.map((R) => sql`(${ById.get(R.ExternalId)}::uuid, ${R.Name}::text, ${NameKeyV2(R.Name)}::text, ${R.Phone}::text)`), sql`, `)
    await Tx.execute(sql`
      UPDATE "Customers" AS C SET "Name" = V."Name", "NameKey" = V."NameKey", "Phone" = V."Phone", "ImportId" = ${ImportId}
      FROM (VALUES ${Values}) AS V("Id", "Name", "NameKey", "Phone")
      WHERE C."TenantId" = ${TenantId} AND C."Id" = V."Id"`)
  }
  await Tx.update(Imports).set({ LastRow: Rows[Rows.length - 1].RowNo }).where(and(eq(Imports.Id, ImportId), eq(Imports.TenantId, TenantId)))
}
```

The chunk runs in one transaction with the checkpoint, so a crash resumes at `LastRow + 1` and re-applying a chunk updates the same rows. Previous values for revert are captured as `backend/files/idempotent-imports.md` describes; only one import per tenant and entity type runs at a time, so two chunks never race on `ExternalRefs`.

## Verify

- [ ] `[M]` Importing the same customers twice, then a corrected file, leaves one row per external id.
- [ ] `[M]` An import that exceeds a plan limit writes nothing and shows the numbers.
- [ ] `[M]` No email, SMS or webhook is sent during an import (outbox empty for import-mode writes).
- [ ] `[S]` After importing `INV-3000`, the next invoice is `INV-3001`; historical invoices are not submitted to the tax authority.
- [ ] `[A]` A delta re-import changes only rows modified in the old system since the last run.

## Pitfalls

- **Inserting without `ExternalRefs`** → every corrected file duplicates customers → upsert by source id.
- **Import writes firing normal domain events** → thousands of customers emailed old invoices → import mode suppresses side effects.
- **Using `NextNumber` for historical documents** → numbering gaps and collisions with the old series → keep original numbers, raise the counter after.
- **Checking plan limits per row** → half an import lands before the limit → batch check before apply.

## Related

`backend/files/idempotent-imports.md` · `backend/files/import-export.md` · `domains/saas/tenant-onboarding.md` · `domains/saas/plans-limits.md` · `domains/accounting/opening-balances-migration.md` · `domains/egypt/phone-numbers.md` · `domains/egypt/arabic-text-search.md`
