# Drafts and autosave (server side)

- **Situation:** multi-step forms and wizards (onboarding, loan or job application, product listing, contract), "save as draft", autosave, "continue where I left off" on another device, the same draft open in two tabs.
- **Skip when:** a single-screen form submitted at once, or a draft kept only in the browser (`frontend/forms.md` covers the client side: debounce, steps, conflict dialog).
- **Decision:** a draft is a server row in `Drafts` (owner, kind, `Data jsonb`, `Version`, `CurrentStep`) saved with loose validation (types and sizes only) and an optimistic `Version` check, so a stale tab gets `409 DRAFT_CONFLICT` instead of overwriting; the full API schema runs only at submit, which creates the real records and marks the draft `Submitted` in one guarded transaction. Names, limits and codes are defaults when the project has none, and the owner's or project's existing ones win; the owner check, tenant filter and validation at the edge are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One wizard, drafts per user, submit creates one record |
| Standard | Autosave from several devices or tabs, files in drafts, expiry, schema changes over time |
| Advanced | Drafts shared with teammates or reviewers, drafts of edits to existing records |

## Rules

### Minimum — always, never cut

- A draft belongs to `(TenantId, OwnerId)`; every read and write filters by both. Another user's draft id → `404`.
- Every save validates types, lengths and the step's partial schema (`StepSchema.partial()`) and caps `Data` (default 256 KB → `400 VALIDATION_FAILED`, `Code: "too_big"` on `Data`); files never go inside `Data`, only their `FileId` (`backend/files/uploads.md`).
- Every save sends `Version`: `UPDATE … WHERE "Id" = $1 AND "OwnerId" = $2 AND "Version" = $3 AND "Status" = 'Draft'` with `Version + 1`; no row → re-read: missing → `404`, submitted → `409 DRAFT_SUBMITTED`, else `409 DRAFT_CONFLICT { Version, Data }`.
- Submit validates the whole draft with the API's create schema; errors come back as `{ Step, Field, Code }` and the draft is unchanged.
- Submit creates the records and flips `Draft → Submitted` with `SubmittedRecordId` in one transaction, guarded on `Status = 'Draft'`.
- Draft data is never trusted at submit: prices, totals, eligibility and permissions are recomputed from current data.
- Secrets never enter a draft (passwords, card numbers, OTPs); sensitive fields (national ID) are encrypted like the real column (`security/personal-data.md`).

### Standard — adds

- A save sends one step: `PATCH /drafts/:Id { Version, Step, Values }`; the server replaces `Data[Step]` with `jsonb_set` and sets `CurrentStep`. The client merges automatically on `409` when the other tab changed a different step, and asks the user when it is the same one.
- The server computes `CompletedSteps` from the step schemas; a later step can be saved only after earlier steps are complete when the flow requires it.
- One open draft per user and kind (partial unique index `WHERE "Status" = 'Draft'`) when the product means "continue where you left off"; `POST /drafts` then returns the existing one.
- `SchemaVersion` on each draft; the loader upgrades old shapes step by step and drops unknown fields, never `500`.
- Drafts idle for 30 days (setting) are deleted by a scheduled job with their `Draft` files; the user may be reminded before.
- Drafts live outside business tables, so reports, search and counts never see half-filled records.

### Advanced — adds

- Drafts of an edit to an existing record store `BaseVersion`; submit checks the record's `Version` (`409 RECORD_CHANGED`) before applying (`backend/data/concurrency.md`).
- Shared drafts list collaborators with roles; concurrent editing beyond the version check (field-level merge, CRDT) only if the owner asks.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Tab A saves (v3 → v4), tab B then saves with v3 | `409 DRAFT_CONFLICT { Version: 4, Data }`; B merges or reloads; nothing silently overwritten |
| Autosaves arrive out of order on a slow network | The older one carries an older `Version` and gets `409`; the client discards it; the newest wins |
| Submit while an autosave is in flight | One of them wins the version or status guard; a late autosave gets `409 DRAFT_SUBMITTED` |
| Submit with a required field missing in step 2 | `400 { Errors: [{ Step: 2, Field: "Phone", Code: "REQUIRED" }] }`; draft unchanged, still `Draft` |
| Plan price changed between starting the draft and submitting | Submit uses the current price; if it differs from the price shown, `409 PRICE_CHANGED` so the user confirms |
| Draft saved before a field was renamed | Loader maps `SchemaVersion` 1 → 2; the user sees the value in the renamed field |
| 5 MB base64 image pasted into `Data` | `400 VALIDATION_FAILED` (`too_big` on `Data`); images go through uploads |
| Draft expired while the tab was open | Save → `404 DRAFT_NOT_FOUND`; the client offers a new draft from its local copy |
| User starts on mobile, continues on laptop | `GET /drafts?Kind=` returns the draft and `CurrentStep` |
| Data at 100×: 1M abandoned drafts | Index `("Status", "UpdatedAt")` for expiry and `("TenantId", "OwnerId", "Kind") WHERE "Status" = 'Draft'` for "continue where I left off"; the expiry job deletes in chunks of 1,000; business queries never touch the table |
| Twice / parallel: Submit clicked twice | The first flips the status and creates the record; the second finds `Submitted` and returns `200` with the same `SubmittedRecordId` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function SaveDraftStep(Ctx: TCtx, DraftId: string, Input: TSaveStep) {
  const { Version, Step, Values } = SaveStepSchema.parse(Input)
  const Clean = StepSchemas[Step].partial().parse(Values)
  if (Buffer.byteLength(JSON.stringify(Clean)) > 262_144) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Data", Code: "too_big", Params: { MaxBytes: 262_144 } }])
  const [Row] = await Db.update(Drafts)
    .set({ Data: sql`jsonb_set(${Drafts.Data}, ${`{${Step}}`}::text[], ${JSON.stringify(Clean)}::jsonb)`, CurrentStep: Step, Version: sql`${Drafts.Version} + 1` })
    .where(and(eq(Drafts.Id, DraftId), eq(Drafts.TenantId, Ctx.TenantId), eq(Drafts.OwnerId, Ctx.UserId),
      eq(Drafts.Version, Version), eq(Drafts.Status, "Draft")))
    .returning({ Version: Drafts.Version })
  if (Row) return Row
  const Current = await GetOwnDraft(Ctx, DraftId)
  if (!Current) throw new AppError("DRAFT_NOT_FOUND", 404)
  if (Current.Status !== "Draft") throw new AppError("DRAFT_SUBMITTED", 409, { RecordId: Current.SubmittedRecordId })
  throw new AppError("DRAFT_CONFLICT", 409, { Version: Current.Version, Data: Current.Data })
}

export async function SubmitDraft(Ctx: TCtx, DraftId: string) {
  return Db.transaction(async (Tx) => {
    const [Draft] = await Tx.select().from(Drafts)
      .where(and(eq(Drafts.Id, DraftId), eq(Drafts.TenantId, Ctx.TenantId), eq(Drafts.OwnerId, Ctx.UserId))).for("update")
    if (!Draft) throw new AppError("DRAFT_NOT_FOUND", 404)
    if (Draft.Status === "Submitted") return { RecordId: Draft.SubmittedRecordId }
    const Input = ApplicationCreateSchema.parse(FlattenSteps(UpgradeDraft(Draft)))
    const RecordId = await CreateApplication(Tx, Ctx, Input)
    await Tx.update(Drafts).set({ Status: "Submitted", SubmittedRecordId: RecordId })
      .where(and(eq(Drafts.Id, DraftId), eq(Drafts.TenantId, Ctx.TenantId), eq(Drafts.Status, "Draft")))
    return { RecordId }
  })
}
```

`SaveStepSchema` restricts `Step` to the keys of `StepSchemas` (`z.enum`), so it is safe as a `jsonb_set` path, and `Version` to a positive integer; the cap counts bytes, not characters, since Arabic text is two bytes per letter. A `ZodError` from the full schema is mapped to `{ Step, Field, Code }` by the error handler using the step that owns each field.

Other stacks: the same `Version` guard with any ORM's conditional update; never `findOne` then `save()`.

## Verify

- [ ] `[M]` Saving with an old `Version` returns 409 and leaves the newer data intact.
- [ ] `[M]` Another user's draft id returns 404 on read, save and submit.
- [ ] `[M]` Submitting twice creates one record.
- [ ] `[S]` A draft with the old schema version loads without error after the rename.
- [ ] `[S]` Drafts idle past the limit are removed with their files; active ones stay.
- [ ] `[A]` Submitting an edit draft after someone changed the record returns `409 RECORD_CHANGED`.

## Pitfalls

- **Draft rows in the business table with nullable columns** → half records in reports and constraints weakened → separate `Drafts` table.
- **Full validation on every autosave** → the user cannot save step 1 until step 5 is filled → partial step schemas.
- **Last write wins** → a stale tab erases an hour of typing → `Version`.
- **Trusting the draft's price at submit** → old prices honoured forever → recompute.

## Related

`frontend/forms.md` · `backend/data/concurrency.md` · `backend/files/uploads.md` · `backend/workflows/scheduled-jobs.md` · `security/personal-data.md`
