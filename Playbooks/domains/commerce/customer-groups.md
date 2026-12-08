# Customer groups and member prices

- **Situation:** customers in tiers that change what they pay (فئات العملاء): VIP or gold members with 10% off, staff discount with a monthly cap, a "wholesale-lite" group for small traders, members-only prices, automatic upgrade after spending 20,000 EGP a year, "the customer was VIP yesterday", "an employee used his staff discount for his friends", group prices online and at the POS.
- **Skip when:** company accounts with their own price lists, credit and buyers (`domains/commerce/b2b-price-lists-credit-terms.md`); marketing audiences that only receive messages (`domains/crm/customer-segments.md`); points that buy discounts (`domains/commerce/loyalty-points.md`).
- **Decision:** a customer belongs to at most one group at any instant, recorded as dated `CustomerGroupMembers` rows protected by an exclusion constraint on overlapping periods; the group is resolved on the server from the signed-in or verified customer at the pricing moment, its benefit (a percent or a price list) is applied as one non-stackable `MemberPrice` stage of the shared promotion evaluator, and the order snapshots the group, its version and the per-line discount; staff discounts additionally consume a monthly cap by a guarded relative update. Groups, benefits, tier thresholds and stacking are the owner's; server-side resolution, dated memberships, snapshots and the cap update are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Two or three groups assigned by hand, a percent off each |
| Standard | Dated memberships, automatic tiers by spend, staff caps, POS and online sharing one resolver |
| Advanced | Many groups with price lists, tier expiry and grace, group benefits per category |

## Rules

### Minimum — always, never cut

- `CustomerGroups (Id, TenantId, Name, Kind, BenefitBps, PriceListId, Version)` with `Kind` in `Member`, `Vip`, `Staff`, `Trade`; `CustomerGroupMembers (TenantId, CustomerId, GroupId, ValidFrom, ValidTo, Source, AddedBy, Reason)` with `EXCLUDE USING gist ("TenantId" WITH =, "CustomerId" WITH =, tstzrange("ValidFrom", "ValidTo") WITH &&)`, which needs `CREATE EXTENSION btree_gist`.
- The group comes from the customer in the session (online) or the customer attached at the till after verification (POS: phone plus OTP or a member card); a `GroupId` or `CustomerId` in the request body is ignored. Guests have no group.
- Benefits apply through the promotion evaluator as a `MemberPrice` stage (`domains/commerce/promotions-pricing-rules.md`); the default is non-stackable with other item offers (the better one wins); the owner may allow stacking.
- Orders store `CustomerGroupId`, `GroupVersion` and the per-line discount allocation with `PromotionId = GroupId`; later group changes never touch placed orders.
- Membership changes need `Customers.ManageGroups` and are audited with a reason (`backend/data/audit-log.md`); a group or customer of another tenant → `404`.

### Standard — adds

- Automatic tiers: a nightly job (Cairo date) computes 12-month net spend from delivered and closed orders minus refunds, closes the current membership at the start of the next day (`ValidTo`) and opens the new one in the same transaction; downgrades take effect at the tier's period end, never mid-day.
- Staff discount: `Staff` group plus `StaffDiscountUsage (TenantId, CustomerId, Month, AmountMinor)`; checkout consumes it with `INSERT … ON CONFLICT DO UPDATE SET "AmountMinor" = "StaffDiscountUsage"."AmountMinor" + $d WHERE "StaffDiscountUsage"."AmountMinor" + $d <= $cap RETURNING`; no row → the discount is reduced to what is left and the total shown again (`409 PRICE_CHANGED`). At the POS the staff member signs with his own credential; a cashier cannot apply his discount to someone else's basket.
- Group price via a price list: resolved like a B2B list (largest `MinQuantity` break, else base), then compared with promotions; never "best of several lists".
- Online and POS call one resolver; the cart response marks group-priced lines so the UI can say "your VIP price" (`domains/commerce/sale-price-display.md`).
- A refund of a staff-discounted purchase gives the cap back for that month only if the month is still open.

### Advanced — adds

- Group benefits per category (`CategoryBps`) with exclusions (no member price on already-reduced or tobacco items).
- Tier grace period: a VIP who falls below the threshold keeps the tier for N days and is notified.

## Edge cases

| Case | Expected behaviour |
|---|---|
| VIP membership ends at 00:00 Cairo, checkout at 00:01 | No VIP benefit; if the cart showed it → `409 PRICE_CHANGED` with the new total |
| Admin adds a customer to Gold while a VIP period is open | Exclusion constraint violation → `409 MEMBERSHIP_OVERLAP`; the admin ends the VIP row first or schedules Gold after it |
| VIP 10% and a 15% category offer, both non-stackable | 15% applies; the line records which won |
| Staff cap 1,500.00 a month, 1,400.00 used, discount of 300.00 wanted | 100.00 granted, total recomputed, `409 PRICE_CHANGED` shown once; the cap never passes 1,500.00 |
| Guest types the phone of a VIP customer at checkout | No group; group needs a signed-in or OTP-verified customer (`domains/commerce/guest-checkout.md`) |
| Cashier attaches a VIP by phone without OTP | Basket priced without the group; the till asks for the OTP or the member card |
| Customer downgraded after returns lowered his spend | Next nightly run closes the tier at the period end; past orders keep their VIP lines |
| Old customers with a `GroupId` column and no dates | Migrated to one membership each with `ValidFrom` = migration time and `Source = 'Import'` |
| Request with another tenant's `GroupId` in an admin URL | `404 GROUP_NOT_FOUND` |
| Data at 100×: 2M customers, nightly tier job | Spend aggregated set-based per batch of 10,000 customer ids from an index `(TenantId, CustomerId, BusinessDate)`; only changed tiers write rows; checkout reads the current membership by a GiST index on the exclusion constraint |
| Twice / parallel: two staff purchases at two tills pass the cap together | The conditional upsert on `(TenantId, CustomerId, Month)` serialises them; the second gets the remainder only |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const MembershipMigration = sql`
  CREATE EXTENSION IF NOT EXISTS btree_gist;
  ALTER TABLE "CustomerGroupMembers" ADD CONSTRAINT "CustomerGroupMembersNoOverlap"
    EXCLUDE USING gist ("TenantId" WITH =, "CustomerId" WITH =, tstzrange("ValidFrom", "ValidTo") WITH &&);`

export async function CurrentGroup(Tx: TTx, TenantId: string, CustomerId: string | null, Now: Date) {
  if (!CustomerId) return null
  const [Row] = await Tx.select({ GroupId: CustomerGroups.Id, Version: CustomerGroups.Version, BenefitBps: CustomerGroups.BenefitBps, Kind: CustomerGroups.Kind })
    .from(CustomerGroupMembers)
    .innerJoin(CustomerGroups, and(eq(CustomerGroups.Id, CustomerGroupMembers.GroupId), eq(CustomerGroups.TenantId, CustomerGroupMembers.TenantId)))
    .where(and(eq(CustomerGroupMembers.TenantId, TenantId), eq(CustomerGroupMembers.CustomerId, CustomerId), lte(CustomerGroupMembers.ValidFrom, Now),
      or(isNull(CustomerGroupMembers.ValidTo), gt(CustomerGroupMembers.ValidTo, Now))))
  return Row ?? null
}

export async function ConsumeStaffCap(Tx: TTx, TenantId: string, CustomerId: string, Month: string, WantedMinor: bigint, CapMinor: bigint) {
  if (WantedMinor <= 0n || CapMinor <= 0n) return 0n
  const Ask = WantedMinor < CapMinor ? WantedMinor : CapMinor
  const Rows = await Tx.execute<{ AmountMinor: string }>(sql`
    INSERT INTO "StaffDiscountUsage" ("TenantId", "CustomerId", "Month", "AmountMinor")
    VALUES (${TenantId}, ${CustomerId}, ${Month}, ${Ask})
    ON CONFLICT ("TenantId", "CustomerId", "Month") DO UPDATE SET "AmountMinor" = "StaffDiscountUsage"."AmountMinor" + EXCLUDED."AmountMinor"
    WHERE "StaffDiscountUsage"."AmountMinor" + EXCLUDED."AmountMinor" <= ${CapMinor}
    RETURNING "AmountMinor"`)
  if (Rows.length > 0) return Ask
  const [Used] = await Tx.select({ AmountMinor: StaffDiscountUsage.AmountMinor }).from(StaffDiscountUsage)
    .where(and(eq(StaffDiscountUsage.TenantId, TenantId), eq(StaffDiscountUsage.CustomerId, CustomerId), eq(StaffDiscountUsage.Month, Month))).for("update")
  const Left = CapMinor - (Used?.AmountMinor ?? 0n)
  if (Left <= 0n) return 0n
  await Tx.update(StaffDiscountUsage).set({ AmountMinor: sql`${StaffDiscountUsage.AmountMinor} + ${Left}` })
    .where(and(eq(StaffDiscountUsage.TenantId, TenantId), eq(StaffDiscountUsage.CustomerId, CustomerId), eq(StaffDiscountUsage.Month, Month)))
  return Left
}
```

`ConsumeStaffCap` runs in the checkout or close transaction and returns the discount actually granted; the caller recomputes totals and returns `409 PRICE_CHANGED` when it is less than shown. `Month` is the Cairo month (`2026-12`) of the business date. The request is clamped to the cap before the insert, so even the month's first row can never exceed it. The admin route maps PostgreSQL `23P01` from the exclusion constraint to `409 MEMBERSHIP_OVERLAP`; with drizzle-orm 0.44+ the code is on `cause`, so read it with `PgCode` (`backend/data/advisory-locks.md`) and never return the raw error (its message holds the SQL and parameters).

Other stacks: the exclusion constraint is Postgres; elsewhere lock the customer row and check overlaps in one transaction.

## Verify

- [ ] `[M]` Two overlapping memberships for one customer fail at the database.
- [ ] `[M]` A forged `GroupId` in the cart request changes no price.
- [ ] `[S]` 20 parallel staff purchases never grant more than the monthly cap in total.
- [ ] `[S]` A tier that ends at Cairo midnight stops applying at 00:00 local time.
- [ ] `[A]` Category exclusions keep member prices off excluded items.

## Pitfalls

- **`Customers.GroupId` overwritten** → no history, past disputes unanswerable → dated membership rows.
- **Group read from the client** → anyone sends `"Vip"` → resolve from the session.
- **Member discount stacked by accident after a promotion** → margins vanish → one `MemberPrice` stage with an explicit stacking flag.
- **Staff cap checked then written** → two tills both pass → conditional upsert.

## Related

`domains/commerce/promotions-pricing-rules.md` · `domains/commerce/b2b-price-lists-credit-terms.md` · `domains/commerce/customer-accounts.md` · `domains/commerce/sale-price-display.md` · `domains/retail/pos-promotions.md` · `domains/crm/customer-segments.md` · `backend/data/concurrency.md`
