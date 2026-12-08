# Gate access and member check-in

- **Situation:** members enter a gym, club or academy through a turnstile, RFID card, QR in the member app, fingerprint or face device, or the reception desk; "الكارت مش بيفتح", expired or frozen members walking in, one card passed back over the turnstile to a friend, off-peak plans, the internet drops and the gate must still work, visits report per day.
- **Skip when:** there is no entry control and attendance is not counted; one-time event tickets (`domains/booking/events-ticketing-seats.md`).
- **Decision:** every entry attempt is decided by one server function that reads the credential, the membership covering today's local date and any freeze in one query, applies the rules in a fixed order, and writes one `CheckIns` row (allowed or denied, with a reason code) keyed by `(TenantId, DeviceId, DeviceEventId)`, so device retries return the stored answer; anti-passback is a conditional update on the member's last entry. Reason codes, windows and the grace rule are defaults when the project has none; the owner's policy wins, while device authentication, the tenant filter and once-only recording stay absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Reception checks members in by name, phone or card; visit count per member |
| Standard | Turnstiles or readers, member app QR, off-peak plans, anti-passback, denial reasons on the screen |
| Advanced | Offline gates with signed allowlists, many branches, face devices, visit-based billing between branches |

## Rules

### Minimum — always, never cut

- A denial is a business answer: the device API returns `200 { Result: "Denied", Reason }`; only a bad device key is `401` and a malformed body `400 VALIDATION_FAILED`.
- Each device has its own key stored as a hash (`backend/auth/api-keys.md`); the branch comes from the device row, never from the request body.
- An unknown credential, and a credential of another tenant, both answer `Denied` with `UNKNOWN_CREDENTIAL`; nothing tells the caller a member exists elsewhere.
- Order of checks (first failure wins, one code each): `MEMBER_BLOCKED`, `NO_ACTIVE_MEMBERSHIP`, `FROZEN`, `UNPAID_BALANCE`, `BRANCH_NOT_ALLOWED`, `OUTSIDE_PLAN_HOURS`, `DAILY_LIMIT`, `ANTI_PASSBACK`.
- "Today" and the plan's hours are the tenant's local date and time (`Africa/Cairo` by default) from the event time; membership and freeze dates follow `domains/memberships/plans-freezes.md` (derived from dates, never a nightly status flip).
- Every attempt writes a `CheckIns` row with `Result`, `Reason`, `MembershipId` and the device; denied attempts are kept, because "the gate refused me" is the first support question.
- Card UIDs are normalised (upper-case hex, no separators, 4–20 bytes) and unique per tenant among active cards; a lost card is deactivated, never deleted.

### Standard — adds

- Member app QR is a rotating code (HMAC of member id and a 30-second step with a per-member secret, ±1 step accepted), never the plain member id, so a screenshot sent on WhatsApp stops working within a minute.
- Anti-passback: `UPDATE "Members" SET "LastEntryAt" = $at WHERE … AND ("LastEntryAt" IS NULL OR "LastEntryAt" < $at - interval '<window>') RETURNING`; no row → `ANTI_PASSBACK` (default window 10 minutes, or until an exit event when the gate reads both directions).
- Grace after expiry (default 0 days; many gyms allow 3) admits the member with `Warning: RENEWAL_DUE` shown at reception (`domains/memberships/renewal-dunning.md`).
- Reception override admits a denied member with a reason and the staff id, needs the `CheckIns.Override` permission, and is reported per staff member per day.
- Sessions paid by credits (classes, swimming) debit one credit per check-in through the ledger, keyed by the check-in id (`domains/memberships/session-credit-packages.md`).
- The reception screen shows the member's photo with each entry so staff can see a borrowed card.

### Advanced — adds

- Offline gates keep a signed allowlist (card hash, valid until date, plan hours) refreshed every 5 minutes; offline decisions are uploaded later with their `DeviceEventId` and stored with `Offline = true`; credit debits happen at upload, once.
- Visits in another branch are recorded under the visited branch and the home branch, for branch revenue sharing reports.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Membership ended yesterday (Cairo date), no grace | `Denied NO_ACTIVE_MEMBERSHIP`; with grace 3 days → `Allowed` with `Warning: RENEWAL_DUE` |
| Member frozen until tomorrow walks in | `Denied FROZEN`; reception may end the freeze early (`domains/memberships/plans-freezes.md`) and retry |
| Off-peak plan 07:00–15:00, card at 15:05 local | `Denied OUTSIDE_PLAN_HOURS`, recorded |
| Card at 23:50 and 00:05 Cairo on a one-visit-a-day plan | Two local dates and 15 minutes apart (past the 10-minute anti-passback window): both allowed |
| Card shown twice within 2 minutes at the entry gate | Second `Denied ANTI_PASSBACK`; the member's photo shows at reception |
| Card of tenant A at tenant B's gate | `Denied UNKNOWN_CREDENTIAL`; no lookup outside tenant B |
| Device posts a forged `BranchId`, or no key | Branch ignored (taken from the device row); missing or wrong key → `401` |
| Body with a 5 KB card string or a date 3 days in the future | `400 VALIDATION_FAILED`; event time accepted only within ±5 minutes of server time unless `Offline = true` |
| Gate offline for 2 hours, uploads 400 events | Stored with `Offline = true`, each once; credit debits applied at upload in event order |
| Data at 100×: 40 branches, 2,000 entries per minute at 18:00 | One query per attempt on unique `(TenantId, CardUid)` and index `Memberships (TenantId, MemberId, EndsOn)`; `CheckIns` partitioned by month on `At`, so its unique key is `(TenantId, DeviceId, DeviceEventId, At)` (a partitioned table's unique key must hold the partition column; the device resends the same `At`); p95 under 150 ms |
| Twice / parallel: the device retries the same event after a timeout | Insert on the unique `(TenantId, DeviceId, DeviceEventId, At)` conflicts; the stored decision is returned, no second visit, no second credit |
| Two turnstiles read the same card at the same second | The anti-passback conditional update lets one pass; the other is `Denied ANTI_PASSBACK` |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TDecision = { Result: "Allowed" | "Denied"; Reason: string | null }

export async function DecideAccess(Device: { Id: string; TenantId: string; BranchId: string }, CardUid: string, EventId: string, At: Date, Today: string) {
  return db.transaction(async (Tx): Promise<TDecision> => {
    const [Slot] = await Tx.insert(CheckIns).values({
      TenantId: Device.TenantId, DeviceId: Device.Id, DeviceEventId: EventId, BranchId: Device.BranchId, At, Result: "Pending",
    }).onConflictDoNothing().returning({ Id: CheckIns.Id })
    if (!Slot) {
      const [Old] = await Tx.select({ Result: CheckIns.Result, Reason: CheckIns.Reason }).from(CheckIns)
        .where(and(eq(CheckIns.TenantId, Device.TenantId), eq(CheckIns.DeviceId, Device.Id), eq(CheckIns.DeviceEventId, EventId)))
      return { Result: Old.Result === "Allowed" ? "Allowed" : "Denied", Reason: Old.Reason }
    }
    const [M] = await Tx.select({
      MemberId: Members.Id, BlockedAt: Members.BlockedAt, MembershipId: Memberships.Id,
      Unpaid: sql<boolean>`${Memberships.PaidMinor} < ${Memberships.PriceMinor} AND COALESCE(${Memberships.BalanceDueOn} < ${Today}::date, true)`,
      Frozen: sql<boolean>`EXISTS (SELECT 1 FROM "MembershipFreezes" F WHERE F."TenantId" = ${Memberships.TenantId} AND F."MembershipId" = ${Memberships.Id} AND F."Status" = 'Active' AND ${Today}::date BETWEEN F."FromDate" AND F."ToDate")`,
    }).from(Members)
      .leftJoin(Memberships, and(eq(Memberships.TenantId, Members.TenantId), eq(Memberships.MemberId, Members.Id), eq(Memberships.Status, "Active"),
        lte(Memberships.StartsOn, Today), gte(Memberships.EndsOn, Today)))
      .where(and(eq(Members.TenantId, Device.TenantId), eq(Members.CardUid, CardUid)))
      .limit(1)
    let Reason: string | null = !M ? "UNKNOWN_CREDENTIAL" : M.BlockedAt ? "MEMBER_BLOCKED" : !M.MembershipId ? "NO_ACTIVE_MEMBERSHIP"
      : M.Frozen ? "FROZEN" : M.Unpaid ? "UNPAID_BALANCE" : null
    if (!Reason && M) {
      const Passed = await Tx.update(Members).set({ LastEntryAt: At })
        .where(and(eq(Members.TenantId, Device.TenantId), eq(Members.Id, M.MemberId),
          or(isNull(Members.LastEntryAt), lt(Members.LastEntryAt, new Date(At.getTime() - 10 * 60_000)))))
        .returning({ Id: Members.Id })
      if (!Passed.length) Reason = "ANTI_PASSBACK"
    }
    const Result = Reason ? "Denied" : "Allowed"
    await Tx.update(CheckIns).set({ Result, Reason, MemberId: M?.MemberId ?? null, MembershipId: M?.MembershipId ?? null })
      .where(and(eq(CheckIns.TenantId, Device.TenantId), eq(CheckIns.Id, Slot.Id)))
    return { Result, Reason }
  })
}
```

The `Pending` row is inserted first, so a parallel retry of the same event waits on the unique index and then reads the committed decision. `UNPAID_BALANCE` fires only for a deposit-activated membership past its `BalanceDueOn` (`domains/memberships/renewal-dunning.md`). Branch, plan hours and daily-limit checks slot in before anti-passback in the same order as the rules; `Today` is the Cairo date of `At`. Typechecked against drizzle-orm 0.45 (`tsc --strict`). Run against PostgreSQL 16: three events for one card at once gave one `Allowed` and two `ANTI_PASSBACK`, and a replayed event returned its stored answer.

Other stacks: the same single query and unique device event key; hardware vendors' SDKs only send the credential and act on the answer.

## Verify

- [ ] `[M]` A card of tenant A at tenant B's device is `Denied UNKNOWN_CREDENTIAL`, and a denied attempt leaves a `CheckIns` row.
- [ ] `[M]` Replaying one device event 5 times gives one row and the same answer.
- [ ] `[S]` Two parallel reads of one card: one `Allowed`, one `ANTI_PASSBACK`.
- [ ] `[S]` A QR code older than 90 seconds is refused.
- [ ] `[A]` 400 offline events uploaded twice create 400 rows and debit credits once each.

## Pitfalls

- **QR holding the plain member id** → screenshots shared between friends → rotating HMAC code.
- **Denials returned as `403`** → devices retry or show "error" instead of the reason → `200` with `Result` and `Reason`.
- **Status flipped to `Expired` by a nightly job** → members locked out or let in when the job is late → dates checked at the gate.
- **Branch id trusted from the device body** → a stolen key opens every branch → branch from the device row.

## Related

`domains/memberships/plans-freezes.md` · `domains/memberships/session-credit-packages.md` · `domains/memberships/class-bookings.md` · `backend/auth/api-keys.md` · `mobile/kiosk-tablets.md` · `backend/data/time-zones.md`
