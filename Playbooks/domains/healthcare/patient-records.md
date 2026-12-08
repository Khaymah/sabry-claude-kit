# Patient records

- **Situation:** the patient file (الملف الطبي), diagnoses, visit notes, history, allergies, "who can see the patient's file", "the receptionist shouldn't see the diagnosis", correcting a wrong entry, "the patient wants his file deleted", how long to keep records, who opened this file.
- **Skip when:** the app stores no clinical content (only names and appointment times); then `security/personal-data.md` is enough.
- **Decision:** clinical entries are append-only and signed: a correction is a new entry that points to the one it corrects, which stays visible as corrected; access is role plus care relationship (treating doctor or the patient's branch), with every open of a clinical record written to an access log in the same request, failing closed. Retention of medical records follows the owner's legal advice, and a patient's deletion request does not delete clinical history. Roles, retention periods and field names the owner stated or the project already uses win over the defaults here.

## Levels

Health data is sensitive: a production system storing clinical notes starts at Standard.

| Level | Pick when |
|---|---|
| Minimum | Prototype or demo with no real patients |
| Standard | Any real clinic: roles, access log, append-only corrections |
| Advanced | Hospitals or chains: break-glass access, review of access logs, patient-facing record access, field-level encryption |

## Rules

### Minimum — always, never cut

- Every query filters by `TenantId` (`backend/data/multi-tenancy.md`) and goes through the permission and ownership checks of `backend/auth/rbac.md`; a patient id from another tenant is 404.
- Demographics (name, phone, national id) and clinical data (notes, diagnoses, prescriptions, results) are separate tables with separate permissions: reception reads the first, not the second.
- Clinical entries are never `UPDATE`d or deleted after signing; no soft delete either. Writing (draft, sign, correct) needs `Records.Write` checked on the server, not only hidden in the UI.
- Drafts are visible to their author only: clinical lists return `Status = 'Signed'` rows. Lists are keyset-paginated (50 per page), never the whole file in one response.
- National id and phone handling: `security/personal-data.md` (normalise, keyed hash for search, encrypt).

### Standard — adds

- `ClinicalEntries(Id, TenantId, PatientId, VisitId, Kind, Body, AuthorId, Status: Draft | Signed, SignedAt, CorrectsEntryId null, CorrectionReason)`. A draft is editable by its author with a `Version` check; signing is a conditional update `WHERE "Status" = 'Draft'`.
- A correction inserts a new signed entry with `CorrectsEntryId` and a required reason; reads show the latest entry with "corrected" history one click away. Both rows stay.
- Clinical read access = permission `Records.Read` + (the user treated the patient: a visit or appointment row links them, or the patient belongs to the user's branch scope). The rule is one SQL predicate used by every clinical query.
- `RecordAccessLogs(TenantId, PatientId, UserId, Action, EntityType, EntityId, At, RequestId, Reason null)` append-only, inserted when a clinical view, print or export is served; if the insert fails, the request fails (no unlogged reads). List and search screens log only what they show (demographics), not each patient's clinical content.
- Retention: medical records get a retention class "keep per legal advice" (`backend/data/data-retention.md`); a deletion request anonymises marketing and account data but keeps clinical entries, and the patient is told what was kept.
- Duplicate patients are merged by re-pointing child rows to the surviving id in one transaction; the merged row keeps `MergedIntoId`; the merge is audited and reversible by an admin.

### Advanced — adds

- Break-glass: a user without the care relationship may open a record with a typed reason; access is granted for that patient for a short window, logged with `Reason`, and flagged for daily review.
- Access-log review: a job reports unusual patterns (a user opening many unrelated patients, a staff member opening their own family's file).
- Patient portal access to their own record shows signed entries only, after a delay the owner sets for sensitive results.
- Clinical `Body` encrypted at the application level with a key id (`security/personal-data.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Receptionist calls `GET /patients/:id/entries` | 403 (no `Records.Read`); demographics endpoint still works |
| Doctor of branch B opens a patient of branch A he never treated | 404 at Standard; at Advanced, a break-glass prompt; granting it writes a log row with the reason |
| Doctor edits his signed note | `409 ENTRY_SIGNED`; the UI offers "add correction" |
| Correction of a correction | Allowed; chain of `CorrectsEntryId`; the read shows the latest and the full chain |
| Access-log insert fails (disk, constraint) | The clinical response is not sent: 500 and an alert; never served unlogged |
| Patient asks to delete their file | Account and contact preferences anonymised; clinical entries kept under the retention class; the reply states this |
| Two duplicate patient files merged, then a visit is booked on the old id | Old id resolves to `MergedIntoId`; the booking attaches to the surviving patient |
| The author saves the same draft from two tabs | `UPDATE … WHERE "Version" = $v`: the second save gets `409 EDIT_CONFLICT` with the current draft; another doctor saving it gets 403 (drafts are author-only) |
| Old free-text notes imported from paper or a previous system | Imported as signed entries with `AuthorId` = the importing user and `Kind = 'Imported'`, dated with their original date |
| Export of a patient's full file | Runs as a job, logged as one `Export` action with the requester, delivered by private expiring link |
| Data at 100×: access log with hundreds of millions of rows, a patient with 5,000 entries | Log partitioned by month, queried by `(TenantId, PatientId, At)` or `(TenantId, UserId, At)`; entries page 50 at a time on index `(TenantId, PatientId, SignedAt DESC, Id DESC) WHERE "Status" = 'Signed'`; the access check runs once per request on the patient row, not per entry |
| Twice / parallel: "sign" clicked twice | Conditional update on `Status = 'Draft'`: the first signs, the second affects 0 rows and returns the signed entry |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const CanReadClinical = (Ctx: TCtx, PatientIdCol: AnyColumn) => or(
  exists(db.select({ X: sql`1` }).from(Patients).where(and(eq(Patients.TenantId, Ctx.TenantId), eq(Patients.Id, PatientIdCol), inArray(Patients.BranchId, Ctx.BranchIds)))),
  exists(db.select({ X: sql`1` }).from(Visits).where(and(eq(Visits.TenantId, Ctx.TenantId), eq(Visits.PatientId, PatientIdCol), eq(Visits.DoctorId, Ctx.UserId)))),
)

export async function ReadEntries(Ctx: TCtx, PatientId: string, Before?: { SignedAt: Date; Id: string }) {
  RequirePermission(Ctx, "Records.Read")
  return db.transaction(async (Tx) => {
    const [Patient] = await Tx.select({ Id: Patients.Id }).from(Patients)
      .where(and(eq(Patients.TenantId, Ctx.TenantId), eq(Patients.Id, PatientId), CanReadClinical(Ctx, Patients.Id)))
    if (!Patient) throw new AppError("NOT_FOUND", 404)
    const Rows = await Tx.select({ Id: ClinicalEntries.Id, Kind: ClinicalEntries.Kind, Body: ClinicalEntries.Body, AuthorId: ClinicalEntries.AuthorId, SignedAt: ClinicalEntries.SignedAt, CorrectsEntryId: ClinicalEntries.CorrectsEntryId })
      .from(ClinicalEntries)
      .where(and(eq(ClinicalEntries.TenantId, Ctx.TenantId), eq(ClinicalEntries.PatientId, PatientId), eq(ClinicalEntries.Status, "Signed"),
        Before ? sql`(${ClinicalEntries.SignedAt}, ${ClinicalEntries.Id}) < (${Before.SignedAt.toISOString()}::timestamptz, ${Before.Id}::uuid)` : undefined))
      .orderBy(desc(ClinicalEntries.SignedAt), desc(ClinicalEntries.Id)).limit(50)
    await Tx.insert(RecordAccessLogs).values({ TenantId: Ctx.TenantId, PatientId, UserId: Ctx.UserId, Action: "ReadEntries", RequestId: Ctx.RequestId })
    return Rows
  })
}

export async function CorrectEntry(Ctx: TCtx, EntryId: string, Body: string, Reason: string) {
  RequirePermission(Ctx, "Records.Write")
  if (Body.length < 1 || Body.length > 20_000 || Reason.length < 3 || Reason.length > 500) throw new AppError("INVALID_INPUT", 400)
  const Original = await GetReadableEntry(Ctx, EntryId)
  if (Original.Status !== "Signed") throw new AppError("ENTRY_NOT_SIGNED", 409)
  const [Row] = await db.insert(ClinicalEntries).values({
    TenantId: Ctx.TenantId, PatientId: Original.PatientId, VisitId: Original.VisitId, Kind: Original.Kind,
    Body, AuthorId: Ctx.UserId, Status: "Signed", SignedAt: new Date(), CorrectsEntryId: Original.Id, CorrectionReason: Reason,
  }).returning()
  return Row
}
```

The access predicate runs once on the patient row, so the entry query is a plain index range scan. Revoke `UPDATE, DELETE` on `ClinicalEntries` (except the draft path, through a `Status = 'Draft'` policy or trigger) and on `RecordAccessLogs` from the app's database role.

Other stacks: same predicate as a query scope; same rule for the log insert in the request's transaction.

## Verify

- [ ] `[M]` Reception role gets 403 on every clinical endpoint (route enumeration test).
- [ ] `[S]` Updating a signed entry through the API returns 409; a direct `UPDATE` as the app role fails.
- [ ] `[S]` Each clinical view writes exactly one access-log row; with the log table locked, the view fails.
- [ ] `[S]` A doctor with no visit and no branch scope for the patient gets 404.
- [ ] `[A]` Break-glass access appears in the next daily review report with its reason.

## Pitfalls

- **Editing signed notes in place** → the original diagnosis is lost in a dispute → correction rows.
- **Access log written by a fire-and-forget call** → missing rows under load → same transaction, fail closed.
- **One `Patients` table with diagnosis columns** → reception screens leak clinical data → separate tables and permissions.
- **Hard delete on a privacy request** → legal medical records destroyed → retention class, anonymise only non-clinical data.

## Related

`backend/data/audit-log.md` · `backend/auth/rbac.md` · `backend/auth/scoped-access.md` · `security/personal-data.md` · `backend/data/data-retention.md` · `domains/healthcare/consent-forms.md`
