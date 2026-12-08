# Lead assignment and speed-to-lead

- **Situation:** "مين ياخد الليد دي", reps grabbing leads from a shared pool, "two reps called the same customer", automatic distribution by territory, product or capacity, "the lead sat for three hours and nobody called", reassigning a lead when the rep does not call within 15 minutes, a returning customer who should go back to their old rep.
- **Skip when:** stages, history and the basic round-robin statement: `domains/crm/leads-pipeline.md` (this file builds on it). Generic tag and rule engines: `backend/workflows/tagging-assignment-rules.md`. Support tickets: `domains/support/ticket-routing.md`.
- **Decision:** every way a lead gets an owner (pool claim, auto-assignment, rotation, manager reassign) ends in one atomic conditional update on the lead (`… WHERE "OwnerId" IS NULL` or `"OwnerId" = $expected`) that sets `OwnerId`, `AssignedAt` and a stored `ContactDueAt`, so no two reps ever hold the same lead; the first outbound call or WhatsApp by the current owner sets `FirstContactedAt`, and a job rotates leads past `ContactDueAt` to the next eligible rep a bounded number of times before a manager queue. Names, targets and codes are defaults when the project has none; the owner's rules and existing code win. Tenant and scope filter, conditional updates and validation at the edge are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A small team: manual assignment or a shared pool with claim |
| Standard | Ads traffic, auto-assignment by rules then round-robin, response-time target, rotation, sticky owner for returning customers |
| Advanced | Several teams and territories, capacity weights, per-source targets, response-time leaderboards |

## Rules

### Minimum — always, never cut

- `Leads` adds `TeamId`, `AssignedAt`, `ContactDueAt`, `FirstContactedAt`, `RotationCount`, `InManagerQueue` next to the columns of `leads-pipeline.md`.
- Claim from the pool is `UPDATE "Leads" SET "OwnerId" = $me … WHERE "Id" = $1 AND "TenantId" = $t AND "OwnerId" IS NULL AND "Status" = 'open' AND <scope> RETURNING`; no row → re-read: missing or out of scope → `404 NOT_FOUND`, taken → `409 LEAD_ALREADY_ASSIGNED` with the current owner's name.
- A rep sees and claims only leads of teams their scope allows (`domains/crm/territories-teams.md`); another team's or tenant's lead id is `404`, never `403`.
- Manager reassign passes the owner it saw: `WHERE "OwnerId" = $expected`; a changed owner → `409 EDIT_CONFLICT` with the current one. Each owner change writes a `LeadStageHistory` row in the same transaction.
- The new owner must be an active member of the lead's team (`422 OWNER_INACTIVE` otherwise).

### Standard — adds

- Order of choice, evaluated once at creation: returning customer → the contact's current owner if active and in an eligible team (sticky owner); else ordered rules (source, form, product, governorate) pick the team; then `NextRep` round-robin (`leads-pipeline.md`) among members who are active, not on leave today in the tenant zone and under the cap.
- Cap: at most N open leads with `FirstContactedAt IS NULL` per rep (default 20), counted in the pick query through a partial index; a rep at the cap is skipped, never overloaded.
- `ContactDueAt = AddBusinessMinutes(Calendar, AssignedAt, Target)` from `backend/workflows/sla-timers.md` (default 15 business minutes, tenant calendar in `Africa/Cairo`, Friday and Saturday off unless the owner says otherwise); a lead at 02:00 is due 15 minutes after opening, not at 02:15.
- First contact = an outbound call attempt logged by telephony or the rep, or an outbound WhatsApp message, by the current owner: `UPDATE … SET "FirstContactedAt" = $at WHERE … AND "OwnerId" = $actor AND "FirstContactedAt" IS NULL`. A note or a stage drag is not contact.
- Rotation job each minute moves overdue leads one per short transaction (lead row `FOR UPDATE SKIP LOCKED`, at most 200 per run), so no transaction ever holds two team locks and two runs cannot deadlock; it picks the next rep excluding earlier owners and moves the lead with `WHERE "OwnerId" = $old AND "FirstContactedAt" IS NULL`; after 2 rotations (default) the lead goes to the team's manager queue (`OwnerId` null, `RotationCount` unchanged) and the manager is notified once.
- The pool list shows the oldest unassigned first, keyset paged; a claim first locks the rep's `TeamMembers` rows, then counts their open uncontacted leads: at the cap → `409 LEAD_CAP_REACHED`, so cherry-picking the best leads and sitting on them is impossible.
- Response-time reports use `FirstContactedAt - CreatedAt` in business minutes, per rep and source, from stored columns.

### Advanced — adds

- Weighted round-robin (a senior rep takes 2 for 1) through a per-member `Weight` and a virtual-time column instead of `LastAssignedAt`.
- Per-source targets (a WhatsApp lead 5 minutes, a website form 30) as policy rows.
- Assignment simulation: an admin previews which rep each of the last 100 leads would have reached under a new rule set before saving it.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two reps press "Claim" on the same pool lead | One update returns the row; the other gets `409 LEAD_ALREADY_ASSIGNED` with the winner's name |
| A rep posts the id of a lead in another team or tenant | `404 NOT_FOUND`; the claim `WHERE` carries tenant and scope, nothing changes |
| The rep calls at the same second the rotation job moves the lead | Both updates are conditional on the locked lead row: if the job wins, the call activity is kept but `FirstContactedAt` stays null for the new owner; if the call wins, the job skips the locked row and its next run finds `FirstContactedAt` set, so the lead stays |
| Returning customer whose old owner has left | Sticky rule skipped; normal rules and round-robin choose; the old owner is shown in history |
| Lead from a Facebook ad at 01:30 Friday (or 23:00 Thursday), calendar Sun–Thu 09:00–17:00 | `ContactDueAt` = Sunday 09:15 Cairo; no rotation over the weekend. At 01:30 Thursday it is due Thursday 09:15 |
| A rep with 20 uncontacted leads claims a 21st, or presses two claims at once at 19 | `409 LEAD_CAP_REACHED`; the lock on the rep's member rows serialises the two claims, so the second sees 20 |
| Every rep is at the cap or on leave | Lead stays unassigned in the pool and the manager is notified once; never assigned to an ineligible rep |
| Lead rotated twice and still not contacted | Moves to the manager queue with `RotationCount = 2`; the job does not rotate it again |
| Old leads imported with an owner but no `AssignedAt` | Migration sets `AssignedAt = CreatedAt` and leaves `ContactDueAt` null, so the job never rotates historic leads |
| Data at 100×: 2,000 leads a minute, 300 reps | Per lead one team-row lock and two indexed statements; the cap count reads partial index `("TenantId", "OwnerId") WHERE "Status" = 'open' AND "FirstContactedAt" IS NULL`; the job reads `("ContactDueAt") WHERE "FirstContactedAt" IS NULL AND "Status" = 'open'` |
| Twice / parallel: the rotation job runs on two servers | `SKIP LOCKED` gives each lead to one run; one lead and one team lock per transaction, so no deadlock; the conditional move makes a repeat a no-op |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ClaimLead(Ctx: TCrmCtx, LeadId: string, Now: Date, Cap = 20) {
  return db.transaction(async (Tx) => {
    await Tx.execute(sql`SELECT 1 FROM "TeamMembers" WHERE "TenantId" = ${Ctx.TenantId} AND "UserId" = ${Ctx.UserId} ORDER BY "Id" FOR UPDATE`)
    const [Open] = await Tx.select({ N: count() }).from(Leads)
      .where(and(eq(Leads.TenantId, Ctx.TenantId), eq(Leads.OwnerId, Ctx.UserId), eq(Leads.Status, "open"), isNull(Leads.FirstContactedAt)))
    if (Open.N >= Cap) throw new AppError("LEAD_CAP_REACHED", 409, { Cap })
    const DueAt = AddBusinessMinutes(await LoadCalendar(Ctx.TenantId), Now, await ContactTargetMinutes(Ctx.TenantId))
    const [Row] = await Tx.update(Leads)
      .set({ OwnerId: Ctx.UserId, AssignedAt: Now, ContactDueAt: DueAt, InManagerQueue: false, Version: sql`${Leads.Version} + 1` })
      .where(and(eq(Leads.TenantId, Ctx.TenantId), eq(Leads.Id, LeadId), isNull(Leads.OwnerId), eq(Leads.Status, "open"), InCrmScope(Leads, Ctx.Scope)))
      .returning()
    if (!Row) {
      const [Current] = await Tx.select({ OwnerId: Leads.OwnerId }).from(Leads)
        .where(and(eq(Leads.TenantId, Ctx.TenantId), eq(Leads.Id, LeadId), InCrmPool(Leads, Ctx.Scope)))
      if (!Current) throw new AppError("NOT_FOUND", 404)
      throw new AppError("LEAD_ALREADY_ASSIGNED", 409, { OwnerId: Current.OwnerId })
    }
    await Tx.insert(LeadStageHistory).values({ TenantId: Ctx.TenantId, LeadId, FromStageId: Row.StageId, ToStageId: Row.StageId, FromOwnerId: null, ToOwnerId: Ctx.UserId, ChangedBy: Ctx.UserId })
    return Row
  })
}

export async function MarkFirstContact(Tx: TTx, TenantId: string, LeadId: string, ActorId: string, At: Date) {
  await Tx.update(Leads).set({ FirstContactedAt: At })
    .where(and(eq(Leads.TenantId, TenantId), eq(Leads.Id, LeadId), eq(Leads.OwnerId, ActorId), isNull(Leads.FirstContactedAt)))
}

export async function RotateOverdue(Now: Date) {
  for (let I = 0; I < 200; I++) {
    const Moved = await db.transaction(async (Tx) => {
      const [L] = await Tx.select({ Id: Leads.Id, TenantId: Leads.TenantId, TeamId: Leads.TeamId, OwnerId: Leads.OwnerId, RotationCount: Leads.RotationCount, StageId: Leads.StageId })
        .from(Leads)
        .where(and(eq(Leads.Status, "open"), isNull(Leads.FirstContactedAt), isNotNull(Leads.OwnerId), lte(Leads.ContactDueAt, Now)))
        .orderBy(Leads.ContactDueAt).limit(1).for("update", { skipLocked: true })
      if (!L) return false
      const Next = L.RotationCount < 2 && L.TeamId ? await NextRep(Tx, L.TenantId, L.TeamId, await PreviousOwners(Tx, L.TenantId, L.Id)) : null
      const DueAt = Next ? AddBusinessMinutes(await LoadCalendar(L.TenantId), Now, await ContactTargetMinutes(L.TenantId)) : null
      await Tx.update(Leads)
        .set({ OwnerId: Next, AssignedAt: Next ? Now : null, ContactDueAt: DueAt, RotationCount: Next ? sql`${Leads.RotationCount} + 1` : L.RotationCount, InManagerQueue: Next === null })
        .where(and(eq(Leads.TenantId, L.TenantId), eq(Leads.Id, L.Id), eq(Leads.OwnerId, L.OwnerId!), isNull(Leads.FirstContactedAt)))
      await Tx.insert(LeadStageHistory).values({ TenantId: L.TenantId, LeadId: L.Id, FromStageId: L.StageId, ToStageId: L.StageId, FromOwnerId: L.OwnerId, ToOwnerId: Next, ChangedBy: null })
      if (!Next) await Enqueue(Tx, L.TenantId, "Leads.NotifyManagerQueue", { LeadId: L.Id })
      return true
    })
    if (!Moved) break
  }
}
```

`NextRep` is the team-row-locked statement of `leads-pipeline.md` with two extra conditions: `notInArray(TeamMembers.UserId, Excluded)` for earlier owners and the cap count. The lead row is locked before the move, so a call logged at that moment waits and then finds the new owner. `LoadCalendar` is cached per tenant, so the job does no per-lead network or heavy work. `InCrmScope` and `InCrmPool` are the helpers of `domains/crm/territories-teams.md`; the re-read after a lost claim uses `InCrmPool`, because a colleague's lead is outside `InCrmScope` and would read as `404`.

## Verify

- [ ] `[M]` 20 parallel claims of one lead: one `200`, nineteen `409 LEAD_ALREADY_ASSIGNED`; a rep at the cap gets `409 LEAD_CAP_REACHED`.
- [ ] `[M]` Claiming another team's lead id returns `404` and changes nothing.
- [ ] `[S]` A lead created Thursday 23:00 is not rotated before Sunday 09:15 Cairo.
- [ ] `[S]` A call logged by the owner before `ContactDueAt` stops rotation; one logged by a former owner does not set `FirstContactedAt`.
- [ ] `[A]` With weights 2:1, 300 leads split 200 and 100.

## Pitfalls

- **`SELECT` the lead, check `OwnerId` in JS, then update** → two reps on the same customer → conditional update.
- **Response target in wall-clock minutes** → night and weekend leads rotate through the whole team before anyone is at work → business minutes from the tenant calendar.
- **"First contact" set by any activity** → a quick note stops the clock → outbound call or message by the owner only.

## Related

`domains/crm/leads-pipeline.md` · `domains/crm/territories-teams.md` · `backend/workflows/sla-timers.md` · `domains/crm/call-logs-telephony.md` · `domains/crm/whatsapp-sales-inbox.md` · `backend/data/concurrency.md`
