# Salon services and staff commission

- **Situation:** salons, barbers, spas and beauty centres (كوافير، صالون، سبا): a visit with several services by different stylists, an assistant helping, retail products sold at the chair, a ticket discount, packages paid by credits, tips, hair colour used from the back bar, "عمولة الاسطى"، staff commission per service, refunds and redos, weekly cash payout to staff.
- **Skip when:** staff are on salary only with no per-service pay; booking the chair or stylist time alone (`domains/booking/staff-resources-skills.md`); sales commission on invoices for a sales team (`domains/hr/bonuses-commissions.md`).
- **Decision:** a visit is a ticket whose lines snapshot service, performing staff (plus an optional assistant with a share), price and discount; commission rows are written once, when the ticket closes fully paid, from the line's net after its share of the ticket discount and after the service's back-bar cost, at the most specific dated rule (staff + service, then staff + category, then staff default), each row unique per `(TenantId, TicketLineId, StaffId, Role, Kind)`; refunds write negative rows in the current period. The base, rates and split rules are the owner's when stated and defaults otherwise; closed tickets are immutable, and the tenant filter and once-only rows stay absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One branch, a flat percentage per staff member, a daily report |
| Standard | Rates per service or category, assistants, retail commission, discounts allocated, refunds and redos |
| Advanced | Monthly tiers, back-bar consumption from stock, several branches, payouts from the cash drawer |

## Rules

### Minimum — always, never cut

- `SalonTicketLines (TenantId, TicketId, Kind, ServiceId, Category, StaffId, AssistantId, AssistantBps, NetMinor, BackBarMinor)`; prices and staff are copied at the time of service; changing the menu price never changes a ticket.
- Staff ids on a line are loaded with `TenantId` and must be active staff of the ticket's branch; another tenant's staff → `404 STAFF_NOT_FOUND`.
- Commission is written when the ticket moves `Open → Closed` by a guarded update that also requires `PaidMinor >= TotalMinor`; no row → `409 TICKET_NOT_CLOSABLE`. Booked or in-progress services earn nothing.
- A closed ticket is never edited: a wrong stylist or price is fixed by a refund line and a new line, each with its own commission rows.
- Amounts are integers in piasters; the rate is basis points, rounded half-up once per row (`backend/data/money.md`).
- A staff member reads only their own commission rows; managers read their branches (`backend/auth/scoped-access.md`).

### Standard — adds

- Commission base (default): line net − its share of the ticket discount − `BackBarMinor` (the owner's product charge for colour or treatments), excluding VAT and tips; never below zero.
- The ticket discount is allocated across lines in proportion to their net, remainder on the largest line, so shares sum to the discount exactly.
- Rules are dated rows `CommissionRules (StaffId, Kind, ServiceId?, Category?, RateBps, ActiveFrom, ActiveTo)`; rows of one key never overlap in dates: `EXCLUDE USING gist ("TenantId" WITH =, "StaffId" WITH =, "Kind" WITH =, (COALESCE("ServiceId"::text, '')) WITH =, (COALESCE("Category", '')) WITH =, daterange("ActiveFrom", "ActiveTo", '[]') WITH &&)` with `btree_gist` (a bare nullable column never conflicts, because `NULL = NULL` is not true); the ticket's local date picks the rule.
- Assistant share: `AssistantBps` on the line (0–10,000), main gets the rest; both rows come from the same base.
- A service paid by a package credit uses the credit's value (`domains/memberships/session-credit-packages.md`) as its net, never the menu price.
- Refund of a line writes `Kind = 'Reversal'` rows of the negative original amount in the refund's period; a free redo for a complaint reverses the original stylist's row only when the owner's rule says so.
- Tips are not revenue and not commission: card tips are a liability per staff member paid out with commissions; cash tips are not recorded unless the owner wants them.

### Advanced — adds

- Monthly tiers (e.g. 30% up to 20,000 EGP of base, 35% above) are computed at month end as one `TierAdjustment` row per staff member, keyed by period, never by rewriting daily rows.
- Back-bar consumption (grams of colour per service) is a stock movement with `Reason = 'Consumption'` referencing the line (`domains/inventory/stock-ledger.md`).
- Weekly cash payouts are drawer pay-outs (`domains/restaurants/cash-drawer-shifts.md`) or payroll adjustments (`domains/hr/bonuses-commissions.md`), each marking the commission rows paid once.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Haircut 300 EGP (stylist A) + colour 900 EGP (stylist B), 20% ticket discount | Discount 240 EGP split 60/180; bases 240 and 720 before back-bar |
| Colour 900 EGP with 150 EGP back-bar charge, rate 30% | Base 750 EGP, commission 225 EGP |
| Assistant on a blow-dry with `AssistantBps` 3,000, base 200 EGP | Main 140 EGP base, assistant 60 EGP base, each at their own rule |
| Service paid by a 10-credit pack of 1,500 EGP | Net 150 EGP for commission, not the 200 EGP menu price |
| Line refunded next month | `Reversal` row of the negative amount in next month's period; last month's report unchanged |
| Rule for stylist A changes on the 15th | Tickets dated before the 15th keep the old rate, even if closed later |
| Staff member with no rule | No commission row; the close report lists the line as "no rule" for the manager |
| Client posts another tenant's `StaffId` or `AssistantBps` 12,000 | `404 STAFF_NOT_FOUND`; `400 VALIDATION_FAILED` for the share |
| Data at 100×: 80 branches, 30k tickets a day, monthly commission report | Rows written at close; report sums `StaffCommissions` on index `(TenantId, Period, StaffId)`; never recomputed from tickets |
| Twice / parallel: two cashiers press "close" on the same ticket | Guarded `WHERE "Status" = 'Open'` passes once; the unique row key stops duplicates even on a retry |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TRule = typeof CommissionRules.$inferSelect

export function AllocateDiscount(Lines: { NetMinor: bigint }[], DiscountMinor: bigint) {
  const Total = Lines.reduce((A, L) => A + L.NetMinor, 0n)
  if (Total === 0n) return Lines.map(() => 0n)
  const Parts = Lines.map((L) => (DiscountMinor * L.NetMinor) / Total)
  const Largest = Lines.reduce((Best, L, I) => (L.NetMinor > Lines[Best].NetMinor ? I : Best), 0)
  Parts[Largest] += DiscountMinor - Parts.reduce((A, P) => A + P, 0n)
  return Parts
}

export function PickRule(Rules: TRule[], StaffId: string, Kind: string, ServiceId: string, Category: string, Day: string) {
  const Live = Rules.filter((R) => R.StaffId === StaffId && R.Kind === Kind && R.ActiveFrom <= Day && (!R.ActiveTo || R.ActiveTo >= Day))
  return Live.find((R) => R.ServiceId === ServiceId) ?? Live.find((R) => !R.ServiceId && R.Category === Category) ?? Live.find((R) => !R.ServiceId && !R.Category) ?? null
}

export async function CloseTicket(TenantId: string, TicketId: string) {
  return db.transaction(async (Tx) => {
    const [T] = await Tx.update(SalonTickets).set({ Status: "Closed" })
      .where(and(eq(SalonTickets.TenantId, TenantId), eq(SalonTickets.Id, TicketId), eq(SalonTickets.Status, "Open"), gte(SalonTickets.PaidMinor, SalonTickets.TotalMinor)))
      .returning()
    if (!T) throw new AppError("TICKET_NOT_CLOSABLE", 409)
    const Lines = await Tx.select().from(SalonTicketLines)
      .where(and(eq(SalonTicketLines.TenantId, TenantId), eq(SalonTicketLines.TicketId, T.Id))).orderBy(SalonTicketLines.Id)
    const Shares = AllocateDiscount(Lines, T.DiscountMinor)
    const StaffIds = [...new Set(Lines.flatMap((L) => (L.AssistantId ? [L.StaffId, L.AssistantId] : [L.StaffId])))]
    const Rules = await Tx.select().from(CommissionRules).where(and(eq(CommissionRules.TenantId, TenantId), inArray(CommissionRules.StaffId, StaffIds)))
    const Rows = Lines.flatMap((L, I) => {
      const Base = L.NetMinor - Shares[I] - L.BackBarMinor
      if (Base <= 0n) return []
      const MainPart = (Base * BigInt(10_000 - L.AssistantBps)) / 10_000n
      const Parts = [{ StaffId: L.StaffId, Role: "Main", Part: MainPart }]
      if (L.AssistantId) Parts.push({ StaffId: L.AssistantId, Role: "Assistant", Part: Base - MainPart })
      return Parts.flatMap((P) => {
        const R = PickRule(Rules, P.StaffId, L.Kind, L.ServiceId, L.Category, T.LocalDate)
        if (!R) return []
        return [{ TenantId, TicketLineId: L.Id, StaffId: P.StaffId, Role: P.Role, Kind: "Earned", Period: T.LocalDate.slice(0, 7),
          BaseMinor: P.Part, RateBps: R.RateBps, AmountMinor: (P.Part * BigInt(R.RateBps) + 5_000n) / 10_000n }]
      })
    })
    if (Rows.length) await Tx.insert(StaffCommissions).values(Rows).onConflictDoNothing()
    return T
  })
}
```

Rules for every staff member on the ticket come from one `inArray` query (empty list safe), so closing a ticket is four statements whatever its size. Typechecked against drizzle-orm 0.45 (`tsc --strict`); `AllocateDiscount` and `PickRule` are pure and get unit tests with the edge rows above. Run against PostgreSQL 16 with the first two edge rows plus an assistant: rows 96.00, 119.70 and 17.10 EGP; a second "close" got `TICKET_NOT_CLOSABLE`.

Other stacks: the same close-time calculation in a service; the unique key on commission rows is the guard in any SQL database.

## Verify

- [ ] `[M]` Commission appears only after the ticket is closed and fully paid.
- [ ] `[M]` Closing one ticket from two terminals writes each commission row once.
- [ ] `[S]` Discount shares sum exactly to the ticket discount for 1, 2 and 7 lines.
- [ ] `[S]` A refund next month leaves last month's totals unchanged and lowers this month's.
- [ ] `[A]` Tier adjustment job run twice writes one row per staff member per month.

## Pitfalls

- **Commission on the menu price** → the salon pays commission on discounts it gave away → net after allocated discount.
- **Recomputing last month from current rules** → reports change after a rate edit → rows written at close with the rule's rate.
- **Editing the stylist on a closed ticket** → paid commissions no longer match → refund line and new line.
- **Tips mixed into revenue** → commission paid on tips and sales overstated → separate liability; their tax treatment is the accountant's call.

## Related

`domains/booking/staff-resources-skills.md` · `domains/memberships/session-credit-packages.md` · `domains/hr/bonuses-commissions.md` · `domains/restaurants/cash-drawer-shifts.md` · `domains/inventory/stock-ledger.md` · `backend/data/money.md`
