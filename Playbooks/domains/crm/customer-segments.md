# Customer segments

- **Situation:** "customers who spent over 5,000 EGP in the last 90 days", "inactive for 60 days", segments by governorate, tags or plan, dynamic lists for campaigns, "the segment count is wrong", segments with hundreds of thousands of members.
- **Skip when:** a marketing tool (Klaviyo, Mailchimp, HubSpot) owns segmentation and we only push contacts to it.
- **Decision:** a segment is a stored, validated rule tree (JSON) that compiles to one parameterised SQL query from a whitelist of fields and operators; membership is materialised in `SegmentMembers` by a background recalculation that diffs old and new sets, so lists and counts are fast and every campaign reads a stable set. Field names, schedules and codes below are defaults when the project has none; the owner's rules and existing code win. Tenant filter, parameterised SQL and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few fixed filters on the customer list, computed on request, small data |
| Standard | Saved dynamic segments, scheduled recalculation, counts, use in campaigns and exports |
| Advanced | Hundreds of thousands of members, event-driven updates, nested rule groups, entry and exit triggers |

## Rules

### Minimum — always, never cut

- Rules reference fields from a server-side whitelist (`Field → SQL expression, type, allowed operators`); unknown field or operator → `422 SEGMENT_RULE_INVALID`. No raw SQL, column names or expressions from the client (`security/injection.md`).
- Every value is a bound parameter, typed by the field: money in minor units (`backend/data/money.md`), dates as dates, enums checked against their list.
- The compiled query always includes the tenant filter, added by the compiler, not by the rule (`backend/data/multi-tenancy.md`).
- Relative dates ("last 90 days") are evaluated in the tenant zone at calculation time (`backend/data/time-zones.md`) and stored as relative, not frozen to the day the segment was saved.

### Standard — adds

- `Segments(TenantId, Name, Rule jsonb, RuleVersion, Status, LastCalculatedAt, MemberCount)`; `SegmentMembers(TenantId, SegmentId, ContactId, AddedAt)` with primary key `(TenantId, SegmentId, ContactId)`.
- Recalculation is a job (`backend/reliability/background-jobs.md`), one per segment at a time (`pg_try_advisory_xact_lock(hashtext('Segment:' || "Id"))`; a run that cannot take it exits): build the new set into a temp table, then `INSERT` the new members and `DELETE` the ones that left, in one transaction, and update `MemberCount` from the result.
- Recalculate on a schedule (default nightly, in the tenant's night) and when the rule changes; editing a rule bumps `RuleVersion`, and a job that finishes with an older version discards its result.
- Aggregates used by rules (total spend, last order date, order count) come from a maintained `CustomerStats` table updated by order events, not computed per segment from raw orders.
- Rule complexity limits: max depth (default 3), max conditions (default 20), max `IN` list size (default 1,000); above them → `422`.
- A preview endpoint returns a capped count and a sample (first 20) with a statement timeout (default 5 s); timeout → `422 SEGMENT_TOO_EXPENSIVE` with a hint.
- Deleted, merged or anonymised contacts leave every segment on the next recalculation, and campaigns re-check them at send time (`domains/crm/email-campaigns.md`).
- A segment used by an active campaign or automation cannot be deleted; `409 SEGMENT_IN_USE` with the users of it.

### Advanced — adds

- Event-driven membership: order or profile events re-evaluate the rule for that one contact, the nightly job remains the safety net.
- Entry and exit events (`SegmentMembershipChanges`) for automations, written from the diff.
- Very large segments materialised in batches by `ContactId` ranges to keep transactions short.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Rule `{ "Field": "Email; DROP TABLE", "Op": "eq" }` | `422 SEGMENT_RULE_INVALID`; nothing reaches SQL |
| "Spent over 5000" entered as `"5,000.50"` | Normalised to `500050` minor units at the edge; float input refused |
| "Last 90 days" segment saved in March, read in June | Evaluated against June's date in the tenant zone |
| Rule edited while a recalculation is running | Running job's result is discarded by the `RuleVersion` check; a new job runs with the new rule |
| Contact with no orders and a rule "spent < 1000" | Counts as 0 spent and is included; null stats are treated as 0 per the field definition |
| Contact merged into another during recalculation | The survivor is evaluated on its own data; the loser leaves |
| Segment rule references a custom field that was deleted | Segment marked `invalid`, recalculation stops, owner notified; members stay as last calculated and are not used for sends |
| Data at 100×: 2M contacts, segment matches 800k | Recalculation diffs with set SQL in batches of 50k `ContactId`s against the `(SegmentId, ContactId)` primary key; rules read `CustomerStats` by its `ContactId` key, never raw orders; the API pages members with keyset, 100 per page; the count is the stored `MemberCount` |
| User opens, previews or recalculates a segment id from another tenant | `404 SEGMENT_NOT_FOUND`; segments and members are loaded with `TenantId` in the `WHERE` |
| Twice / parallel: two "recalculate now" clicks, or the schedule fires during a manual run | The second run fails to take the segment's advisory lock and exits; the second request returns the running job's status |

## Example — Standard, Bun + Hono + Drizzle

```ts
const SEGMENT_FIELDS = {
  TotalSpentMinor: { Sql: sql`COALESCE(S."TotalSpentMinor", 0)`, Type: "money", Ops: ["gt", "gte", "lt", "lte"] },
  LastOrderAt: { Sql: sql`S."LastOrderAt"`, Type: "relativeDays", Ops: ["withinDays", "olderThanDays"] },
  Governorate: { Sql: sql`C."Governorate"`, Type: "enum", Ops: ["eq", "in"] },
} as const

const OPS = { gt: sql`>`, gte: sql`>=`, lt: sql`<`, lte: sql`<=`, eq: sql`=` } as const

export function CompileRule(Node: TRuleNode, Depth = 0): SQL {
  if (Depth > 3) throw new AppError("SEGMENT_RULE_INVALID", 422)
  if ("All" in Node || "Any" in Node) {
    const Parts = ("All" in Node ? Node.All : Node.Any).map((N) => CompileRule(N, Depth + 1))
    return sql`(${sql.join(Parts, "All" in Node ? sql` AND ` : sql` OR `)})`
  }
  const Def = SEGMENT_FIELDS[Node.Field as keyof typeof SEGMENT_FIELDS]
  if (!Def || !(Def.Ops as readonly string[]).includes(Node.Op)) throw new AppError("SEGMENT_RULE_INVALID", 422)
  if (Node.Op === "withinDays") return sql`${Def.Sql} >= now() - make_interval(days => ${Number(Node.Value)})`
  if (Node.Op === "olderThanDays") return sql`${Def.Sql} < now() - make_interval(days => ${Number(Node.Value)})`
  if (Node.Op === "in") return inArray(Def.Sql, Node.Value as string[])
  return sql`${Def.Sql} ${OPS[Node.Op as keyof typeof OPS]} ${Node.Value}`
}

export const SegmentQuery = (TenantId: string, Rule: TRuleNode) => sql`
  SELECT C."Id" FROM "Contacts" C LEFT JOIN "CustomerStats" S ON S."ContactId" = C."Id"
  WHERE C."TenantId" = ${TenantId} AND NOT C."IsDeleted" AND ${CompileRule(Rule)}`
```

The rule tree is parsed with a Zod schema first; `Value` is already typed and range-checked when it reaches the compiler.

## Verify

- [ ] `[M]` A rule with an unknown field or a SQL fragment returns 422; the compiled query always contains the tenant filter.
- [ ] `[S]` Two recalculations of an unchanged segment produce no inserts or deletes.
- [ ] `[S]` Editing the rule mid-run leaves members matching the new rule, not the old.
- [ ] `[A]` A single order event moves one contact into the segment within a minute and emits one entry event.

## Pitfalls

- **Building SQL strings from the rule** → injection and cross-tenant reads → whitelist compiler with bound values.
- **Computing segments live on every campaign send** → slow sends and a moving audience → materialised members plus snapshot.
- **Aggregating raw orders inside every rule** → minutes per segment at scale → `CustomerStats`.

## Related

`domains/crm/email-campaigns.md` · `backend/data/search.md` · `quality/performance/query-performance.md` · `backend/reliability/background-jobs.md` · `security/injection.md`
