# Unit handover and snagging

- **Situation:** delivering units to buyers (استلام الوحدة): handover appointments, inspection checklist, snags (ملاحظات التشطيب / عيوب), contractor fixes and re-inspection, meter readings and keys, the buyer's sign-off, "العميل رافض يستلم".
- **Skip when:** defects reported after sign-off: they are warranty maintenance tickets (`domains/real-estate/maintenance-requests.md`).
- **Decision:** a handover runs against a versioned checklist template snapshotted when inspection starts; every failed item becomes a `Snags` row with its own state machine (`Open → Fixed → Verified`, or `Rejected` back to `Open`), and sign-off is one guarded transaction that checks the release conditions (dues cleared, no blocking snags, readings and keys recorded) and writes an immutable signed record whose date starts the warranty. Checklist items, blocking severities and release conditions the owner states win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few units, paper checklist, sign-off recorded in the app |
| Standard | Inspector app, snags with photos, contractor fixes, release conditions |
| Advanced | Thousands of units per phase, offline inspection on site, contractor portals and back-charges |

## Rules

### Minimum — always, never cut

- `Handovers (TenantId, UnitId, ContractId, Status, ScheduledAt, SignedAt, SignedBy)`; one active handover per unit (partial unique index).
- Sign-off checks, in its transaction: contract `Signed` or `Amended`, all installments due on or before handover cleared (including the maintenance deposit) (`domains/real-estate/payment-plans.md`), no open snag with a blocking severity. Failing any → `409` with the list of reasons.
- After `Signed`, the handover, its checklist answers and the signed snag list are read-only; corrections are new rows with a reason.
- Every action is attributed and audited (`backend/data/audit-log.md`).
- The signer is checked on the server against the parties of the contract's current version; a user who is not a party gets `404`. `Snags` carries `TenantId` and every snag query and update filters by it.

### Standard — adds

- `ChecklistTemplates (Version)`; starting inspection copies the items into `HandoverItems (HandoverId, ItemKey, Area, Result, Note)`; template changes never touch in-progress handovers.
- A `Fail` result requires at least one photo and a severity (`Blocking`, `Major`, `Minor`) and creates a `Snags (HandoverId, ItemKey, Area, Severity, Trade, ContractorId, Status, Version)` row.
- Snag transitions: contractor `Open → Fixed` with an after-photo; inspector `Fixed → Verified` or `Fixed → Open` (rejected) with a note. Inspector and contractor cannot be the same user.
- The buyer may sign with open `Minor`/`Major` snags if the owner allows; the open list is attached to the signed record and the snags continue to `Verified` after handover.
- Meter readings (electricity, water, gas) and key counts are required fields at sign-off; readings are integers in the meter's unit, `0`–`999,999,999`; key counts `0`–`50`.
- `SignedAt` (Cairo date) is the warranty start and the delivery-installment due date if it was pending (`domains/real-estate/payment-plans.md`).
- A refused handover is `Refused` with the buyer's reasons; a new appointment is a new attempt row, the history stays.

### Advanced — adds

- Offline inspection: the app records items and photos with client-generated ids and syncs later; sync is idempotent by id (`domains/restaurants/offline-pos.md` for the sync pattern).
- Contractor back-charges: snags caused by a contractor and fixed by another create cost rows against the first contractor's account.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Sign-off with installment 12 due yesterday and its cheque still `Deposited` | `409 HANDOVER_BLOCKED` with reason `DuesNotCleared` |
| Sign-off with one `Blocking` snag `Fixed` but not `Verified` | Blocked; only `Verified` releases a blocking snag |
| Template v3 published while 40 handovers are in progress | They keep v2 items; new inspections use v3 |
| Inspector marks an item `Fail` without a photo | `400` |
| Contractor marks a snag `Fixed`, inspector rejects | Back to `Open` with a note; `RejectCount` increments; history kept |
| Buyer signs with 3 minor snags | Allowed by owner rule; the 3 snags are listed on the signed record and stay trackable |
| Defect found the day after sign-off | Not a snag: a warranty maintenance ticket, payer Developer |
| Data at 100×: 3,000 units in a phase, 120 items each, 8 photos per failed item | Items paged per handover; photos uploaded directly to storage with signed URLs; dashboard counts from indexed `(HandoverId, Status)` |
| A buyer of another unit posts sign-off for this handover id | Not a party of the contract: `404 HANDOVER_NOT_FOUND`, nothing signed |
| Twice / parallel: two inspectors update the same snag | `Version` guard: the second save gets `409 EDIT_CONFLICT` with the current state |
| Twice / parallel: sign-off submitted twice (double tap) | Guarded `UPDATE … WHERE "Status" = 'ReadyToSign'`: one signed record; second returns it |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function SignHandover(TenantId: string, HandoverId: string, BuyerId: string, Readings: TReadings) {
  return db.transaction(async (Tx) => {
    const [H] = await Tx.select().from(Handovers)
      .where(and(eq(Handovers.TenantId, TenantId), eq(Handovers.Id, HandoverId))).for("update")
    if (!H) throw new AppError("HANDOVER_NOT_FOUND", 404)
    if (H.Status === "Signed") return H
    const Reasons: string[] = []
    if (!(await IsContractParty(Tx, TenantId, H.ContractId, BuyerId))) throw new AppError("HANDOVER_NOT_FOUND", 404)
    if (await CountUnclearedDue(Tx, TenantId, H.ContractId, sql`CURRENT_DATE`) > 0) Reasons.push("DuesNotCleared")
    const [Blocking] = await Tx.select({ N: count() }).from(Snags)
      .where(and(eq(Snags.TenantId, TenantId), eq(Snags.HandoverId, HandoverId), eq(Snags.Severity, "Blocking"), ne(Snags.Status, "Verified")))
    if (Blocking.N > 0) Reasons.push("BlockingSnagsOpen")
    if (Reasons.length) throw new AppError("HANDOVER_BLOCKED", 409, { Reasons })
    const [Signed] = await Tx.update(Handovers)
      .set({ Status: "Signed", SignedAt: sql`now()`, SignedBy: BuyerId, Readings })
      .where(and(eq(Handovers.TenantId, TenantId), eq(Handovers.Id, HandoverId), eq(Handovers.Status, "ReadyToSign")))
      .returning()
    if (!Signed) throw new AppError("HANDOVER_NOT_READY", 409)
    const [Unit] = await Tx.update(Units).set({ Status: "Handed" })
      .where(and(eq(Units.TenantId, TenantId), eq(Units.Id, H.UnitId), eq(Units.Status, "Contracted"))).returning({ Id: Units.Id })
    if (!Unit) throw new AppError("UNIT_NOT_AVAILABLE", 409)
    return Signed
  })
}
```

`CURRENT_DATE` stands for today in `Africa/Cairo`; pass it from the injected clock in real code.

## Verify

- [ ] `[M]` Sign-off fails with uncleared due installments and with an unverified blocking snag.
- [ ] `[M]` Signed handovers reject edits to items and readings.
- [ ] `[S]` A template change does not alter in-progress handovers.
- [ ] `[S]` A `Fail` without a photo returns 400.
- [ ] `[A]` Syncing the same offline inspection twice creates no duplicate snags.

## Pitfalls

- **Checklist read live from the template** → finished inspections change when the template changes → snapshot items.
- **Sign-off checks in the UI only** → units handed over with unpaid dues → checks in the signing transaction.
- **Snags as free text on the handover** → nothing to assign, fix or verify → snag rows with a state machine.

## Related

`domains/real-estate/payment-plans.md` · `domains/real-estate/maintenance-requests.md` · `domains/real-estate/units-inventory.md` · `backend/files/uploads.md` · `backend/data/concurrency.md` · `backend/data/audit-log.md`
