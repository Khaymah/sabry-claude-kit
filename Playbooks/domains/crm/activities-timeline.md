# Activities timeline

- **Situation:** a contact's or deal's history of calls, notes, meetings, WhatsApp messages, tasks and emails in one timeline, "log a call", "edit a note", "the timeline order is wrong", activity reports per rep.
- **Skip when:** the only history needed is who changed which field (that is the audit log, `backend/data/audit-log.md`).
- **Decision:** one `Activities` table with a `Type`, the time it happened (`OccurredAt`, given by the user) separate from the time it was recorded (`CreatedAt`), ordered by `(OccurredAt, Id)` with keyset pagination; edits are allowed to the author within the project's rules and leave a revision, deletes are soft. Type names, windows and codes below are defaults when the project has none; the owner's rules and existing code win. Tenant filter, validation at the edge and atomic writes stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Notes and calls logged by hand on a contact |
| Standard | Several types (call, note, meeting, task, email, WhatsApp), activities from integrations, edits with history, per-rep reports |
| Advanced | Hundreds of thousands of activities per tenant, attachments and recordings, activity linked to several records, retention per type |

## Rules

### Minimum — always, never cut

- `Activities` carries `TenantId`, `Type`, `ContactId`, optional `LeadId`/`DealId`, `AuthorId`, `OccurredAt timestamptz`, `CreatedAt`, `Body`, `IsDeleted`. Every read filters by tenant.
- The timeline orders by `OccurredAt DESC, Id DESC`, never by `CreatedAt` alone (a call logged tonight for this morning goes in the morning) and never by `OccurredAt` alone (ties shuffle between pages).
- `OccurredAt` is validated at the edge: not more than a few minutes in the future (default 5) for done activities; tasks use a separate `DueAt`.
- The record an activity is attached to must be in the same tenant; a foreign `ContactId` → `404`.
- Note bodies are stored as plain text or sanitised rich text, at most 20,000 characters (`400` above); rendering never injects raw HTML (`security/injection.md`). Page size is an integer from 1 to 100.

### Standard — adds

- Type-specific fields in typed nullable columns or a validated `Details jsonb` per type (call: `Direction`, `DurationSeconds`, `Outcome`; meeting: `EndsAt`; task: `DueAt`, `CompletedAt`), each validated by a Zod schema per type.
- Edit rights default: the author, within 24 h, plus managers any time; others → `403`. Every edit stores the previous body in `ActivityRevisions` and sets `EditedAt`; the timeline shows "edited".
- Concurrent edits use `Version` (`backend/data/concurrency.md`): stale → `409 EDIT_CONFLICT` with the current text.
- Delete is soft and only by the author or a manager; system-generated activities (stage change, email sent, payment) cannot be edited or deleted by users.
- Activities from integrations (call center, WhatsApp, email) carry `Source` and `ExternalId` with a unique `(TenantId, Source, ExternalId)`, so a redelivered webhook does not duplicate.
- Pagination is keyset on `(OccurredAt, Id)` with a cursor (`backend/api/pagination.md`); index `(TenantId, ContactId, OccurredAt DESC, Id DESC)`.
- A deal's timeline shows its own activities plus those of its contact only when the owner wants it; the union is a query, not copied rows.
- After a contact merge, activities move to the survivor (`domains/crm/contacts-dedup.md`).
- Per-rep activity reports count by `OccurredAt` day in the tenant zone (`backend/data/time-zones.md`).

### Advanced — adds

- Many-to-many links (`ActivityLinks(ActivityId, EntityType, EntityId)`) when one meeting covers several deals.
- Call recordings and attachments as private files with signed URLs (`backend/files/uploads.md`, `backend/files/signed-urls-storage.md`); retention per type (`backend/data/data-retention.md`).
- Partition or archive activities older than N years when the table passes tens of millions of rows.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Call logged at 21:00 that happened at 10:00 the same day | Appears at 10:00 in the timeline; reports count it on its `OccurredAt` day |
| Two activities with the same `OccurredAt` | Ordered by `Id`; paging across them never repeats or skips one |
| `OccurredAt` sent without a zone (`"2026-12-03T10:00"`) | `400`; the client sends an ISO instant, or the API interprets it in the tenant zone only if that is the documented contract |
| Rep edits a note 3 days later | `403 EDIT_WINDOW_CLOSED` unless a manager; the window value is the default when the owner set none |
| Manager deletes a note that was edited twice | Soft-deleted; revisions kept for audit, hidden from the timeline |
| User tries to edit a system activity ("stage changed") | `403`; system rows are immutable |
| User reads or edits an activity id or a `ContactId` from another tenant | `404`; every select and update carries `TenantId`, so the row is never found, never `403` |
| Activity attached to a contact that is later merged | It shows on the survivor's timeline with its original `OccurredAt` and author |
| Author leaves the company | Activities keep `AuthorId`; the name renders from the disabled user, never "unknown" |
| Data at 100×: 50M activities, a key account with 200k, 100 timeline reads/s | Timeline page is one index range scan on `(TenantId, ContactId, OccurredAt, Id)` returning at most 100 rows; no `COUNT(*)` on open, no `OFFSET` |
| Twice / parallel: the WhatsApp webhook delivers the same message twice | Second insert hits `(TenantId, Source, ExternalId)` unique and is ignored; one activity |
| Twice / parallel: user double-clicks "Log call" | Client disables the button; the request carries a client-generated `ClientId` stored unique per author, so the second returns the first row |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const Activities = pgTable("Activities", {
  ...BaseColumns,
  TenantId: uuid("TenantId").notNull(),
  Type: text("Type").notNull(),
  ContactId: uuid("ContactId").notNull(),
  AuthorId: uuid("AuthorId").notNull(),
  OccurredAt: timestamp("OccurredAt", { withTimezone: true }).notNull(),
  Body: text("Body").notNull().default(""),
  Source: text("Source").notNull().default("manual"),
  ExternalId: text("ExternalId"),
  Version: integer("Version").notNull().default(1),
}, (T) => [
  index("ActivitiesTimeline").on(T.TenantId, T.ContactId, T.OccurredAt.desc(), T.Id.desc()),
  uniqueIndex("ActivitiesExternal").on(T.TenantId, T.Source, T.ExternalId).where(sql`${T.ExternalId} IS NOT NULL`),
])

export async function Timeline(ContactId: string, Cursor: { At: Date; Id: string } | null, Limit: number) {
  return db.select().from(Activities)
    .where(and(
      ForTenant(Activities), eq(Activities.ContactId, ContactId), NotDeleted(Activities),
      Cursor ? sql`(${Activities.OccurredAt}, ${Activities.Id}) < (${Cursor.At.toISOString()}::timestamptz, ${Cursor.Id}::uuid)` : undefined,
    ))
    .orderBy(desc(Activities.OccurredAt), desc(Activities.Id))
    .limit(Math.min(Math.max(Math.trunc(Limit) || 50, 1), 100))
}
```

## Verify

- [ ] `[M]` An activity logged late appears at its `OccurredAt` position; two with equal times page correctly.
- [ ] `[S]` Editing stores a revision; a stale `Version` returns 409; editing after the window returns 403.
- [ ] `[S]` Replaying the same webhook payload 5 times creates one activity.
- [ ] `[A]` Timeline p95 stays flat on a contact with 200k activities (`EXPLAIN` shows the index).

## Pitfalls

- **Ordering by `CreatedAt`** → back-dated calls appear in the wrong place → `OccurredAt, Id`.
- **`OFFSET` pagination on a growing timeline** → duplicates when new activities arrive → keyset.
- **Overwriting a note on edit** → disputes with no record of what was said → revisions.

## Related

`domains/crm/contacts-dedup.md` · `domains/crm/follow-ups.md` · `backend/data/audit-log.md` · `backend/api/pagination.md` · `domains/messaging/whatsapp.md`
