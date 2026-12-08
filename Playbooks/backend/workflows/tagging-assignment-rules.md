# Tags and auto-assignment rules

- **Situation:** labels on tickets, leads, tasks or orders ("VIP", "مرتجع", "عاجل"), filtering by several tags, duplicate tags spelled differently, admins writing rules like "if the channel is WhatsApp and the subject contains 'refund', tag Billing and assign to the Billing team", rules that fight each other or loop, "the rule assigned it to someone who left".
- **Skip when:** a fixed category column with a short enum is enough; round-robin among reps alone (`domains/crm/leads-pipeline.md` has the atomic next-rep statement, which this file calls).
- **Decision:** the tag model is `backend/data/tags-labels.md` (per-tenant `Tags` unique on `(TenantId, Scope, NameKey)`, one link table per entity such as `TicketTags(TenantId, TagId, TicketId)` with primary key `(TagId, TicketId)`); this file adds the rules: assignment rules are ordered, tenant-defined, declarative condition/action rows over an allow-listed field set, evaluated by one pure function in a single pass in the same transaction as the create or update, with assignments made through the normal guarded assignment and never recursing on rule-made changes. Names, caps and codes are defaults when the project has none, and the owner's or project's existing ones win; the tenant filter on every id, allow-listed fields and validation at the edge are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Free tags on one entity type, manual assignment |
| Standard | Tag management (rename, merge, colour), tag filters, rules on create with tag and assign actions |
| Advanced | Rules on update, round-robin and load-based actions, rule test mode, per-rule hit statistics |

## Rules

### Minimum — always, never cut

- Tag names are trimmed, 1–50 characters, folded with `NameKeyV2` (`domains/egypt/arabic-text-search.md`); creating "عاجِل" when "عاجل" exists returns the existing tag (`200`), never a twin.
- Every tag id, team id and user id in a request or a rule is loaded with the tenant filter; an unknown or foreign id → `400 VALIDATION_FAILED` on save, `404` when it is in the path.
- Adding a tag twice is a no-op (`ON CONFLICT DO NOTHING`); caps as in `backend/data/tags-labels.md`: 20 tag ids per request, 50 tags per record, 500 tags per scope per tenant (`409 TAG_LIMIT` for the count caps).
- Rule conditions name fields from a per-entity allow-list and operators from an enum (`Eq`, `In`, `Contains`, `Gte`, `Lte`); no regular expressions or code from tenants (`Contains` compares `NameKeyV2` of both sides).
- Rule-made changes are written in the same transaction as the triggering change, so a rolled-back create leaves no tags or assignment behind.

### Standard — adds

- `AssignmentRules(TenantId, EntityType, Position, Name, IsActive, Trigger, Conditions jsonb, Actions jsonb, StopProcessing)` validated by a Zod schema on save; at most 200 active rules per entity type; loaded once per tenant and cached, invalidated on change.
- Rules run in `Position` order, once; `StopProcessing` ends the pass. Changes made by rules do not trigger rules again.
- Actions: `AddTags`, `SetPriority`, `AssignTeam`, `AssignUser`, `AssignRoundRobin(TeamId)`; an assignment target that is inactive or not a team member falls through to the team's unassigned queue and notifies the team lead.
- On update, rules never overwrite a manual assignment or remove a tag a person added unless the action says `Override`.
- Each applied rule id is recorded on the record's activity (`backend/workflows/activity-feed.md`), so "why did this land with Mona" has an answer.
- Tag rename keeps the id; merge moves links with `INSERT … SELECT … ON CONFLICT DO NOTHING` then deletes the source tag, in one transaction; rules that name the source tag are rewritten to the target in the same transaction.
- Filter "has all of tags A, B" is `GROUP BY "TicketId" HAVING count(*) = 2` over the entity's link table (`TicketTags`) with the tag ids deduped first; "any of" is `EXISTS … IN` (`backend/api/filters-sorting.md`).

### Advanced — adds

- Test mode: run a rule set against the last 100 records and show what would change, without writing.
- Per-rule hit counters updated by relative increments in a summary table, not on every evaluation.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Tag "VIP " and "vip" created by two admins | One tag (same `NameKey`); the second request returns it with `200` |
| Two requests add the same tag to the same ticket at once | Primary key `(TagId, TicketId)`: one link, both return `200` |
| Rule A adds tag "Billing"; rule B "when tag Billing, set priority High" | Every rule is tested against the record as it arrived, so A's tag does not fire B and nothing re-runs; the admin puts both actions in one rule to chain them |
| Rule assigns to a user who was deactivated | Falls through to the team's unassigned queue; the lead is notified; never assigned to the inactive user |
| Rule saved with `Field: "PasswordHash"`, an operator `Regex`, or a `TeamId` of another tenant | `400 VALIDATION_FAILED` listing each problem; nothing saved |
| Subject "عايز استرجاع الفلوس" and condition `Contains "استرجاع"` with different hamza or tashkeel | Matches: both sides folded with `NameKeyV2` |
| Ticket manually assigned to Ahmed, then edited so an `OnUpdate` rule matches | Assignment unchanged unless the action is `Override` |
| Tag deleted while on 50,000 records | Hard-deleted with its links by the foreign-key cascade (`backend/data/tags-labels.md`), audit row keeps name and count; rules that name it skip it and are flagged for the admin |
| Data at 100×: 3M tickets, filter "has tags VIP and Refund" | Primary key `("TagId", "TicketId")`; the `HAVING` query reads only the two tags' links, then joins tickets with `LIMIT 100`; rules evaluated in memory from the cached set, no query per rule |
| Twice / parallel: the same ticket created twice by a retried webhook | Idempotency on the create (`backend/reliability/idempotency.md`); rules run once inside the single committed create |

## Example — Standard, Bun + Drizzle

```ts
const Condition = z.object({ Field: z.enum(["Channel", "Category", "Priority", "Subject", "CustomerTier"]), Op: z.enum(["Eq", "In", "Contains", "Gte", "Lte"]), Value: z.union([z.string().max(200), z.array(z.string().max(200)).max(50)]) })
const Action = z.discriminatedUnion("Type", [
  z.object({ Type: z.literal("AddTags"), TagIds: z.array(z.string().uuid()).min(1).max(10) }),
  z.object({ Type: z.literal("SetPriority"), Priority: z.enum(["Low", "Normal", "High", "Urgent"]) }),
  z.object({ Type: z.literal("AssignRoundRobin"), TeamId: z.string().uuid() }),
])
export const RuleSchema = z.object({ Name: z.string().trim().min(1).max(100), Match: z.enum(["All", "Any"]), Conditions: z.array(Condition).min(1).max(20), Actions: z.array(Action).min(1).max(10), StopProcessing: z.boolean() })

function Test(C: z.infer<typeof Condition>, Record: Record<string, string>) {
  const Left = Record[C.Field] ?? ""
  const Values = Array.isArray(C.Value) ? C.Value : [C.Value]
  switch (C.Op) {
    case "Eq": return Left === Values[0]
    case "In": return Values.includes(Left)
    case "Contains": return NameKeyV2(Left).includes(NameKeyV2(Values[0] ?? ""))
    case "Gte": return Left >= (Values[0] ?? "")
    case "Lte": return Left <= (Values[0] ?? "")
  }
}

export function EvaluateRules(Rules: TRule[], Record: Record<string, string>) {
  const Planned: z.infer<typeof Action>[] = []
  for (const R of Rules) {
    const Hit = R.Match === "All" ? R.Conditions.every((C) => Test(C, Record)) : R.Conditions.some((C) => Test(C, Record))
    if (!Hit) continue
    Planned.push(...R.Actions)
    if (R.StopProcessing) break
  }
  return Planned
}

export async function AddTicketTags(Tx: TTx, TenantId: string, TicketId: string, TagIds: string[]) {
  if (TagIds.length === 0) return
  const Valid = await Tx.select({ Id: Tags.Id }).from(Tags)
    .where(and(eq(Tags.TenantId, TenantId), eq(Tags.Scope, "Ticket"), inArray(Tags.Id, TagIds))).for("key share")
  if (Valid.length === 0) return
  await Tx.insert(TicketTags).values(Valid.map((T) => ({ TenantId, TagId: T.Id, TicketId })))
    .onConflictDoNothing({ target: [TicketTags.TagId, TicketTags.TicketId] })
}
```

`Gte` and `Lte` apply to fields whose allow-list type is an ordered string (`Priority` mapped to `"1"`–`"4"`, dates as ISO); money fields compare as `bigint` in a typed branch. The create service runs `EvaluateRules` on the validated input, then applies the planned actions with the same transaction, assignment through the leads or tickets claim function, and records the applied rule ids. The 50-tag cap is checked in that transaction against the current count, with the ticket row locked as in `backend/data/tags-labels.md`; `FOR KEY SHARE` on the tags makes a parallel tag delete wait, so no orphan link is written. `AddTicketTags` is the rule path: a tag deleted after the rule was saved is skipped and the rule is flagged for the admin; tags a person adds go through `backend/data/tags-labels.md`, where an unknown id is `404 TAG_NOT_FOUND`.

Other stacks: the same declarative JSON rules; a rules engine library (json-rules-engine) is fine if its operators are limited to the allow-list.

## Verify

- [ ] `[M]` "عاجِل" and "عاجل" resolve to one tag.
- [ ] `[M]` A rule referencing another tenant's team is rejected on save.
- [ ] `[S]` A tag added by one rule does not fire another rule; the pass runs once.
- [ ] `[S]` A rule targeting an inactive user lands the record in the unassigned queue.
- [ ] `[S]` "All of tags A, B" over 3M records uses the `("TagId", "TicketId")` primary key.
- [ ] `[A]` Test mode writes nothing.

## Pitfalls

- **Tags as a `text[]` of names on the record** → renames touch millions of rows and spelling twins multiply → tag rows plus links.
- **Tenant-supplied regex** → catastrophic backtracking blocks the event loop → folded `Contains`.
- **Rules triggered by rule changes** → infinite loops and flapping assignment → one pass.
- **Rules overwrite manual assignments** → agents lose tickets they took → `Override` only when stated.

## Related

`backend/data/tags-labels.md` · `domains/crm/leads-pipeline.md` · `domains/support/helpdesk-tickets.md` · `domains/egypt/arabic-text-search.md` · `backend/api/filters-sorting.md` · `backend/workflows/bulk-operations.md`
