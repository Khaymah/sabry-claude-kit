# Activity feed

- **Situation:** "Ahmed moved 'Fix login' to Done", a project or workspace feed, the activity tab on a record, "what happened since I was last here", an unread dot, "I left the project but still see its activity", a feed that is slow or full of noise after a bulk edit.
- **Skip when:** compliance history of who changed which field (`backend/data/audit-log.md`), or activities people log by hand on a contact or deal (`domains/crm/activities-timeline.md`). Pushing the update live: `backend/api/realtime-sse.md`.
- **Decision:** the service that makes a change writes one `ActivityEvents` row in the same transaction (`Verb`, actor, entity, `ScopeId` = the container that grants access, a small display snapshot); feeds are read on demand, keyset-paged by a monotonic `bigint` id, and filtered in SQL to the scopes the viewer can see now; unread is one cursor per user, not a row per event. Verbs, windows and caps are defaults when the project has none, and the owner's or project's existing ones win; tenant filter, access checked at read time and validation at the edge are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Activity tab on one record type |
| Standard | Feeds per project or workspace, unread cursor, grouping of rapid edits, retention |
| Advanced | Personal "following" feeds across many scopes, digests, millions of events per tenant |

## Rules

### Minimum — always, never cut

- Events are written by the service in the business transaction, never derived by reading the audit log or diffing tables later.
- Access is checked when the feed is read: an event shows only if the viewer can currently see its scope (membership join in the query), so leaving a project hides its activity.
- An event never copies a value the viewer may not see: "updated the salary", not the amounts; values appear only for fields the read schema exposes to that viewer.
- Feed endpoints are keyset-paged (`Before` id, `Limit` 1–100, default 50, `backend/api/pagination.md`); ids go to clients as strings.

### Standard — adds

- `ActivityEvents(Id bigint identity, TenantId, ScopeType, ScopeId, EntityType, EntityId, Verb, ActorId, ActorType, Data jsonb, CreatedAt)`; `Data` holds at most 2 KB of display snapshot (entity title, from/to status), so a deleted record still reads "deleted task 'Fix login'".
- Names of actors and live entities are resolved at read time in one batched query (`backend/api/related-resources.md`); the snapshot is the fallback for deleted ones.
- Rapid repeats are grouped at read time: same actor, entity and verb within 10 minutes show as one line with a count.
- A bulk operation writes one event with the count and the filter (`backend/workflows/bulk-operations.md`), not one per row.
- System changes (`ActorType = 'System'`: expiry jobs, imports) are their own verbs and hidden by a default filter.
- Unread: `FeedCursors(TenantId, UserId, FeedKey, LastSeenId)` set with `GREATEST`; the badge counts up to 100 (`LIMIT 100` subquery) and shows "99+".
- Retention from `SystemSettings` (default 180 days), purged by a scheduled job in chunks; the audit log keeps the legal history.

### Advanced — adds

- "Following" feeds across hundreds of scopes read each scope's newest rows with `LATERAL … LIMIT` and merge; scopes per query capped (default 500).
- Daily digest email of unseen activity per user (`backend/workflows/scheduled-jobs.md`).
- Monthly partitions on `CreatedAt` when the table passes a few hundred million rows.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Viewer removed from project P yesterday | P's events vanish from all their feeds at once; nothing cached per user keeps them |
| Task deleted after 30 events about it | Events stay, shown with the snapshot title and no link; the record tab is gone with the task |
| Private task inside a public project | Its events carry the task as `ScopeType = 'Task'`: they appear in the task's own tab for its members and never in the project feed |
| Ahmed edits the same task 20 times in 5 minutes | One line "Ahmed updated 'Fix login' (20)" from read-time grouping; 20 rows stored |
| Bulk archive of 10,000 tasks | One event "archived 10,000 tasks" with the filter summary |
| Salary field changed on an employee record | Event "updated salary" with no values; HR viewers open the record for the numbers |
| `ScopeId` of another tenant in `/projects/:Id/activity` | `404 PROJECT_NOT_FOUND`; no events returned |
| `Before=abc`, `Limit=100000` | `400 VALIDATION_FAILED` |
| Data at 100×: 80M events, a user in 300 projects opens "All activity" | Per scope `LATERAL (… ORDER BY "Id" DESC LIMIT 50)` on index `("TenantId", "ScopeId", "Id" DESC)`, merged and cut to 50: 300 short index scans, no sort of millions |
| Twice / parallel: a request retried after a timeout | The event is in the business transaction: a retried no-op change writes no second event; an idempotent replay (`backend/reliability/idempotency.md`) returns the stored response without writing |

## Example — Standard, Bun + Drizzle

```ts
export const WriteActivity = (Tx: TTx, E: { TenantId: string; ScopeType: string; ScopeId: string; EntityType: string; EntityId: string; Verb: string; ActorId: string | null; Data: Record<string, string | number> }) =>
  Tx.insert(ActivityEvents).values({ ...E, ActorType: E.ActorId ? "User" : "System" })

const FeedQuery = z.object({ Before: z.string().regex(/^\d{1,18}$/).optional(), Limit: z.coerce.number().int().min(1).max(100).default(50) })

export async function MyActivityFeed(Ctx: TCtx, Input: unknown) {
  const { Before, Limit } = FeedQuery.parse(Input)
  return Db.execute<{ Id: string; ScopeId: string; EntityType: string; EntityId: string; Verb: string; ActorId: string | null; Data: unknown; CreatedAt: string }>(sql`
    SELECT A.* FROM "ProjectMembers" M
    CROSS JOIN LATERAL (
      SELECT E."Id"::text AS "Id", E."ScopeId", E."EntityType", E."EntityId", E."Verb", E."ActorId", E."Data", E."CreatedAt"
      FROM "ActivityEvents" E
      WHERE E."TenantId" = M."TenantId" AND E."ScopeType" = 'Project' AND E."ScopeId" = M."ProjectId"
        AND (${Before ?? null}::bigint IS NULL OR E."Id" < ${Before ?? null}::bigint)
      ORDER BY E."Id" DESC
      LIMIT ${Limit}
    ) A
    WHERE M."TenantId" = ${Ctx.TenantId} AND M."UserId" = ${Ctx.UserId} AND M."IsActive" = true
    ORDER BY A."Id"::bigint DESC
    LIMIT ${Limit}`)
}

export const MarkSeen = (Ctx: TCtx, FeedKey: string, LastId: bigint) =>
  Db.insert(FeedCursors).values({ TenantId: Ctx.TenantId, UserId: Ctx.UserId, FeedKey, LastSeenId: LastId })
    .onConflictDoUpdate({ target: [FeedCursors.TenantId, FeedCursors.UserId, FeedCursors.FeedKey], set: { LastSeenId: sql`GREATEST(${FeedCursors.LastSeenId}, excluded."LastSeenId")` } })
```

Callers write the event next to the change (`await WriteActivity(Tx, { …, Verb: "Task.StatusChanged", Data: { Title, From, To } })`) and publish the SSE hint in the same transaction (`PublishChange`). Grouping of repeats and name resolution run on the returned page only. `FeedKey` is validated against a fixed pattern (`All`, `Project:<uuid>`), and a project feed loads the project with the tenant and membership filter first, so a foreign id is `404`.

Other stacks: the same table and query in any SQL client; managed feed services (Stream) only when fan-out to millions of followers is the product.

## Verify

- [ ] `[M]` A user removed from a project no longer sees its events in any feed.
- [ ] `[M]` No event `Data` contains a field hidden from the viewer's role (`grep` the verbs that touch salary, cost, national id).
- [ ] `[S]` 20 edits in 5 minutes render as one grouped line; 10,000-row bulk archive writes one event.
- [ ] `[S]` Marking seen with an older id does not lower the cursor.
- [ ] `[A]` The "All activity" query plan for 300 projects uses the `("TenantId", "ScopeId", "Id")` index per scope.

## Pitfalls

- **Feed built from the audit log** → wrong audience, secret values, slow scans → own events written by the service.
- **Fan-out on write to every member's inbox** → membership changes leave stale rows and bulk edits explode → read-time filtering by scope.
- **Read receipts per event per user** → billions of rows → one cursor per feed.
- **Offset pagination on a growing feed** → duplicates and gaps while new events arrive → keyset on `Id`.

## Related

`backend/data/audit-log.md` · `domains/crm/activities-timeline.md` · `backend/api/realtime-sse.md` · `backend/api/pagination.md` · `backend/workflows/comments-mentions.md`
