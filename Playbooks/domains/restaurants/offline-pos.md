# Offline POS and sync

- **Situation:** the POS must keep selling when the internet drops (النت فصل), terminals store orders locally and sync later, two terminals edit the same table offline, duplicate orders after sync, receipt numbers while offline, "الاوردرات اتكررت بعد ما النت رجع".
- **Skip when:** terminals are always online (a LAN server in the branch counts as online if the terminals talk only to it); then the normal request flow plus idempotency keys is enough.
- **Decision:** the terminal is the author of its own records: it generates UUIDv7 ids for orders, lines, payments and voids, records every change as an operation in a local append-only outbox with a per-device sequence, and pushes operations in order; the server applies each operation idempotently by its id (insert, or compare and ignore), returns a per-operation result, and resolves conflicts by fixed rules instead of last-write-wins on whole records. What can be done offline, price and approval rules offline, and the receipt numbering scheme the owner states win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Short outages: queue sales locally and push when back |
| Standard | Multi-terminal branches, voids and payments offline, receipt numbers offline |
| Advanced | Hours offline, a branch-local hub between terminals and cloud, central menu and price pushes |

## Rules

### Minimum — always, never cut

- Ids are generated on the device (UUIDv7); the server never re-keys a record. Every table synced from devices has the client id as primary key or unique.
- Each operation (`CreateOrder`, `AddLine`, `VoidLine`, `AddPayment`, `CloseOrder`) carries `OpId`, `DeviceId`, `DeviceSeq`, `DeviceTime`, and its payload. The server stores `SyncedOps (OpId PK, DeviceId, DeviceSeq, PayloadHash, Result)`.
- Applying an op: insert into `SyncedOps` first; on conflict with the same hash return the stored result; with a different hash → `409 OP_CONFLICT` (a client bug, logged) (`backend/reliability/idempotency.md`).
- Devices are registered per branch with a revocable token; ops from a revoked or other-branch device → `403`; every op is checked against the device's `TenantId` and `BranchId`, never the payload's.
- A push carries at most 200 ops and each op payload at most 16 KB, validated by the op's schema before it is applied; larger pushes are `400 VALIDATION_FAILED` (`too_big`, `Max: 200`).
- Money is never created offline from nothing: offline payments are recorded as tenders taken (cash in the drawer, card slip from a standalone terminal), not as online charges.

### Standard — adds

- Ops are pushed in `DeviceSeq` order per device; the server processes a device's batch sequentially and stops at the first failing op, returning `{ AppliedUpTo, Failed: { OpId, Code } }`; the device retries from there. A business rejection (4xx) is stored as the op's result, so the device moves on and shows it to staff.
- Two timestamps on every record: `DeviceTime` (when the cashier did it) and `ReceivedAt` (server). Business date comes from the shift, not from either clock; device clock skew over 5 minutes is flagged.
- Prices offline: the terminal prices from its cached menu version; the server accepts the device's price if that version was valid at `DeviceTime` (owner rule), and flags lines priced from an expired version for review instead of rejecting a sale already paid.
- Conflicts: lines are append-only so two devices adding to one order merge naturally; a line voided on one device and edited on another → the void wins; two devices opening an order on the same table offline → both orders kept, the second flagged `TableConflict` for staff to merge (`domains/restaurants/pos-orders.md`); close after close → the second is a no-op.
- Stock: offline sales are applied on sync even if stock goes negative; negative rows are flagged, never used to reject a completed sale (`domains/restaurants/recipes-stock.md`).
- Receipt numbers offline come from a block reserved per device (`domains/restaurants/receipts.md`); the device never invents a branch-wide number.
- Manager approval offline: the device verifies against a cached hash of manager PINs, refreshed on each sync and invalidated when a manager is removed; the server re-checks the approver's role at sync and flags (not reverses) approvals by revoked users.

### Advanced — adds

- A branch hub (a small local server) serves terminals on the LAN and syncs to the cloud with the same op protocol, so terminals stay consistent with each other during outages.
- Central menu and price changes are pushed as versioned snapshots; a device refuses to start a shift with a menu older than N days.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Network drops after the server applied a batch but before the response | Device resends; every op hits `SyncedOps` and returns the stored result; no duplicate orders |
| Same `OpId` resent with a different payload | `409 OP_CONFLICT`, logged with both hashes; the first stays |
| Op 57 of 100 fails validation (deleted item) | Ops 1–56 applied; 57 stored as rejected with its code; device shows it and continues from 58 |
| Terminal clock set to 2024 | Records keep `DeviceTime` but business date comes from the open shift; skew alert raised |
| Two offline terminals both open table 5 | Two orders; on sync the second is flagged `TableConflict`; staff merge |
| Item voided on terminal A while terminal B added a modifier to the same line | Void wins; B's change is recorded as rejected with `LINE_VOIDED` |
| Sale priced at last week's menu version during a 3-hour outage | Accepted with the device price, flagged `StalePrice` for review |
| Device token of branch A pushes an op whose payload names branch B or another tenant's order id | Applied with the device's own `TenantId` and `BranchId`; the foreign order id is not found there: op stored as rejected `NOT_FOUND`, nothing leaks |
| Device stolen and revoked while holding unsynced sales | Its later sync is rejected (403); the owner's process decides recovery from the device export |
| Data at 100×: 40 terminals reconnect at once with 2,000 ops each | Per-device sequential processing in a queue; batches of 200 ops; `SyncedOps` one table, not partitioned (a partitioned table's unique key must hold the partition column, which would break the op dedupe), old rows deleted in batches |
| Twice / parallel: the same device syncs from two tabs or a retry overlaps the first push | Per-device advisory lock (`pg_advisory_xact_lock` on `DeviceId`) per op: the second push waits, then finds each op already in `SyncedOps` and returns the stored results |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ApplyOps(Device: TDevice, Ops: TOp[]) {
  if (Ops.length > 200) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Ops", Code: "too_big", Params: { Max: 200 } }])
  let AppliedUpTo = 0
  for (const Op of Ops.sort((A, B) => A.DeviceSeq - B.DeviceSeq)) {
    const Hash = Sha256(JSON.stringify(Op.Payload))
    await db.transaction(async (Tx) => {
      await Tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${Device.Id}))`)
      const [Claimed] = await Tx.insert(SyncedOps)
        .values({ OpId: Op.OpId, DeviceId: Device.Id, DeviceSeq: Op.DeviceSeq, PayloadHash: Hash, TenantId: Device.TenantId })
        .onConflictDoNothing().returning()
      if (!Claimed) {
        const [Prev] = await Tx.select().from(SyncedOps).where(and(eq(SyncedOps.TenantId, Device.TenantId), eq(SyncedOps.OpId, Op.OpId)))
        if (!Prev || Prev.PayloadHash !== Hash) throw new AppError("OP_CONFLICT", 409, { OpId: Op.OpId })
        return Prev.Result
      }
      const Outcome = await Tx.transaction((Sp) => ApplyOne(Sp, Device, Op))
        .catch((E) => (E instanceof AppError && E.Status < 500 ? { Rejected: E.Code } : Promise.reject(E)))
      await Tx.update(SyncedOps).set({ Result: Outcome }).where(and(eq(SyncedOps.TenantId, Device.TenantId), eq(SyncedOps.OpId, Op.OpId)))
      return Outcome
    })
    AppliedUpTo = Op.DeviceSeq
  }
  return { AppliedUpTo }
}
```

`ApplyOne` uses the device's `TenantId` and `BranchId` for every write. It runs in a savepoint, so a business rejection rolls back only that op's changes while the claim and its stored rejection commit; a 5xx rolls back the whole op and the device retries it.

## Verify

- [ ] `[M]` Replaying a full device batch three times leaves one copy of every order, line and payment.
- [ ] `[M]` An op whose payload claims another branch is applied to the device's branch or rejected, never to the claimed one.
- [ ] `[S]` A rejected op in the middle of a batch does not block the ops after it.
- [ ] `[S]` Two devices offline on one table produce two orders and a conflict flag.
- [ ] `[A]` A hub outage test: terminals keep consistent table state and sync once to the cloud.

## Pitfalls

- **Server-generated ids for offline records** → retries create duplicates → device UUIDs.
- **Last-write-wins on whole orders** → lines from one terminal vanish → append-only ops with rules.
- **Rejecting a paid offline sale because the price changed** → cash in the drawer with no order → accept and flag.
- **Device time as the business date** → sales on the wrong day → the shift's date.

## Related

`backend/reliability/idempotency.md` · `frontend/optimistic-ui.md` · `domains/restaurants/pos-orders.md` · `domains/restaurants/receipts.md` · `domains/restaurants/cash-drawer-shifts.md` · `backend/data/concurrency.md`
