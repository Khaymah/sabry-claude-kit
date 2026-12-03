# Family memberships

- **Situation:** one subscription for a family (اشتراك عائلي) at a gym, club or academy: primary member plus spouse and children, different prices per relation, children's age limits, adding a member mid-term, removing one (separation, a child who grew up), a shared pack of sessions, the gate admitting each person on their own card, sporting-club rules for sons who must convert to an independent membership.
- **Skip when:** each person buys their own membership and only a sibling discount applies (a discount rule on the sale, or `domains/education/fees-installments.md` for schools).
- **Decision:** a family is a `FamilyGroups` row tied to one membership (shared dates, freezes and renewal) with `MaxMembers` and an `ActiveCount` taken by a guarded relative update; each person is a `FamilyGroupMembers` row with `JoinedOn`/`LeftOn` and a price snapshot, and a partial unique index allows one live family per person. Prices per relation and age bands are dated rows; age is computed on the stated date. Relations, age bands, proration and codes are the owner's or the club's bylaws when stated and defaults otherwise; the seat guard, the unique index and the tenant filter stay absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A family plan with a member limit, each person with a card |
| Standard | Prices per relation and age, mid-term additions with proration, removals, guardian contact for children |
| Advanced | Shared credit pools, club bylaws (age conversion fees), primary transfer, several branches |

## Rules

### Minimum — always, never cut

- `FamilyGroups (TenantId, PrimaryMemberId, MembershipId, MaxMembers, ActiveCount)` with `CHECK ("ActiveCount" BETWEEN 1 AND "MaxMembers")`; `MaxMembers` is copied from the plan at sale.
- Adding a person: `UPDATE "FamilyGroups" SET "ActiveCount" = "ActiveCount" + 1 WHERE … "ActiveCount" < "MaxMembers" RETURNING`; no row → `409 FAMILY_FULL` (or `404 FAMILY_NOT_FOUND` after a tenant-filtered re-read). Removing one sets `LeftOn` and decrements in the same transaction, guarded by `"LeftOn" IS NULL`.
- Partial unique index `FamilyGroupMembers (TenantId, MemberId) WHERE "LeftOn" IS NULL`; `23505` → `409 ALREADY_IN_FAMILY`.
- The gate admits a family member through the group's membership: dates and freezes are the group's (`domains/memberships/access-check-in.md`); a removed person is denied from the day after `LeftOn`.
- Every person, group and membership id is loaded with `TenantId`; another tenant's member → `404 MEMBER_NOT_FOUND`.
- Only the primary member and staff manage the group; a spouse or child cannot add or remove people.

### Standard — adds

- Prices are dated `FamilyPrices (PlanId, Relation, MaxAge, PriceMinor, ActiveFrom)`; the row in force on the membership's `StartsOn` applies, and for children the smallest `MaxAge` not below the child's age on the join date.
- A child older than every child band → `409 CHILD_OVER_AGE`: the person joins as an adult or buys an individual membership, per the owner.
- A child who passes the age band mid-term keeps the child price until the renewal, which reprices every person on its own start date (`domains/memberships/renewal-dunning.md`).
- Mid-term addition is prorated: price × remaining days ÷ paid days (from `JoinedOn` to `EndsOn`, both inclusive, capped at the paid days), floored to piasters, sold and paid like any sale; removal mid-term refunds nothing unless the owner's policy says so.
- A freeze applies to the whole group, because dates are shared (`domains/memberships/plans-freezes.md`); a personal freeze means leaving the group and taking an individual membership.
- Children's notifications go to the guardian's phone (`domains/egypt/phone-numbers.md`); a child under the owner's age (default 16) has no own login.
- Age comes from `BirthDate` (or the national ID, `domains/egypt/national-id.md`) and is computed on a stated local date, never from "now" in UTC.

### Advanced — adds

- A family credit pack (`CreditPacks.FamilyGroupId`) is debited for any person live in the group on the session date, with an optional per-person cap (`domains/memberships/session-credit-packages.md`).
- Club bylaws (an adult son converting to an independent membership with a conversion fee, dependants of retired members) are dated rule rows confirmed with the club's legal office, never constants in code.
- Primary transfer (death, separation) is a manager action with a reason that swaps `PrimaryMemberId` to another live adult in the group.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 5-person plan with 5 live members, a 6th is added | `409 FAMILY_FULL`; `ActiveCount` stays 5 |
| Two receptionists add different children for the last seat at once | The guarded increment passes once; the other gets `409 FAMILY_FULL` |
| A child already in her mother's group is added to her father's | `409 ALREADY_IN_FAMILY` until she leaves the first group |
| Spouse added on day 41 of a 365-day membership, spouse price 6,000 EGP | Charged 6,000 × 325 ÷ 365 = 5,342.46 EGP |
| Child band "under 16"; child turns 16 in month 4 | Child price until renewal; the renewal prices him as an adult or `CHILD_OVER_AGE` per the bands |
| Spouse removed after a separation, card used the next day | `Denied NO_ACTIVE_MEMBERSHIP`; history of earlier visits stays |
| Group frozen 30 days | Every person's access shows `FROZEN`; `EndsOn` moves once for the group |
| Another tenant's member id, or a spouse's session trying to add a person | `404 MEMBER_NOT_FOUND`; `403` for the spouse's action on a group they belong to |
| Old family subscriptions imported as separate members sharing a phone | Migration creates groups only from the owner's list; phone matches are suggestions, never auto-grouped |
| Data at 100×: 60k families, the gate resolving a child's card | One join from the card to `FamilyGroupMembers` (`LeftOn IS NULL`) to the group's membership, on the partial unique index |
| Twice / parallel: "remove member" pressed twice | Guarded `WHERE "LeftOn" IS NULL` passes once; `ActiveCount` drops by one |

## Example — Standard, Bun + Hono + Drizzle

```ts
const PgCode = (E: unknown) => { const C = (E as { cause?: { errno?: string; code?: string } }).cause; return C?.errno ?? C?.code ?? (E as { code?: string }).code }

export async function AddFamilyMember(TenantId: string, GroupId: string, MemberId: string, Relation: "Spouse" | "Child" | "Parent", Today: string) {
  try {
    return await db.transaction(async (Tx) => {
      const [Person] = await Tx.select({ BirthDate: Members.BirthDate }).from(Members).where(and(eq(Members.TenantId, TenantId), eq(Members.Id, MemberId)))
      if (!Person) throw new AppError("MEMBER_NOT_FOUND", 404)
      const [G] = await Tx.update(FamilyGroups).set({ ActiveCount: sql`${FamilyGroups.ActiveCount} + 1` })
        .where(and(eq(FamilyGroups.TenantId, TenantId), eq(FamilyGroups.Id, GroupId), lt(FamilyGroups.ActiveCount, FamilyGroups.MaxMembers)))
        .returning({ MembershipId: FamilyGroups.MembershipId })
      if (!G) {
        const [Exists] = await Tx.select({ Id: FamilyGroups.Id }).from(FamilyGroups).where(and(eq(FamilyGroups.TenantId, TenantId), eq(FamilyGroups.Id, GroupId)))
        throw Exists ? new AppError("FAMILY_FULL", 409) : new AppError("FAMILY_NOT_FOUND", 404)
      }
      const [M] = await Tx.select({ PlanId: Memberships.PlanId, StartsOn: Memberships.StartsOn, EndsOn: Memberships.EndsOn, FrozenDays: Memberships.FrozenDays })
        .from(Memberships).where(and(eq(Memberships.TenantId, TenantId), eq(Memberships.Id, G.MembershipId), eq(Memberships.Status, "Active"), gte(Memberships.EndsOn, Today)))
      if (!M) throw new AppError("MEMBERSHIP_NOT_ACTIVE", 409)
      const Bands = await Tx.select({ MaxAge: FamilyPrices.MaxAge, PriceMinor: FamilyPrices.PriceMinor }).from(FamilyPrices)
        .where(and(eq(FamilyPrices.TenantId, TenantId), eq(FamilyPrices.PlanId, M.PlanId), eq(FamilyPrices.Relation, Relation),
          eq(FamilyPrices.ActiveFrom, sql`(SELECT MAX("ActiveFrom") FROM "FamilyPrices" WHERE "TenantId" = ${TenantId} AND "PlanId" = ${M.PlanId} AND "Relation" = ${Relation} AND "ActiveFrom" <= ${M.StartsOn}::date)`)))
      const Age = Person.BirthDate ? AgeOn(Person.BirthDate, Today) : null
      const Band = Relation !== "Child" ? Bands[0]
        : Bands.filter((B) => Age !== null && B.MaxAge !== null && Age <= B.MaxAge).sort((A, B) => (A.MaxAge ?? 0) - (B.MaxAge ?? 0))[0]
      if (!Band) throw new AppError(Relation === "Child" ? "CHILD_OVER_AGE" : "PRICE_NOT_SET", 409)
      const Paid = DaysInclusive(M.StartsOn, M.EndsOn) - M.FrozenDays
      const Remaining = Math.min(Paid, DaysInclusive(Today > M.StartsOn ? Today : M.StartsOn, M.EndsOn))
      const PriceMinor = (Band.PriceMinor * BigInt(Remaining)) / BigInt(Paid)
      const [Row] = await Tx.insert(FamilyGroupMembers).values({ TenantId, GroupId, MemberId, Relation, JoinedOn: Today, PriceMinor }).returning()
      return Row
    })
  } catch (Err) {
    if (PgCode(Err) === "23505") throw new AppError("ALREADY_IN_FAMILY", 409)
    throw Err
  }
}
```

The sale line for `PriceMinor` is created by the caller in the same transaction; the person is not admitted until it is paid. A child with no birth date fails as `CHILD_OVER_AGE`, so staff must enter it. Prices are a versioned list: the newest `ActiveFrom` on or before `StartsOn` wins for the relation, so a new list repeats every band. `PgCode` reads the SQLSTATE from `cause`, because drizzle-orm 0.44+ wraps driver errors in `DrizzleQueryError` (a bare `Err.code` check never matches). Typechecked against drizzle-orm 0.45 (`tsc --strict`); `AgeOn` and `DaysInclusive` are pure date helpers with unit tests. Run against PostgreSQL 16: two parallel additions for one free seat gave one `FAMILY_FULL`; a 21-year-old as `Child` gave `CHILD_OVER_AGE`; re-adding a live child gave `ALREADY_IN_FAMILY`.

Other stacks: the same guarded counter and partial unique index; an ORM increment with a `where` on the count and an affected-row check.

## Verify

- [ ] `[M]` 10 parallel additions to a group with one free seat: one succeeds.
- [ ] `[M]` A person cannot be live in two families.
- [ ] `[S]` Proration on day 41 of 365 for 6,000 EGP gives 534,246 piasters.
- [ ] `[S]` A removed member's card is denied the day after `LeftOn`.
- [ ] `[A]` A family pack debits for each live person and refuses a removed one.

## Pitfalls

- **Counting live members with `SELECT COUNT(*)` before insert** → six people in a five-person plan → guarded counter.
- **One membership row per person with copied dates** → freezes and renewals drift apart → one membership for the group.
- **Age computed from "now" at every gate visit** → a child's price or access flips mid-term → age on a stated date, repriced at renewal.
- **Deleting the removed member's link** → visit history and refunds lose their family → `LeftOn`.

## Related

`domains/memberships/plans-freezes.md` · `domains/memberships/access-check-in.md` · `domains/memberships/renewal-dunning.md` · `domains/memberships/session-credit-packages.md` · `domains/egypt/national-id.md` · `backend/data/concurrency.md`
