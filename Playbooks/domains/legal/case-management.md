# Law firm matters and case files

- **Situation:** a law firm or legal department (مكتب محاماة / ادارة قانونية) opens matters for clients, tracks court cases by number, year, court and circuit (رقم الدعوى لسنة ... الدائرة), keeps pleadings and evidence, powers of attorney (التوكيلات), conflict-of-interest checks, "a trainee lawyer can read every file in the office", "we accepted a client against an existing client", a lawyer leaves the firm.
- **Skip when:** only a calendar of hearings with no documents or clients (`domains/legal/court-sessions-deadlines.md` alone). Hearings and deadlines: that file; client money: `domains/legal/client-trust-accounts.md`; fees and invoices: `domains/legal/legal-billing.md`.
- **Decision:** a matter is the unit of access: every document, note, hearing and amount hangs off a `Matters` row and is readable only by its `MatterMembers` (plus partners with `Matters.ReadAll` unless an ethical wall excludes them), through one SQL predicate used by every read, search and count; documents are privileged, served by short signed URLs after that check, and every open is logged; no matter leaves `Intake` without a recorded conflict check cleared by a partner. Roles, statuses and codes are defaults when the project has none; per-matter access, the access log and the conflict check are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A sole practitioner with an assistant: matters, cases, documents, one access rule |
| Standard | A firm with partners, associates and trainees: matter teams, conflict checks, access log, client portal |
| Advanced | Large firm or corporate legal department: ethical walls, document retention holds, access-log review |

Privileged legal files start at Standard as soon as more than one lawyer uses the system.

## Rules

### Minimum — always, never cut

- `Matters(Id, TenantId, Number, ClientId, Title, PracticeArea, Status: Intake | Open | Suspended | Closed, ResponsibleLawyerId, OpenedOn, ClosedOn, Version)`; numbers from `NextNumber(Tx, TenantId, "Matter", Year)` with the Cairo year.
- `MatterMembers(TenantId, MatterId, UserId, Role, AddedBy, AddedAt, RemovedAt null)` with partial unique `(TenantId, MatterId, UserId) WHERE "RemovedAt" IS NULL`; access predicate: active membership, or `Matters.ReadAll` and no `MatterWalls(TenantId, MatterId, UserId)` row. Anything else → `404 MATTER_NOT_FOUND`, also for ids of another tenant.
- The same predicate wraps lists, global search, counts, exports, the calendar and document search; a search total never counts matters the user cannot open.
- Documents live in private storage (`backend/files/uploads.md`); a download is a signed URL of at most 60 seconds issued after the predicate (`backend/files/signed-urls-storage.md`), and the open writes `MatterAccessLogs(TenantId, MatterId, UserId, Action, EntityId, RequestId, At)` in the same transaction, failing closed.
- `CourtCases(Id, TenantId, MatterId, CourtId, Circuit, CaseNo, CaseYear, Degree: FirstInstance | Appeal | Cassation | Execution | Other, Status)` with unique `(TenantId, CourtId, CaseNo, CaseYear, Degree)`; numbers validated at the edge (case number 1–9 digits, year 1950 to next year).
- Notifications and calendar invites name the matter number and court date only, never the client, opponent or subject; push messages on phones follow the same rule.

### Standard — adds

- Conflict check at intake: search clients, opponents and related parties by `NameKeyV2` (`domains/egypt/arabic-text-search.md`), national ID or commercial-register hash; results and the partner's decision are stored on `ConflictChecks(Id, TenantId, MatterId, Query, Hits jsonb, Decision null: Clear | Waived | Refused, DecidedBy, Reason)`. `Intake → Open` requires a `Clear` or `Waived` decision → else `409 CONFLICT_CHECK_REQUIRED` (`backend/workflows/state-machines.md`).
- Parties: `MatterParties(TenantId, MatterId, PartyId, Role: Client | Opponent | OpponentLawyer | Witness | Expert)`; opponents are searchable for conflicts even after the matter closes.
- Powers of attorney: `PowersOfAttorney(Id, TenantId, ClientId, Number, Letter, Year, NotaryOffice, Scope, IssuedOn, RevokedOn)` linked to the lawyers they name; acting in a court case shows a warning when no unrevoked power covers the lawyer and the client.
- Documents carry versions (`backend/files/document-versions.md`) and a `SharedWithClient` flag; the client portal lists only those, for the client's own matters.
- Removing a member sets `RemovedAt`; access ends on the next request; URLs already issued expire within 60 seconds.
- Closing requires no open deadline, a zero trust balance (`client-trust-accounts.md`) and no unbilled time, else `409 MATTER_NOT_CLOSABLE` naming what is left; retention after closing per the lawyer's rule (`backend/data/data-retention.md`).

### Advanced — adds

- Ethical walls managed by the risk partner, audited; walled users do not see the matter in any list or search.
- Legal hold on a matter blocks deletion of its documents whatever the retention class.
- Weekly access-log review: users opening matters they are not members of through `ReadAll`, or many matters of one client.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Trainee not on the matter opens `/matters/:Id` or its document | `404 MATTER_NOT_FOUND`; no URL issued |
| Partner with `Matters.ReadAll` behind an ethical wall searches the opponent's name | The walled matter is absent from results and counts |
| New client's name matches an opponent in an open matter | Conflict check stores the hit; `Intake → Open` → `409 CONFLICT_CHECK_REQUIRED` until a partner records `Waived` with a reason, or refuses |
| Same court case number entered for two matters | Unique `(TenantId, CourtId, CaseNo, CaseYear, Degree)` → `409 COURT_CASE_EXISTS` with the matter number if the user may see it, otherwise no details |
| Associate removed from the matter while viewing a PDF | Next request `404`; the open URL expires within 60 seconds |
| Access-log insert fails | Document not served; `500` with `RequestId`; alert |
| Lawyer files on behalf of a client whose power of attorney was revoked | Warning shown and recorded with the filing; the matter's responsible lawyer is notified |
| Attacker inside the firm scripts document ids | Each id goes through the predicate: `404` for every non-member id; rate alert past 100 misses an hour |
| Data at 100×: 300k matters, 6M documents, firm-wide search | Predicate as `EXISTS` on `MatterMembers (TenantId, UserId, MatterId) WHERE "RemovedAt" IS NULL`; full-text index on document titles and extracted text (`backend/data/full-text-search-postgres.md`) filtered by the user's matter ids first; 50 results per page |
| Twice / parallel: two partners decide the same conflict check | Guarded update `WHERE "Decision" IS NULL`: one decision, the other `409 ALREADY_DECIDED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const CanAccessMatter = (Ctx: TCtx, MatterIdCol: typeof Matters.Id) => or(
  sql`EXISTS (SELECT 1 FROM "MatterMembers" M WHERE M."TenantId" = ${Ctx.TenantId} AND M."MatterId" = ${MatterIdCol} AND M."UserId" = ${Ctx.UserId} AND M."RemovedAt" IS NULL)`,
  Ctx.Can("Matters.ReadAll") ? sql`NOT EXISTS (SELECT 1 FROM "MatterWalls" W WHERE W."TenantId" = ${Ctx.TenantId} AND W."MatterId" = ${MatterIdCol} AND W."UserId" = ${Ctx.UserId})` : undefined,
)

export async function DocumentLink(Ctx: TCtx, DocumentId: string) {
  return db.transaction(async (Tx) => {
    const [Doc] = await Tx.select({ Id: MatterDocuments.Id, MatterId: MatterDocuments.MatterId, StorageKey: MatterDocuments.StorageKey })
      .from(MatterDocuments)
      .innerJoin(Matters, and(eq(Matters.TenantId, MatterDocuments.TenantId), eq(Matters.Id, MatterDocuments.MatterId)))
      .where(and(eq(MatterDocuments.TenantId, Ctx.TenantId), eq(MatterDocuments.Id, DocumentId), CanAccessMatter(Ctx, Matters.Id)))
    if (!Doc) throw new AppError("DOCUMENT_NOT_FOUND", 404)
    await Tx.insert(MatterAccessLogs).values({ TenantId: Ctx.TenantId, MatterId: Doc.MatterId, UserId: Ctx.UserId, Action: "DocumentOpen", EntityId: Doc.Id, RequestId: Ctx.RequestId })
    return { Url: await SignedGetUrl(Doc.StorageKey, 60) }
  })
}
```

The signed URL is generated after the log insert but inside the transaction, from local key material with no network call; if the commit fails the URL is never returned. `MatterAccessLogs` is insert-and-select only for the app role.

Other stacks: the same predicate as a query scope in Laravel or Prisma middleware; RLS can hold the tenant but the member rule stays in the predicate.

## Verify

- [ ] `[M]` A non-member gets 404 on the matter, its documents, its hearings and its search hits; a count endpoint excludes it.
- [ ] `[M]` Every document open writes one access-log row; with inserts blocked, no URL is returned.
- [ ] `[S]` A matter cannot open without a cleared or waived conflict check.
- [ ] `[S]` Removing a member blocks the next request.
- [ ] `[A]` A walled partner sees the matter nowhere in the UI or API.

## Pitfalls

- **Role-based access only ("lawyers see matters")** → every lawyer reads every client's file → per-matter membership.
- **Search that filters after counting** → result totals leak confidential matters → the predicate inside the count.
- **Permanent public links to documents** → privileged files forwarded outside the firm → 60-second signed URLs after the check.
- **Conflict check as a checkbox** → no record of what was searched → stored query, hits and partner decision.

## Related

`domains/legal/court-sessions-deadlines.md` · `domains/legal/client-trust-accounts.md` · `domains/legal/legal-billing.md` · `backend/auth/scoped-access.md` · `security/idor-object-access.md` · `backend/files/signed-urls-storage.md` · `backend/data/audit-log.md`
