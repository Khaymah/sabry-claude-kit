# Attachments on records

- **Situation:** files attached to orders, tickets, invoices, contracts, employees or claims; "required documents" (ID front and back, commercial register, tax card); a limit on files per record; replacing a document with a newer one; attachments on an issued invoice that someone deleted; the same file attached to two records; "I can open another customer's attachment by changing the id".
- **Skip when:** the upload itself (presigned `PUT`, type by bytes, scanning, `Files` row): `backend/files/uploads.md`; serving and signed links: `backend/files/signed-urls-storage.md`; the parent-column layout and parent loaders: `backend/data/polymorphic-associations.md`. A single avatar or logo is a `FileId` column on the owner, not an attachment list.
- **Decision:** an attachment is an `Attachments` row linking one `Ready` file to one parent (one nullable foreign-key column per parent type, as in `polymorphic-associations.md`), with `TenantId`, an optional `DocumentType` slot, `AttachedBy` and soft-delete; only a file the actor uploaded in the same tenant and not yet linked can be attached; every read, download and delete is authorised through the parent's own loader; per-parent limits are checked under a lock on the parent; parents in a locked state (issued, closed, signed) refuse adds and removals; a file's object is deleted only when no live attachment references it. Limits and codes are defaults when the project has its own; the tenant and parent checks are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Free attachments on one or two record types |
| Standard | Several record types, limits, locked parents, replace with history |
| Advanced | Required-document checklists per type, expiry of documents, retention per document type |

## Rules

### Minimum — always, never cut

- Attach by `FileId` only when the `Files` row has the same `TenantId`, `OwnerId = actor`, `Status = 'Ready'` and no live attachment yet; anything else is `404 FILE_NOT_FOUND` (never attach someone else's upload by guessing its id).
- The parent is loaded through its screen's loader (tenant and scope, `backend/auth/scoped-access.md`) before any attachment read or write; not visible → `404 <ENTITY>_NOT_FOUND`.
- Download of an attachment = read permission on its parent, checked at request time, then a short signed URL (`backend/files/signed-urls-storage.md`). Holding a `FileId` grants nothing.
- Metadata validated at the edge: `Caption` ≤ 300 characters, `DocumentType` from an allowlist; the display name is the sanitised original name from `Files`.
- Deleting an attachment soft-deletes the link (who, when); the object is removed later by the purge job, never inline in the request.

### Standard — adds

- Per-parent limits (default 20 files and 100 MB total): lock the parent row (`SELECT … FOR UPDATE`), count live attachments and sum `SizeBytes`, then insert, in one transaction; over → `409 ATTACHMENT_LIMIT` with `Details` `{ MaxFiles, MaxBytes, Current }`.
- Locked parents (invoice `Issued`, contract `Signed`, ticket `Closed`): adds and removals → `409 PARENT_LOCKED`; corrections go through the parent's own process (credit note, amendment).
- Replace keeps history: the new link gets `Version = previous + 1` and the previous one `SupersededAt`; lists show the latest per `DocumentType`, history on demand.
- Lists of parents show counts from one grouped query over the page's ids (`inArray`), never a count per row; the detail view loads attachments in one query with the parent.
- Where scanning applies, a document becomes `Ready` only after the scan (`backend/files/uploads.md` Advanced); attach accepts only `Ready`, so an unscanned or quarantined file is never linked.
- A file shared by two parents (an email attachment copied to a ticket) gets a second `Files` row for the same `StorageKey` and its own link; the purge job deletes the object only when no `Files` row with a live link (or a retention hold) still uses that key.

### Advanced — adds

- Required-document checklists: `DocumentRequirements(ParentType, DocumentType, IsRequired, MaxAgeDays)`; the parent's submit transition fails with `409 DOCUMENTS_MISSING` listing the missing types (`backend/workflows/state-machines.md`).
- Documents with expiry (ID cards, licences) store `ExpiresOn`; a job flags parents whose required document expired.
- Retention per `DocumentType` (contracts kept for years, ID scans purged when the purpose ends: `backend/data/data-retention.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| User attaches a `FileId` uploaded by a colleague (same tenant) | `404 FILE_NOT_FOUND`: only the uploader can link their own unlinked file |
| `FileId` from another tenant, or `TicketId` of another tenant | `404` (`FILE_NOT_FOUND` or `TICKET_NOT_FOUND`), same body as a missing id; nothing linked |
| Download of an attachment whose ticket moved to a branch the user cannot see | Parent loader fails → `404`; old signed URLs expire within minutes |
| 19 attachments exist, two uploads complete at the same moment | Both lock the parent; the first inserts the 20th; the second counts 20 → `409 ATTACHMENT_LIMIT` |
| Remove an attachment from an issued invoice | `409 PARENT_LOCKED`; the file stays |
| Same `FileId` sent twice for the same parent | Unique `("TenantId", "FileId") WHERE "IsDeleted" = false` makes the second a no-op returning the existing link (`200`) |
| Parent soft-deleted, then restored | Attachments hidden with it and shown again on restore; objects untouched |
| Upload never completed (`Pending`) and attach is called | `404 FILE_NOT_FOUND` until it is `Ready`; the cleanup job removes abandoned uploads |
| Data at 100×: ticket list of 50 rows, 5M attachments | One `GROUP BY` over the 50 ticket ids on index `(TenantId, TicketId) WHERE "IsDeleted" = false`; the attachment list per ticket is keyset-paginated |
| Twice / parallel: delete and replace of the same document at once | Both update the link with `WHERE "IsDeleted" = false AND "SupersededAt" IS NULL`; one wins, the other gets `409 ATTACHMENT_CHANGED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function AttachToTicket(Ctx: TCtx, TicketId: string, FileId: string, DocumentType: TDocumentType | null, Caption: string | null) {
  return InTenant(Ctx.TenantId, async (Tx) => {
    const [Ticket] = await LockTicketForUser(Tx, Ctx, TicketId)
    if (!Ticket) throw new AppError("TICKET_NOT_FOUND", 404)
    if (Ticket.Status === "Closed") throw new AppError("PARENT_LOCKED", 409)
    const [File] = await Tx.select({ Id: Files.Id, SizeBytes: Files.SizeBytes }).from(Files)
      .where(and(eq(Files.TenantId, Ctx.TenantId), eq(Files.Id, FileId), eq(Files.OwnerId, Ctx.UserId), eq(Files.Status, "Ready")))
      .limit(1)
    if (!File) throw new AppError("FILE_NOT_FOUND", 404)
    const [Existing] = await Tx.select({ Id: Attachments.Id, TicketId: Attachments.TicketId }).from(Attachments)
      .where(and(eq(Attachments.TenantId, Ctx.TenantId), eq(Attachments.FileId, FileId), eq(Attachments.IsDeleted, false))).limit(1)
    if (Existing) {
      if (Existing.TicketId === TicketId) return Existing
      throw new AppError("FILE_NOT_FOUND", 404)
    }
    const [Usage] = await Tx.select({ Count: count(), Bytes: sql<string>`COALESCE(SUM(${Files.SizeBytes}), 0)::text` })
      .from(Attachments).innerJoin(Files, eq(Files.Id, Attachments.FileId))
      .where(and(eq(Attachments.TenantId, Ctx.TenantId), eq(Attachments.TicketId, TicketId), eq(Attachments.IsDeleted, false)))
    if (Usage.Count >= 20 || BigInt(Usage.Bytes) + BigInt(File.SizeBytes) > 100n * 1024n * 1024n)
      throw new AppError("ATTACHMENT_LIMIT", 409, { MaxFiles: 20, MaxBytes: 104857600, Current: Usage.Count })
    const [Row] = await Tx.insert(Attachments)
      .values({ TenantId: Ctx.TenantId, TicketId, FileId, DocumentType, Caption, AttachedBy: Ctx.UserId })
      .onConflictDoNothing({ target: [Attachments.TenantId, Attachments.FileId], where: sql`"IsDeleted" = false` })
      .returning({ Id: Attachments.Id, TicketId: Attachments.TicketId })
    if (!Row) throw new AppError("FILE_NOT_FOUND", 404)
    return Row
  })
}
```

`LockTicketForUser` is the ticket screen's loader with `.for("update")`, so the count and insert are serialised per ticket and the scope check is the same one the screen uses. The unique index `("TenantId", "FileId") WHERE "IsDeleted" = false` backs the "one live link per upload" rule, and `onConflictDoNothing` on it turns a parallel attach of the same file to another ticket (a different parent lock) into `404`, not a `23505` → `500`; a file shared on purpose is copied to a new `Files` row pointing at the same object. `Caption` and `DocumentType` were validated by the route schema.

Other stacks: Laravel Media Library and Rails Active Storage provide the link table; keep the tenant column, the uploader check and the parent-based download check on top of them.

## Verify

- [ ] `[M]` Attaching another user's or another tenant's `FileId` returns `404` (test).
- [ ] `[M]` Downloading an attachment re-checks the parent's permission at request time.
- [ ] `[S]` 20 parallel attach calls on a ticket with 19 files produce exactly one new link.
- [ ] `[S]` Attach and remove on a closed ticket return `409 PARENT_LOCKED`.
- [ ] `[A]` Submitting a record with a missing required document returns `409 DOCUMENTS_MISSING` listing it.

## Pitfalls

- **Attach any `FileId` the client sends** → users link and then download others' private uploads → uploader and tenant check.
- **Download authorised by "is logged in" or by the file row alone** → access survives losing the parent → parent loader on every download.
- **Deleting the object when one link is removed** → another record's copy breaks → purge job with reference check.

## Related

`backend/files/uploads.md` · `backend/files/signed-urls-storage.md` · `backend/data/polymorphic-associations.md` · `security/idor-object-access.md` · `backend/data/data-retention.md`
