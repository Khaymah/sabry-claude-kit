# Contact deduplication and merge

- **Situation:** the same customer exists twice ("نفس العميل متسجل مرتين"), matching on phone, email or name, "merge contacts", duplicates from imports, forms and WhatsApp, a possible-duplicates list.
- **Skip when:** contacts are owned by an external CRM that dedupes them, or every contact is a signed-in user (one account = one person).
- **Decision:** match on normalised keys (E.164 phone, lower-cased email) stored in their own indexed columns; exact key matches block or link at create time, fuzzy name matches only suggest; a merge keeps one survivor, re-points every child row to it in one transaction, and keeps the loser as a soft-deleted row with `MergedIntoId`, so history and old links still resolve. Field names and codes below are defaults when the project has none; the owner's matching rules and existing code win. Tenant filter, atomic writes and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Contacts created by staff, few hundred rows: normalised keys and a duplicate warning on create |
| Standard | Imports, web forms and integrations create contacts: unique keys per tenant, merge with history, possible-duplicates queue |
| Advanced | Hundreds of thousands of contacts, fuzzy matching on Arabic names, automatic merge rules, unmerge |

## Rules

### Minimum — always, never cut

- Store `PhoneE164` and `EmailNormalized` next to the raw values; normalise at the edge (phones with `NormalizePhone` from `domains/egypt/phone-numbers.md`, email lower-cased and trimmed). Unparseable phone → `400 VALIDATION_FAILED` with `{ Field: "Phone", Code: "invalid_format" }`.
- Matching keys are compared only within the tenant (`backend/data/multi-tenancy.md`); a contact in another tenant is never a duplicate and never revealed.
- Create checks for an exact match on phone or email and returns it (`409 CONTACT_EXISTS` with the existing id, or link to it, per the project's flow), never silently creates a second row.
- A name alone is never enough to block or auto-merge; two "Mohamed Ahmed" rows are different people until a key matches or a person confirms.

### Standard — adds

- Partial unique indexes `(TenantId, PhoneE164) WHERE NOT "IsDeleted" AND NOT "PhoneIsShared"` and `(TenantId, EmailNormalized) WHERE NOT "IsDeleted"`; the index, not a prior `SELECT`, stops parallel creates (`backend/data/concurrency.md`). Plain indexes `(TenantId, PhoneE164)` and `(TenantId, EmailNormalized)` cover every row, deleted and shared included, so a consent withdrawal finds every holder of the identifier (`domains/crm/consent-unsubscribes.md`).
- Several phones or emails per contact live in `ContactIdentifiers(TenantId, ContactId, Kind, Value)` with the unique index on `(TenantId, Kind, Value)`, so a second phone also blocks duplicates.
- Merge = `MergeContacts(SurvivorId, LoserIds, FieldChoices)` with 1 to 20 losers (`400` above) in one transaction: lock all rows by `Id` order, mark losers `IsDeleted` with `MergedIntoId` first (so their phone and email leave the unique indexes), then copy chosen fields to the survivor, move identifiers, and re-point every child table (`Activities`, `Leads`, `Deals`, `Tasks`, `Orders`, `Notes`, `Attachments`) with `UPDATE … SET "ContactId" = Survivor WHERE "ContactId" IN (Losers)`.
- Every table with a `ContactId` is in one list used by merge; a test fails when a new table references contacts and is not in it.
- The merge writes an audit row with both ids and the before values of changed fields (`backend/data/audit-log.md`).
- `GET /contacts/:id` of a merged loser answers with the survivor (`301`-style redirect field or the survivor's data), so old links and integrations keep working; chains are followed to the end.
- Possible duplicates are computed by a job (shared key, or trigram name similarity above a threshold plus same city) into `DuplicateCandidates`, reviewed by a person; dismissing a pair stores it so it is not suggested again.
- Imports use the same normalisation and match on the keys: matched rows update, others create (`backend/files/import-export.md`).

### Advanced — adds

- Arabic name normalisation for fuzzy matching with the one fold function `NameKeyV2` (`domains/egypt/arabic-text-search.md`).
- Automatic merge only for rules the owner approved (same phone and same email); everything else goes to review.
- Unmerge within N days from the stored merge snapshot.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `010 1234 5678`, `+20 10 1234 5678`, `٠١٠١٢٣٤٥٦٧٨` | All normalise to `+201012345678` and match the same contact |
| Same email with different case or spaces | Matches; stored raw for display, compared normalised |
| Two contacts share one company phone (switchboard) | The owner may mark a number as shared (`PhoneIsShared`); shared numbers are left out of the unique index and of auto-match |
| Merge A into B while C was already merged into A | C's `MergedIntoId` is updated to B in the same transaction; no chain points to a deleted survivor |
| Merge where both contacts have an open lead in the same pipeline | Both leads move to the survivor and are flagged for review; they are not silently merged |
| Merge a contact with itself, or with one from another tenant | `400 VALIDATION_FAILED` (`Details` on `LoserIds`); another tenant's id is `404` |
| Old rows that violate the new unique index | The migration lists duplicates first; they go to the review queue and the index is created after cleanup, never by dropping rows |
| Data at 100×: 500k contacts, nightly duplicate scan | Candidate job compares only rows sharing a key or a trigram block (GIN trigram index on normalised name), in batches of 1,000; never all pairs. Merge re-points each child table through its `(TenantId, ContactId)` index, and `Contacts (MergedIntoId)` is indexed, so a merge touches only the affected rows |
| Twice / parallel: a web form and an import create the same phone at once | One insert wins on the unique index; the other gets the conflict and links or updates the existing contact |
| Twice / parallel: two agents merge overlapping sets | Rows are locked in `Id` order; the second sees a loser already merged and gets `409 ALREADY_MERGED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function MergeContacts(Tx: TTx, SurvivorId: string, LoserIds: string[], ActorId: string) {
  if (LoserIds.includes(SurvivorId)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "LoserIds", Code: "invalid_value" }])
  if (LoserIds.length === 0 || LoserIds.length > 20) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "LoserIds", Code: LoserIds.length ? "too_big" : "too_small" }])
  const Ids = [...new Set([SurvivorId, ...LoserIds])].sort()
  const Rows = await Tx.select().from(Contacts)
    .where(and(inArray(Contacts.Id, Ids), ForTenant(Contacts))).orderBy(Contacts.Id).for("update")
  if (Rows.length !== Ids.length) throw new AppError("NOT_FOUND", 404)
  if (Rows.some((R) => R.MergedIntoId)) throw new AppError("ALREADY_MERGED", 409)
  for (const Table of CONTACT_CHILD_TABLES) {
    await Tx.update(Table).set({ ContactId: SurvivorId })
      .where(and(inArray(Table.ContactId, LoserIds), ForTenant(Table)))
  }
  await Tx.update(Contacts).set({ MergedIntoId: SurvivorId })
    .where(and(inArray(Contacts.MergedIntoId, LoserIds), ForTenant(Contacts)))
  await Tx.update(Contacts).set({ IsDeleted: true, DeletedAt: new Date(), DeletedBy: ActorId, MergedIntoId: SurvivorId })
    .where(and(inArray(Contacts.Id, LoserIds), ForTenant(Contacts)))
  await WriteAudit(Tx, { Action: "contact.merge", EntityId: SurvivorId, Before: Rows, ActorId })
}
```

`CONTACT_CHILD_TABLES` includes `ContactIdentifiers`; identifiers that would collide are removed from the loser first.

## Verify

- [ ] `[M]` The three phone formats in the first edge case create one contact, not three.
- [ ] `[S]` 10 parallel creates with the same phone produce one contact.
- [ ] `[S]` After a merge, every child table has zero rows pointing at the loser; the loser's URL shows the survivor.
- [ ] `[S]` A schema test lists every `ContactId` foreign key and fails if one is missing from `CONTACT_CHILD_TABLES`.
- [ ] `[A]` Unmerge within the window restores the loser and its child rows.

## Pitfalls

- **Hard-deleting the loser** → broken links, lost history, integrations 404 → soft delete with `MergedIntoId`.
- **Re-pointing only activities and leads** → orphaned orders and attachments → one list of child tables, tested.
- **Auto-merge on name** → two customers' histories fused → keys or human review.

## Related

`domains/crm/activities-timeline.md` · `backend/data/search.md` · `backend/data/soft-delete.md` · `backend/files/import-export.md` · `domains/messaging/sms.md`
