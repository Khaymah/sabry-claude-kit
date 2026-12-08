# Employee documents

- **Situation:** employee files: national ID copy, contract, work permit, criminal record certificate (فيش وتشبيه), military status, health certificate, qualifications; expiry dates and reminders, renewals, who may open which document, "البطاقة خلصت ومحدش نبهنا".
- **Skip when:** documents live in a separate document-management system and we only keep a link.
- **Decision:** each document is a typed, versioned record (type, masked or encrypted number, issue and expiry dates, private file key) where only one version per employee and type is current; expiry reminders come from a daily job with a unique key per `(TenantId, DocumentId, OffsetDays, ExpiryDate)` so each reminder is sent once and a renewal re-arms them; files and sensitive numbers are reached only through role and scope checks, a logged access, and short-lived signed URLs. Reminder offsets and visible types per role are defaults when the project has none; the owner's rules win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A handful of document types, upload and download by HR, expiry shown in a list |
| Standard | Automatic reminders, renewals, onboarding checklist, manager and self-service access |
| Advanced | Many branches, legal holds, retention per type after termination, access reviews |

## Rules

### Minimum — always, never cut

- `DocumentTypes (TenantId, Name, RequiresExpiry, ReminderOffsetsDays int[], Sensitivity)` and `EmployeeDocuments (TenantId, EmployeeId, TypeId, NumberEncrypted, NumberHash, IssueDate, ExpiryDate, FileKey, Version, IsCurrent)`; expiry and issue are `date` columns.
- Partial unique index `(TenantId, EmployeeId, TypeId) WHERE "IsCurrent"`: one current version per type. A renewal inserts the new version and clears the old one's flag in one transaction; old versions stay.
- Files are in private storage (`backend/files/uploads.md`, type allow-list and size cap, e.g. PDF/JPEG/PNG ≤ 10 MB), downloaded only through a signed URL valid for minutes, issued after the access check. Never a public link, never the file key in a list response.
- Document numbers (national ID, passport) are encrypted with a keyed hash for lookup (`security/personal-data.md`); national ID parsing follows `domains/egypt/national-id.md`.
- Access: the employee sees their own documents; managers see only the types marked visible to managers (never medical); HR by scope (`backend/auth/scoped-access.md`). Another tenant's or another scope's document id → `404`.
- Every file download and full-number view is written to the audit log with the reason (`backend/data/audit-log.md`).

### Standard — adds

- "Expired" and "expiring" are computed from `ExpiryDate` against today in Africa/Cairo, never stored as a flag someone must update.
- The daily reminder job selects current documents whose `ExpiryDate − today` equals or has passed an offset not yet sent, inserts `DocumentReminders (DocumentId, OffsetDays, ExpiryDate)` with a unique key, and enqueues the notification only when the insert succeeds (`domains/messaging/notifications.md`).
- After downtime the job sends only the nearest due offset per document, not every missed one.
- Reminders stop when the employee's employment ends or the document is superseded.
- Required types per job or contract form an onboarding checklist; "missing documents" is a query, not a stored list.
- Validity periods of official documents are not hard-coded; the expiry date is entered from the document itself.

### Advanced — adds

- Retention per type after termination, then deletion of files and numbers by a job (`backend/data/data-retention.md`), unless a legal hold flag is set.
- Quarterly access review: a report of who opened which sensitive documents.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Uploading a document whose expiry date is already past | Accepted as a historical copy with status computed as expired; the employee shows as non-compliant on the checklist; no reminder burst for offsets that passed before upload |
| Expiry date corrected after the 30-day reminder was sent | New key `(DocumentId, 30, NewExpiry)`: reminders re-armed for the new date |
| Renewal uploaded while the old version is still valid | New version current; old version kept, reminders for the old one stop |
| Reminder job down for three days, offsets 30/7 | On recovery, sends only the reminder for the nearest passed offset |
| Expiry on 29 February, offsets in days | Date arithmetic on `date` values; reminder dates exist in every year |
| A manager requests a medical certificate of their team member | `404` (type not visible to managers) |
| A forwarded download link opened an hour later | Expired; a new link requires a fresh access check |
| Employee terminated | Reminders stop; documents follow the retention rule |
| Data at 100×: 500,000 current documents across tenants, ~2,000 due a day | Partial index `(TenantId, ExpiryDate) WHERE "IsCurrent"` range-scanned with `BETWEEN today − 1 AND today + MaxOffset`; one `INSERT … SELECT … ON CONFLICT DO NOTHING RETURNING` and one batched enqueue, no per-row round trip |
| Employee changes the document id in a download request to a colleague's | `404`; the lookup carries `TenantId` and the caller's scope; no signed URL is minted |
| Twice / parallel: the reminder job runs twice at midnight | Unique reminder key: one notification |
| Twice / parallel: two HR users upload a renewal of the same document | Partial unique index: one becomes current, the other gets `409` and is kept as a draft or rejected |

## Example — Standard, Bun + Hono + Drizzle

```sql
CREATE UNIQUE INDEX "EmployeeDocumentsCurrent" ON "EmployeeDocuments" ("TenantId", "EmployeeId", "TypeId") WHERE "IsCurrent";
CREATE INDEX "EmployeeDocumentsExpiry" ON "EmployeeDocuments" ("TenantId", "ExpiryDate") WHERE "IsCurrent";
```

```ts
export async function QueueDueReminders(TenantId: string, Today: string, MaxOffset: number) {
  await db.transaction(async (Tx) => {
    const Due = await Tx.execute<{ DocumentId: string; OffsetDays: number }>(sql`
      INSERT INTO "DocumentReminders" ("TenantId", "DocumentId", "OffsetDays", "ExpiryDate")
      SELECT D."TenantId", D."Id", MIN(O), D."ExpiryDate"
      FROM "EmployeeDocuments" D
      JOIN "DocumentTypes" T ON T."Id" = D."TypeId" AND T."TenantId" = D."TenantId"
      JOIN "Employees" E ON E."Id" = D."EmployeeId" AND E."TenantId" = D."TenantId" AND E."Status" = 'Active'
      CROSS JOIN LATERAL unnest(T."ReminderOffsetsDays") AS O
      WHERE D."TenantId" = ${TenantId} AND D."IsCurrent"
        AND D."ExpiryDate" BETWEEN ${Today}::date - 1 AND ${Today}::date + ${MaxOffset}::int
        AND D."ExpiryDate" - ${Today}::date <= O
      GROUP BY D."TenantId", D."Id", D."ExpiryDate"
      ON CONFLICT DO NOTHING
      RETURNING "DocumentId", "OffsetDays"`)
    await EnqueueMany(Tx, TenantId, Due.map((R) => ({ Name: "NotifyDocumentExpiry", Data: R })))
  })
}
```

`MIN(O)` picks the nearest passed offset, so a job that missed days sends one reminder, not a burst. `MaxOffset` is the tenant's largest offset, so the date range uses the partial expiry index. One statement inserts and returns only new reminders; `EnqueueMany` writes outbox rows in the same transaction, so a crash never loses or doubles one. The scheduler runs it per tenant with that tenant's local date.

## Verify

- [ ] `[M]` A list response contains no file keys or full document numbers.
- [ ] `[M]` Two current versions of one type for one employee cannot exist (database test).
- [ ] `[S]` Running the reminder job twice on one day sends one notification per due document.
- [ ] `[S]` Changing the expiry date re-arms reminders.
- [ ] `[A]` Files of a terminated employee are deleted after the retention period unless on hold.

## Pitfalls

- **An `IsExpired` column updated by hand** → stale status → compute from the date.
- **Reminders keyed by document only** → renewal never reminded again → key includes the expiry date.
- **Public file URLs** → personal documents indexed or forwarded → private storage, signed URLs.

## Related

`backend/files/uploads.md` · `security/personal-data.md` · `domains/egypt/national-id.md` · `domains/messaging/notifications.md` · `backend/data/data-retention.md` · `backend/auth/scoped-access.md`
