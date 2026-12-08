# Controlled documents (document management)

- **Situation:** a document management system for policies, procedures, forms and specifications (ISO 9001 style "controlled documents"): document codes like `QP-PUR-003`, draft → review → approval → effective, only one effective version, "employees must read and acknowledge the new policy", periodic review every year, obsolete documents withdrawn but kept, "someone printed last year's procedure and followed it", search across documents.
- **Skip when:** plain file versions with no approval or effective state (`backend/files/document-versions.md`), sharing files and folders (`domains/content/file-sharing.md`), employee personal files (`domains/hr/employee-documents.md`), contracts (`domains/procurement/contract-lifecycle.md`).
- **Decision:** a controlled document is a `Documents` row with a permanent code and an owner, whose immutable `DocumentVersions` (from `document-versions.md`) carry a lifecycle status `Draft → InReview → Approved → Effective → Superseded | Obsolete`; approval runs through `backend/workflows/approvals.md` with the author excluded, a partial unique index keeps exactly one `Effective` version per document, making a version effective supersedes the previous one in the same transaction, and required readers acknowledge each effective version once. Codes, review cycles, statuses and messages are defaults when the project has none and the owner's quality system wins; immutable versions, one effective version, permission checks on every read and the tenant filter are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Coded documents, approval, one effective version, history kept |
| Standard | Read-and-acknowledge, periodic review, future effective dates, obsolete withdrawal, controlled printing, search |
| Advanced | Training linked to documents, change requests with impact analysis, external auditors' read-only access, retention schedules |

## Rules

### Minimum — always, never cut

- `Documents` gains `EffectiveVersionNo`, `Code`, `Title`, `Type`, `DepartmentId`, `OwnerId`, `Classification`, `ReviewEveryMonths`, `NextReviewOn`; `Code` is `<Type>-<Dept>-<NNN>` from `NextNumber(Tx, TenantId, "Doc:" + Type + ":" + Dept, 0)`, unique per tenant, never reused even after the document is obsolete.
- `DocumentVersions` gains `Status`, `EffectiveFrom date`, `ChangeSummary`, `Significant boolean`; content and file never change after `InReview` (a correction is a new version).
- Unique index `("TenantId", "DocumentId") WHERE "Status" = 'Effective'`; making a version effective sets the current effective one to `Superseded` first, in the same transaction under the document row lock.
- Approval: Type `DocumentVersion`, the version's author and the document owner's delegate who drafted it are excluded (`403 SELF_APPROVAL_FORBIDDEN`); an approved version is `Frozen` (never purged, `document-versions.md`).
- Default views and search show only `Effective` versions; superseded and obsolete ones are readable from history by permitted roles, marked clearly.
- Every list, search, preview and download checks the folder or document permission in the query (`domains/content/file-sharing.md`); another tenant's or a forbidden document → `404`.

### Standard — adds

- `EffectiveFrom` is set at approval (default: the approval's local date) and may be a future local date: the version waits `Approved`, and a daily job makes it effective at the start of that day in the tenant zone through the same guarded transaction.
- `DocumentAcknowledgements(TenantId, DocumentId, VersionNo, UserId, AcknowledgedAt)` unique `(TenantId, DocumentId, VersionNo, UserId)`; the audience is roles or departments on the document; a `Significant` new version requires a new acknowledgement, a minor one carries the old one forward; overdue acknowledgements feed `backend/workflows/reminders-escalations.md`.
- Periodic review: `NextReviewOn = EffectiveFrom + ReviewEveryMonths`; a review with no change is a recorded review (who, when, comment) that moves `NextReviewOn`, not a new version; overdue reviews escalate to the owner's manager.
- Obsolete: a guarded transition with a reason on the whole document; its code stays reserved, its versions stay for the retention period (`backend/data/data-retention.md`).
- Downloads and prints of controlled documents carry a footer "Uncontrolled when printed — version N, printed by X at T" rendered on the server; downloads of `Confidential` documents are audit-logged.
- Full-text search over the extracted text of effective versions with the permission filter inside the query, keyset-paged (`backend/data/full-text-search-postgres.md`).

### Advanced — adds

- Document change requests (anyone may request, the owner accepts) feed new drafts; training records link to acknowledgements (`domains/hr/training-records.md`).
- Time-boxed read-only access for external auditors through scoped links (`backend/auth/scoped-access.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| v3 approved with `EffectiveFrom` next Sunday, v2 effective | v2 stays effective until Sunday 00:00 Cairo, then v2 `Superseded`, v3 `Effective`, one transaction |
| Author approves her own procedure | `403 SELF_APPROVAL_FORBIDDEN` |
| Edit of a version already `InReview` | `409 VERSION_LOCKED`; a new draft version is created instead |
| Minor typo fix (not significant) as v4 | Acknowledgements of v3 carry over; no reminder storm |
| Significant v5 for a 2,000-employee policy | 2,000 acknowledgement tasks created by one `INSERT … SELECT` from the audience; reminders batched |
| Employee acknowledges twice (double click) | Unique key: one row, `200` both times |
| User without folder access searches a term in a confidential procedure | Not in results; direct id → `404` |
| Obsolete document's code `QP-PUR-003` | Never reissued; the next document gets `QP-PUR-004` |
| Data at 100×: 50k documents, 2M acknowledgements | Acknowledgement status per document via index `("TenantId", "DocumentId", "VersionNo")`; "my pending reads" via `("TenantId", "UserId")` joined to effective versions; search by GIN index |
| Twice / parallel: the effective-date job and a manual "make effective" on the same version | Both guarded on `Status = 'Approved'` under the document lock: one transition; the other returns the current state |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function MakeEffective(Tx: TTx, TenantId: string, DocumentId: string, VersionNo: number, ActorId: string | null) {
  const [Doc] = await Tx.select({ ReviewEveryMonths: Documents.ReviewEveryMonths }).from(Documents)
    .where(and(eq(Documents.TenantId, TenantId), eq(Documents.Id, DocumentId), eq(Documents.IsDeleted, false))).for("update")
  if (!Doc) throw new AppError("DOCUMENT_NOT_FOUND", 404)
  const [Next] = await Tx.select({ Status: DocumentVersions.Status, EffectiveFrom: DocumentVersions.EffectiveFrom }).from(DocumentVersions)
    .where(and(eq(DocumentVersions.TenantId, TenantId), eq(DocumentVersions.DocumentId, DocumentId), eq(DocumentVersions.VersionNo, VersionNo)))
  if (!Next) throw new AppError("VERSION_NOT_FOUND", 404)
  if (Next.Status === "Effective") return { Changed: false }
  if (Next.Status !== "Approved") throw new AppError("INVALID_TRANSITION", 409, { Current: Next.Status, Requested: "Effective" })
  await Tx.update(DocumentVersions).set({ Status: "Superseded" })
    .where(and(eq(DocumentVersions.TenantId, TenantId), eq(DocumentVersions.DocumentId, DocumentId), eq(DocumentVersions.Status, "Effective")))
  await Tx.update(DocumentVersions).set({ Status: "Effective" })
    .where(and(eq(DocumentVersions.TenantId, TenantId), eq(DocumentVersions.DocumentId, DocumentId), eq(DocumentVersions.VersionNo, VersionNo), eq(DocumentVersions.Status, "Approved")))
  await Tx.update(Documents).set({ EffectiveVersionNo: VersionNo, NextReviewOn: sql`(${Next.EffectiveFrom}::date + make_interval(months => ${Doc.ReviewEveryMonths}))::date` })
    .where(and(eq(Documents.TenantId, TenantId), eq(Documents.Id, DocumentId)))
  await WriteAudit(Tx, { TenantId, ActorId, Action: "Document.Effective", EntityType: "Document", EntityId: DocumentId, Changes: { VersionNo } })
  await Enqueue(Tx, TenantId, "CreateAcknowledgementTasks", { DocumentId, VersionNo })
  return { Changed: true }
}
```

The document row lock serialises the job and a manual action, so the second sees `Effective` and returns without change; the partial unique index on `Effective` is the last guard. The job passes `ActorId = null` (`ActorType = 'System'` in the audit). `CreateAcknowledgementTasks` inserts the audience's rows in one statement and skips them when the version is not `Significant`. `EffectiveVersionNo` is separate from `CurrentVersionNo` (the latest upload, which `document-versions.md` uses for its conflict check), so default views stay on approved content while newer drafts exist.

## Verify

- [ ] `[M]` Two versions can never both be `Effective` (index plus a parallel test).
- [ ] `[M]` The author cannot approve; a user without access cannot find the document by search or id.
- [ ] `[S]` A future effective date flips at local midnight, once, even with the job running twice.
- [ ] `[S]` A significant version creates acknowledgement tasks; a minor one does not.
- [ ] `[S]` Printed copies carry the uncontrolled footer with version and printer.
- [ ] `[A]` An external auditor's link expires and sees only effective versions.

## Pitfalls

- **"Current" = latest uploaded version** → unapproved drafts become the procedure people follow → current = the single effective version.
- **Editing an approved document in place** → audits cannot tell what was approved → new version through review.
- **Acknowledgement as a flag on the user** → no proof of which version was read → row per version and user.

## Related

`backend/files/document-versions.md` · `domains/content/file-sharing.md` · `backend/workflows/approvals.md` · `backend/workflows/reminders-escalations.md` · `backend/data/data-retention.md` · `domains/projects/e-signature.md`
