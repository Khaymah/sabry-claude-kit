# Membership plans and freezes

- **Situation:** gym, club or studio memberships (اشتراك جيم شهري / 3 شهور / سنوي): plan catalogue, start and end dates, "جمّد اشتراكي" for travel or injury, freeze limits per plan, coming back early from a freeze, a freeze that must push a renewal already paid, upgrading the plan mid-term.
- **Skip when:** the product is software billed by period with no physical attendance (`domains/billing/subscriptions.md`); prepaid session packs with no date range (`domains/memberships/session-credit-packages.md`).
- **Decision:** a membership is a row with inclusive local `date` columns `StartsOn` and `EndsOn` (tenant zone, default `Africa/Cairo`) and a snapshot of the plan's price and freeze allowance; a freeze is a dated `MembershipFreezes` row and, in the same transaction, one guarded relative `UPDATE` that pushes `EndsOn` (and any queued renewal) by its days only while the allowance still holds. "Frozen" and "expired" are derived from dates at read time, never flipped by a midnight job. Plan names, limits, codes and the month rule are defaults when the project has none; the owner's policy wins, while the guarded update, the tenant filter and validation at the edge stay absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One branch, a few plans, freezes entered by the front desk |
| Standard | Freeze limits per plan, early resume, queued renewals, member app requests |
| Advanced | Medical freezes above the limit with approval, freeze fees, many branches with different plan rules |

## Rules

### Minimum — always, never cut

- `Memberships (TenantId, MemberId, PlanId, Category, Status, StartsOn date, EndsOn date, PeriodMonths, PeriodDays, PriceMinor, PaidMinor, ActivationMinor, BalanceDueOn, Currency, FrozenDays, FreezeCount, MinFreezeDays, MaxFreezeDays, MaxFreezes, PreviousMembershipId, Version)`; the plan's length, price and freeze limits are copied at sale, so editing the plan never changes sold memberships.
- Dates are local calendar dates, both ends inclusive; "today" is the tenant's local date from one injected clock (`backend/data/time-zones.md`), never `CURRENT_DATE` of a UTC server.
- Period end, one rule for month and day plans: `EndsOn = ("StartsOn" + make_interval(months => "PeriodMonths", days => "PeriodDays"))::date - 1` (without the cast, `date + interval` is a timestamp and `- 1` fails); month addition clamps short months. Renewals and re-dated periods use the same expression.
- `Status` holds only `PendingPayment`, `Active`, `Cancelled`; frozen (a freeze row covers today) and expired (today after `EndsOn`) are computed where they are read, so no job has to run at midnight for the gate to be right.
- One member, one category, no overlapping periods: `EXCLUDE USING gist ("TenantId" WITH =, "MemberId" WITH =, "Category" WITH =, daterange("StartsOn", "EndsOn", '[]') WITH &&) WHERE ("Status" <> 'Cancelled') DEFERRABLE INITIALLY IMMEDIATE`, with `CREATE EXTENSION btree_gist`, in a hand-written migration.
- Freezes never overlap on one membership: `EXCLUDE USING gist ("TenantId" WITH =, "MembershipId" WITH =, daterange("FromDate", "ToDate", '[]') WITH &&) WHERE ("Status" = 'Active')`; SQLSTATE `23P01` → `409 FREEZE_OVERLAP`.
- A freeze is accepted by one conditional `UPDATE … SET "EndsOn" = "EndsOn" + $days, "FrozenDays" = "FrozenDays" + $days, "FreezeCount" = "FreezeCount" + 1 WHERE <allowance and dates hold> RETURNING`; no row → re-read to answer `404 MEMBERSHIP_NOT_FOUND`, `409 MEMBERSHIP_NOT_ACTIVE` or `409 FREEZE_LIMIT_REACHED`. Never read the totals and compare in JS.
- Validate at the edge: `Days` an integer 1–180, `FromDate` a `YYYY-MM-DD` not before today and at most 60 days ahead, `Reason` from an enum (`Travel`, `Medical`, `Other`) plus at most 500 characters of note → else `400 VALIDATION_FAILED` with `Details`.

### Standard — adds

- A queued renewal (a later membership of the same member and category) moves by the same days in the same transaction; the period constraint is set `DEFERRED` for that transaction so the order of the two updates does not matter.
- Early resume sets the running freeze's `ToDate` to yesterday and gives back the unused days with a relative decrement on `EndsOn` and `FrozenDays`; cancelling a freeze that has not started gives back all its days and the count.
- A backdated freeze needs the `Memberships.BackdateFreeze` permission and is refused with `409 FREEZE_OVERLAPS_VISITS` when an allowed check-in falls inside the range.
- Upgrades and downgrades mid-term follow `domains/billing/proration.md`: the old membership is ended at a date, its unused value (paid amount × unused days ÷ total days, floored to piasters) is credited on the new sale; refunds follow `domains/billing/refunds.md`.
- Every freeze, resume, cancel and date change writes an audit row with the user and the old and new `EndsOn` (`backend/data/audit-log.md`).

### Advanced — adds

- A medical freeze above `MaxFreezeDays` is a request that waits for a manager approval row (`backend/workflows/approvals.md`) and records the document id; the allowance check is skipped only for approved requests.
- A freeze fee (owner's amount per freeze) is a charge line created in the freeze transaction and collected like any sale.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Freeze 14 days from 2026-03-10 on a membership ending 2026-04-30 | `EndsOn` 2026-05-14, `FrozenDays` +14, `FreezeCount` +1, one freeze row 2026-03-10 to 2026-03-23 |
| 1-month plan starting 2026-01-31 | `EndsOn` 2026-02-27 (Jan 31 + 1 month clamps to Feb 28, minus one day): 28 days, the same as a start on 2026-02-01 ending 2026-02-28 |
| Freeze of 10 days when 25 of 30 allowed days are used | Conditional update matches nothing → `409 FREEZE_LIMIT_REACHED`; no freeze row, `EndsOn` unchanged |
| Freeze 1–14 March, member comes back on 5 March | Freeze `ToDate` 4 March (4 days), `EndsOn` and `FrozenDays` reduced by 10, in one transaction |
| Freeze while a paid renewal is queued after `EndsOn` | Renewal `StartsOn` and `EndsOn` shift by the same days; the deferred period constraint passes at commit; never two overlapping periods |
| Freeze starting after `EndsOn`, or on a `Cancelled` membership | `409 MEMBERSHIP_NOT_ACTIVE` |
| Request at 00:30 Cairo time (still yesterday in UTC) | "Today" is the Cairo date, so a freeze from that date is not rejected as past |
| `Days` 0, 400 or `"7.5"`, `FromDate` `"2026-02-30"` | `400 VALIDATION_FAILED` with each field in `Details` |
| Another tenant's membership id | `404 MEMBERSHIP_NOT_FOUND`; the update matched nothing because `TenantId` is in its `WHERE` |
| Memberships imported from Excel with no freeze columns | Migration fills `FrozenDays` from imported history and the limits from the plan; `NOT NULL` with no default, so a missing value fails the import instead of granting unlimited freezes |
| Data at 100×: 300k members, gate asks "frozen today?" 20 times a second | One probe on index `MembershipFreezes (MembershipId, FromDate) WHERE "Status" = 'Active'`; no job and no scan |
| Twice / parallel: two receptionists submit the same freeze | One commits; the other waits on the membership row, then its insert hits `23P01` → `409 FREEZE_OVERLAP` (or its guarded update fails → `409 FREEZE_LIMIT_REACHED` when the first used up the allowance); its allowance update rolls back with it |

## Example — Standard, Bun + Hono + Drizzle

```ts
const PgCode = (E: unknown) => { const C = (E as { cause?: { errno?: string; code?: string } }).cause; return C?.errno ?? C?.code ?? (E as { code?: string }).code }

export const FreezeBody = z.object({ FromDate: z.iso.date(), Days: z.number().int().min(1).max(180), Reason: z.enum(["Travel", "Medical", "Other"]), Note: z.string().max(500).optional() })

export async function FreezeMembership(TenantId: string, MembershipId: string, Input: z.infer<typeof FreezeBody>, UserId: string, Today: string) {
  if (Input.FromDate < Today || Input.FromDate > AddDays(Today, 60)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "FromDate", Code: "out_of_range" }])
  try {
    return await db.transaction(async (Tx) => {
      await Tx.execute(sql`SET CONSTRAINTS "MembershipsNoOverlap" DEFERRED`)
      const [M] = await Tx.update(Memberships).set({
        EndsOn: sql`${Memberships.EndsOn} + ${Input.Days}::int`,
        FrozenDays: sql`${Memberships.FrozenDays} + ${Input.Days}::int`,
        FreezeCount: sql`${Memberships.FreezeCount} + 1`,
        Version: sql`${Memberships.Version} + 1`,
      }).where(and(eq(Memberships.TenantId, TenantId), eq(Memberships.Id, MembershipId), eq(Memberships.Status, "Active"),
        lte(Memberships.StartsOn, Input.FromDate), gte(Memberships.EndsOn, Input.FromDate), lte(Memberships.MinFreezeDays, Input.Days),
        sql`${Memberships.FrozenDays} + ${Input.Days}::int <= ${Memberships.MaxFreezeDays}`, lt(Memberships.FreezeCount, Memberships.MaxFreezes)))
        .returning({ MemberId: Memberships.MemberId, Category: Memberships.Category })
      if (!M) throw await FreezeRefusal(Tx, TenantId, MembershipId, Input.FromDate)
      await Tx.update(Memberships).set({ StartsOn: sql`${Memberships.StartsOn} + ${Input.Days}::int`, EndsOn: sql`${Memberships.EndsOn} + ${Input.Days}::int` })
        .where(and(eq(Memberships.TenantId, TenantId), eq(Memberships.MemberId, M.MemberId), eq(Memberships.Category, M.Category),
          ne(Memberships.Status, "Cancelled"), gt(Memberships.StartsOn, Input.FromDate), ne(Memberships.Id, MembershipId)))
      const [F] = await Tx.insert(MembershipFreezes).values({
        TenantId, MembershipId, FromDate: Input.FromDate, ToDate: sql`${Input.FromDate}::date + ${Input.Days - 1}::int`,
        Days: Input.Days, Status: "Active", Reason: Input.Reason, CreatedBy: UserId,
      }).returning()
      return F
    })
  } catch (Err) {
    if (PgCode(Err) === "23P01") throw new AppError("FREEZE_OVERLAP", 409)
    throw Err
  }
}

async function FreezeRefusal(Tx: TTx, TenantId: string, MembershipId: string, FromDate: string) {
  const [M] = await Tx.select({ Status: Memberships.Status, StartsOn: Memberships.StartsOn, EndsOn: Memberships.EndsOn }).from(Memberships)
    .where(and(eq(Memberships.TenantId, TenantId), eq(Memberships.Id, MembershipId)))
  if (!M) return new AppError("MEMBERSHIP_NOT_FOUND", 404)
  if (M.Status !== "Active" || FromDate < M.StartsOn || FromDate > M.EndsOn) return new AppError("MEMBERSHIP_NOT_ACTIVE", 409)
  return new AppError("FREEZE_LIMIT_REACHED", 409)
}
```

`FreezeBody` is validated at the edge (`backend/api/request-validation.md`; `z.iso.date()` rejects `2026-02-30`); `AddDays` is the calendar-date helper of `domains/memberships/renewal-dunning.md`; `Today` comes from the tenant-zone clock. `FreezeRefusal` runs only after the guarded update failed, so it explains a refusal and never decides one; a `Days` below the plan's minimum also lands on `FREEZE_LIMIT_REACHED`. Early resume locks the freeze row (`FOR UPDATE`), sets `ToDate` to yesterday, and applies the negative of the unused days with the same two relative updates. `PgCode` reads the SQLSTATE from `cause`, because drizzle-orm 0.44+ wraps driver errors in `DrizzleQueryError` (a bare `Err.code` check never matches). Run against PostgreSQL 16: five parallel freezes of one membership gave one freeze and four `FREEZE_OVERLAP`, and the queued renewal moved with the current period. Typechecked against drizzle-orm 0.45 with `postgres` 4.2 (`tsc --strict`).

Other stacks: any SQL database with the same conditional update; without exclusion constraints, lock the membership row and check overlap in the same transaction.

## Verify

- [ ] `[M]` Freezing past the allowance returns `409 FREEZE_LIMIT_REACHED` and leaves `EndsOn` unchanged.
- [ ] `[M]` Twenty parallel freeze requests for one membership create one freeze row.
- [ ] `[M]` A membership of tenant B cannot be frozen by tenant A (`404`).
- [ ] `[S]` Early resume on day 5 of 14 gives back exactly 10 days; a future freeze cancelled gives back all days and the count.
- [ ] `[S]` A freeze with a queued renewal shifts both; no overlapping periods exist afterwards.
- [ ] `[A]` A medical freeze above the limit stays pending until approved.

## Pitfalls

- **A midnight job that flips `Active`/`Frozen`/`Expired`** → gate wrong whenever the job is late → derive from dates when read.
- **`EndsOn` recomputed in JS from a read value** → two freezes lose one extension → relative update with the allowance in `WHERE`.
- **Timestamps for membership days** → members cut off at 02:00 Cairo time → local `date` columns.
- **Extending the current period but not the queued renewal** → overlapping periods and double-counted days → shift both, constraint deferred.

## Related

`domains/memberships/access-check-in.md` · `domains/memberships/renewal-dunning.md` · `domains/memberships/family-memberships.md` · `domains/billing/proration.md` · `domains/billing/refunds.md` · `backend/data/time-zones.md` · `backend/data/concurrency.md`
