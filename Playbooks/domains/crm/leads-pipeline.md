# Leads pipeline and assignment

- **Situation:** leads, deals or opportunities moving through stages ("new → contacted → qualified → won/lost"), a kanban board, "وزع الليدز على السيلز بالدور", round-robin, reassigning a rep's leads, "how long did it stay in this stage", conversion reports.
- **Skip when:** an external CRM (HubSpot, Zoho, Odoo) owns the pipeline and we only sync from it. Then store its ids and stages as received.
- **Decision:** a lead's current stage and owner are columns changed only by one transition function that writes a `LeadStageHistory` row in the same transaction; round-robin assignment takes the next rep with one atomic statement on a per-team cursor, never a JS counter. Stage names, statuses and codes below are defaults when the project has none; the owner's stages and the project's code win. Tenant filter, atomic read-check-write and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One team, a handful of reps, manual assignment, a fixed list of stages |
| Standard | Round-robin or rule-based assignment, stage history and time-in-stage reports, reassignment |
| Advanced | Several pipelines per tenant, weighted or capacity-based assignment, SLA on first response, thousands of leads a day from ads |

## Rules

### Minimum — always, never cut

- `Leads` carries `TenantId`, `PipelineId`, `StageId`, `OwnerId`, `Status` (`open`, `won`, `lost`) and `Version`. Every query filters by tenant (`backend/data/multi-tenancy.md`).
- Stages are rows (`PipelineStages`: `Name`, `Position`, `Kind` = `open`/`won`/`lost`), not a hard-coded enum, so a tenant can rename or add stages without a migration.
- Stage change goes through `MoveLead(LeadId, ToStageId, ExpectedVersion)`: `UPDATE … WHERE "Id" = $1 AND "Version" = $2 RETURNING`; no row → `409 EDIT_CONFLICT` with the current lead (`backend/data/concurrency.md`).
- The target stage must belong to the lead's pipeline and tenant; another pipeline's stage → `422 STAGE_NOT_IN_PIPELINE`, another tenant's → `404`.
- Moving to a `lost` stage requires a `LostReason` from a tenant list; moving to `won` requires the fields the owner named (default: `AmountMinor`, `Currency`) per `backend/data/money.md`.
- The owner must be an active member of the tenant with the sales role; assigning to a disabled user → `422 OWNER_INACTIVE`.

### Standard — adds

- Every stage or owner change inserts `LeadStageHistory(LeadId, FromStageId, ToStageId, FromOwnerId, ToOwnerId, ChangedBy, ChangedAt)` in the same transaction. Time-in-stage is computed from consecutive history rows, never from `UpdatedAt`.
- Round-robin: lock the team row (`SELECT … FROM "Teams" … FOR UPDATE`), then pick the eligible member with the oldest `TeamMembers.LastAssignedAt` and set it to `clock_timestamp()` in one statement, so assignments for one team are serialised and two leads arriving together go to two reps. `SKIP LOCKED` on member rows is wrong here: with every member locked by parallel assignments it returns no rep and the lead falls to the unassigned queue.
- Eligible = active, in the team, not on leave (`Availability` row for today in the tenant zone, `backend/data/time-zones.md`), under the open-lead cap if one is set.
- No eligible rep → the lead stays unassigned in a visible queue and a manager is notified; never assigned to a random or disabled user.
- Reassigning a rep's leads in bulk (rep left, rep on leave) is a background job in batches (`backend/data/batch-edits.md`), each lead with its own history row; open tasks and follow-ups move with the lead.
- Reopening a `won` or `lost` lead is an explicit action with a reason, writing history; it is never a plain drag back on the board.
- Board columns and counts are queries on `(TenantId, PipelineId, StageId, Status)` with keyset pagination per column (`backend/api/pagination.md`), not one query that loads every lead.

### Advanced — adds

- Assignment rules evaluated in order (source, governorate, product, language) before round-robin; weights per rep.
- First-response SLA: a job flags leads with no activity within N minutes and escalates or reassigns.
- Deleting a stage that has leads requires a target stage; leads move in a job with history rows.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two reps drag the same lead to different stages at once | The first wins; the second gets `409 EDIT_CONFLICT` with the current stage and owner |
| Lead moved to `won` without an amount | `422` naming the missing field; stage unchanged |
| Lead moved to a stage of another pipeline (id from a stale board) | `422 STAGE_NOT_IN_PIPELINE`; another tenant's stage id is `404` |
| Rep is disabled while owning 300 open leads | They stay assigned and visible as "owner inactive" until the reassignment job moves them; new leads skip that rep |
| Every rep in the team is on leave today | Lead lands unassigned, manager notified; nothing is assigned to an on-leave rep |
| "Today" for leave and SLA at 23:30 Cairo | Day boundaries use the tenant zone (`Africa/Cairo`), not UTC, so a rep is not assigned leads on their day off |
| Lead skips stages (new → won directly) | Allowed unless the tenant requires sequence; history records one row with the real from and to |
| Old leads imported with no history rows | Time-in-stage reports treat `CreatedAt` as entry into the current stage and mark them "imported", never crash or show negative durations |
| Data at 100×: 2,000 leads per minute from an ad campaign | Assignment is one indexed statement per lead; board counts use `(TenantId, PipelineId, StageId)` indexes; history table indexed by `(LeadId, ChangedAt)` |
| Twice / parallel: two leads arrive in the same millisecond for one team | The team row lock serialises them, so they go to two different reps; the same lead posted twice by the ad webhook (signature verified first, else `401`) is deduped by `(TenantId, Source, ExternalId)` unique |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function MoveLead(Tx: TTx, LeadId: string, ToStageId: string, ExpectedVersion: number, ActorId: string) {
  const [Stage] = await Tx.select().from(PipelineStages)
    .where(and(eq(PipelineStages.Id, ToStageId), ForTenant(PipelineStages)))
  if (!Stage) throw new AppError("NOT_FOUND", 404)
  const [Before] = await Tx.select().from(Leads).where(and(eq(Leads.Id, LeadId), ForTenant(Leads)))
  if (!Before) throw new AppError("NOT_FOUND", 404)
  if (Before.PipelineId !== Stage.PipelineId) throw new AppError("STAGE_NOT_IN_PIPELINE", 422)
  const [After] = await Tx.update(Leads)
    .set({ StageId: ToStageId, Status: Stage.Kind, Version: sql`${Leads.Version} + 1` })
    .where(and(eq(Leads.Id, LeadId), ForTenant(Leads), eq(Leads.Version, ExpectedVersion)))
    .returning()
  if (!After) {
    const [Current] = await Tx.select().from(Leads).where(and(eq(Leads.Id, LeadId), ForTenant(Leads)))
    throw new AppError("EDIT_CONFLICT", 409, { Current })
  }
  await Tx.insert(LeadStageHistory).values({
    TenantId: After.TenantId, LeadId, FromStageId: Before.StageId, ToStageId,
    FromOwnerId: Before.OwnerId, ToOwnerId: After.OwnerId, ChangedBy: ActorId,
  })
  return After
}

export async function NextRep(Tx: TTx, TenantId: string, TeamId: string, Excluded: string[] = [], Cap: number | null = null): Promise<string | null> {
  await Tx.execute(sql`SELECT 1 FROM "Teams" WHERE "Id" = ${TeamId} AND "TenantId" = ${TenantId} FOR UPDATE`)
  const Rows = await Tx.execute<{ UserId: string }>(sql`
    UPDATE "TeamMembers" SET "LastAssignedAt" = clock_timestamp()
    WHERE "Id" = (
      SELECT M."Id" FROM "TeamMembers" M
      WHERE M."TenantId" = ${TenantId} AND M."TeamId" = ${TeamId} AND M."IsActive" AND NOT M."OnLeaveToday"
        AND M."UserId" <> ALL (string_to_array(${Excluded.join(",")}, ',')::uuid[])
        AND (${Cap}::int IS NULL OR (SELECT count(*) FROM "Leads" L WHERE L."TenantId" = M."TenantId" AND L."OwnerId" = M."UserId"
          AND L."Status" = 'open' AND L."FirstContactedAt" IS NULL) < ${Cap}::int)
      ORDER BY M."LastAssignedAt" NULLS FIRST, M."Id"
      LIMIT 1)
    RETURNING "UserId"`)
  return Rows[0]?.UserId ?? null
}
```

`OnLeaveToday` stands for the leave check in the tenant zone; a real project joins its leave table there. `Excluded` skips reps who already had the lead (reassignment) and `Cap` skips reps with that many open uncontacted leads (`domains/crm/lead-assignment.md`); the ids go in as one joined string because Drizzle expands a JS array into a list of parameters. Ran on PostgreSQL 16: with a cap of 2 a rep holding 2 open leads is skipped, and excluding every other rep returns `null`.

## Verify

- [ ] `[M]` Moving a lead with an old `Version` returns 409; moving to another tenant's stage returns 404.
- [ ] `[S]` 50 leads assigned in parallel to a team of 5 reps: each rep gets 10.
- [ ] `[S]` Every stage change has exactly one history row; time-in-stage report matches the history.
- [ ] `[S]` A disabled or on-leave rep never receives a new lead.
- [ ] `[A]` A lead with no activity past the SLA is escalated once, not on every job run.

## Pitfalls

- **Round-robin index in memory or in a settings row read then written** → two servers give the same rep every lead → team row lock plus one update.
- **Time-in-stage from `UpdatedAt`** → any edit resets the clock → history rows.
- **Stages as a Postgres enum** → every tenant's rename is a migration → stage rows.

## Related

`domains/crm/activities-timeline.md` · `domains/crm/follow-ups.md` · `domains/crm/sales-targets.md` · `backend/data/concurrency.md` · `backend/data/audit-log.md` · `backend/auth/rbac.md`
