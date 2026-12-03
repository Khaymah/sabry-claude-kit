# Support SLA policies

- **Situation:** "VIP customers get a reply within 1 hour, others within 8", different targets for WhatsApp and email, first response, next response and resolution targets, a customer on a contract with its own SLA, "we changed the policy and old tickets show breached", "the customer sent five messages and we got five breaches", SLA compliance per team each month.
- **Skip when:** the calendar math, pauses and breach marking are `backend/workflows/sla-timers.md` (this file decides which targets apply and when each clock starts and stops); escalation steps on a due time are `backend/workflows/reminders-escalations.md`.
- **Decision:** a ticket's SLA is chosen once at creation by ordered policy sets (conditions on customer tier, contract, channel, category; first match wins, one default set required) and pinned on the ticket as `(PolicySetId, PolicyVersion)`; each metric is its own `SlaClocks` row with a `Cycle` number: first response starts at creation and stops at the first public agent reply, next response starts on a customer message only when no next-response clock is running and stops at the next public agent reply, resolution stops at `Solved` and a reopen starts a new cycle; policy edits create a new version that applies to new tickets only, unless an audited recompute is run. Names, defaults and codes apply when the project has none; the owner's targets win. Tenant filter, guarded clock updates and validation at the edge are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One policy per priority: first response and resolution |
| Standard | Policy sets by tier, channel and category, next-response clock, versioned policies, compliance reports |
| Advanced | Per-contract SLAs for business customers, penalty reporting, separate calendars per team or region |

## Rules

### Minimum — always, never cut

- `SlaPolicySets(TenantId, Id, Name, Position, Conditions jsonb, IsDefault, Version)` and targets as the `SlaPolicies` rows of `backend/workflows/sla-timers.md` extended with `PolicySetId` and `Version` (`TenantId, PolicySetId, Version, EntityType, Metric, Priority, TargetMinutes, CalendarId`); a non-default set needs at least one condition; exactly one default set per tenant (partial unique `WHERE "IsDefault"`).
- Conditions use an allow-list of fields (`CustomerTier`, `ContractId`, `Channel`, `Category`, `OrganisationId`) and operators (`in`, `equals`); `TargetMinutes` 1–43,200; anything else → `400 VALIDATION_FAILED` with the condition path.
- The chosen set and version are stored on the ticket at creation (`SlaPolicySetId`, `SlaPolicyVersion`); clocks are rows with stored `DueAt` (`backend/workflows/sla-timers.md`), never computed on read.
- Only a `Public` message from an agent stops a response clock (`domains/support/helpdesk-tickets.md`); internal notes, auto-acknowledgements, macros saved as drafts and bot replies do not, unless the policy names the bot as an agent.
- Clock reads and policy edits carry the tenant; another tenant's policy or ticket id → `404`.

### Standard — adds

- Metrics: `FirstResponse`, `NextResponse`, `Resolution`. Clocks are `SlaClocks` rows of `backend/workflows/sla-timers.md` with `EntityType = 'Ticket'`, unique `(TenantId, EntityType, EntityId, Metric, Cycle)`, and a partial unique `(TenantId, EntityType, EntityId, Metric) WHERE "StoppedAt" IS NULL`, so at most one running clock per metric.
- Next response: on a customer public message after `FirstRespondedAt` is set, insert a `NextResponse` clock with `ON CONFLICT DO NOTHING` on the running-clock index; the next public agent reply stops it with `WHERE "StoppedAt" IS NULL`. Five customer messages in a row start one clock.
- Resolution pauses in the statuses the policy names (default `Pending`), stops at `Solved`; a customer reply within the reopen window starts `Resolution` cycle `n+1` from the reply time with the pinned policy.
- Priority change recomputes running clocks from the pinned version's targets for the new priority (`backend/workflows/sla-timers.md`); a customer tier or contract change after creation does not re-pick the policy unless an agent runs "re-evaluate SLA", which is audited.
- Policy edit = new `Version` rows; saving never touches running clocks. A "recompute open tickets" admin action re-picks and recomputes in batches, writes an audit row, and keeps any `BreachedAt` already set.
- Merged tickets: the source's running clocks stop with `StopReason = 'merged'` and are excluded from compliance; spam and deleted tickets likewise.
- Compliance = clocks stopped in the period (by `StoppedAt` in the tenant zone) with `StoppedAt <= DueAt` and no `BreachedAt`, over all stopped clocks of that metric, in basis points; still-running breached clocks count as breached in the period they breached.

### Advanced — adds

- Contract SLAs: a set whose condition is `ContractId`, created from the contract, with its own calendar; it outranks tier sets by `Position`.
- Penalty report per contract per month from stored clocks, with the contract's penalty rule.
- Team or region calendars: the policy names `CalendarId`; the clock stores the one it used.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Ticket matches the "VIP" set and the "WhatsApp" set | The lower `Position` wins; the ticket stores that set and version |
| Ticket matches no set | The default set applies; saving a configuration without a default → `400 VALIDATION_FAILED` |
| Customer sends 5 messages before anyone replies | One running `NextResponse` clock from the first message; the agent's reply stops it once |
| Agent adds an internal note, then sends a macro as a draft | No clock stops; only the public send does |
| Admin lowers the VIP first-response target from 60 to 30 minutes | New version; open tickets keep 60 unless the audited recompute is run |
| Customer upgraded to VIP while their ticket is open | Ticket keeps its pinned set; "re-evaluate SLA" applies VIP and is audited |
| Ticket reopened 2 days after `Solved` | New `Resolution` clock, `Cycle = 2`, from the reply time; cycle 1 stays as it ended |
| Ticket merged into another | Source clocks stopped with `merged`, excluded from the report; the target's clocks continue |
| Admin posts a condition on field `CreditCardNumber` or `TargetMinutes: 0` | `400 VALIDATION_FAILED` naming the path |
| Data at 100×: 5M tickets, 15M clocks, monthly compliance per team | Index `(TenantId, Metric, StoppedAt)` and the breach-job partial index of `sla-timers.md`; the report is one grouped query per month, cached |
| Twice / parallel: two agents send public replies at the same second | The stop is `UPDATE … WHERE "StoppedAt" IS NULL RETURNING`: the first reply stops the clock, the second changes nothing |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TCondition = { Field: "CustomerTier" | "ContractId" | "Channel" | "Category" | "OrganisationId"; Op: "in"; Values: string[] }
type TPolicySet = { Id: string; Version: number; Position: number; IsDefault: boolean; Conditions: TCondition[] }

export function ChoosePolicySet(Sets: TPolicySet[], Ticket: Partial<Record<TCondition["Field"], string | null>>) {
  const Ordered = [...Sets].sort((A, B) => A.Position - B.Position)
  return Ordered.find((S) => !S.IsDefault && S.Conditions.length > 0 && S.Conditions.every((C) => C.Values.includes(Ticket[C.Field] ?? ""))) ?? Ordered.find((S) => S.IsDefault)!
}

export async function OnPublicMessage(Tx: TTx, TenantId: string, TicketId: string, AuthorKind: "Agent" | "Customer", At: Date, Cal: TCalendar) {
  if (AuthorKind === "Agent") {
    await Tx.update(SlaClocks).set({ StoppedAt: At })
      .where(and(eq(SlaClocks.TenantId, TenantId), eq(SlaClocks.EntityType, "Ticket"), eq(SlaClocks.EntityId, TicketId), inArray(SlaClocks.Metric, ["FirstResponse", "NextResponse"]), isNull(SlaClocks.StoppedAt)))
    return
  }
  const [T] = await Tx.select({ FirstRespondedAt: Tickets.FirstRespondedAt, Priority: Tickets.Priority, SetId: Tickets.SlaPolicySetId, Version: Tickets.SlaPolicyVersion })
    .from(Tickets).where(and(eq(Tickets.TenantId, TenantId), eq(Tickets.Id, TicketId)))
  if (!T?.FirstRespondedAt) return
  const Target = await TargetMinutes(Tx, TenantId, T.SetId, T.Version, "NextResponse", T.Priority)
  if (Target === null) return
  const [Last] = await Tx.select({ Cycle: sql<number>`COALESCE(MAX(${SlaClocks.Cycle}), 0)::int` }).from(SlaClocks)
    .where(and(eq(SlaClocks.TenantId, TenantId), eq(SlaClocks.EntityType, "Ticket"), eq(SlaClocks.EntityId, TicketId), eq(SlaClocks.Metric, "NextResponse")))
  await Tx.insert(SlaClocks).values({
    TenantId, EntityType: "Ticket", EntityId: TicketId, Metric: "NextResponse", Cycle: Last.Cycle + 1,
    StartedAt: At, TargetMinutes: Target, PausedBusinessMinutes: 0, DueAt: AddBusinessMinutes(Cal, At, Target),
  }).onConflictDoNothing()
}
```

The caller has locked the ticket row in the message transaction (`AgentReply` of `helpdesk-tickets.md` selects it `FOR UPDATE`, and the inbound path does the same), so two customer messages cannot compute the same `Cycle`; the running-clock partial index is the final guard and `ON CONFLICT DO NOTHING` leaves the running clock in place. The breach job and pauses are unchanged from `sla-timers.md`.

## Verify

- [ ] `[M]` Internal notes and auto-acknowledgements never stop a clock (test each).
- [ ] `[S]` Five customer messages then one agent reply: one `NextResponse` clock, stopped once.
- [ ] `[S]` Editing a policy leaves open tickets' `DueAt` unchanged until the recompute action.
- [ ] `[S]` A reopened ticket has two `Resolution` cycles and the report counts each.
- [ ] `[A]` A contract set outranks the VIP set for that customer's tickets.

## Pitfalls

- **Re-picking the policy on every read** → due times move when the customer's tier changes → pin set and version at creation.
- **A new next-response clock per customer message** → one slow reply counts as five breaches → one running clock per metric.
- **Bot or auto-reply stopping first response** → 100% compliance with no human answer → only public agent messages.

## Related

`backend/workflows/sla-timers.md` · `domains/support/helpdesk-tickets.md` · `backend/workflows/reminders-escalations.md` · `domains/support/escalations.md` · `domains/support/ticket-routing.md` · `backend/reporting/report-definitions.md`
