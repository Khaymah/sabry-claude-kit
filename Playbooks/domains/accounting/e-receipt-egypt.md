# E-receipts for POS (Egypt)

- **Situation:** B2C sales at a cashier or POS that must be reported to the Egyptian Tax Authority e-receipt system, "الايصال الالكتروني", POS working offline, receipt numbering per device, return receipts, receipts that never reached the authority.
- **Skip when:** the tenant is not in scope for e-receipts yet, or a certified POS vendor submits for it (then store its reference and status). B2B invoices use `domains/accounting/e-invoice-egypt.md`; VAT computation per line is `domains/billing/vat-egypt.md`.
- **Decision:** the POS issues a receipt locally even offline, numbered from its own per-device gapless series and stored in a durable local queue; the server accepts uploads idempotently by `(DeviceId, ReceiptNumber)` and a background job submits them to the authority, recording its UUID and status. Endpoints, document version, required buyer fields, thresholds, hashing/chaining rules and submission deadlines are configuration verified against the current ETA documentation, never constants. The owner's operational rules and the project's existing conventions win over the defaults here. This is engineering guidance, not tax advice.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One branch, always-online POS, receipts submitted by the server right after the sale |
| Standard | Offline-capable POS, per-device series, sync queue, returns, monitoring |
| Advanced | Many branches and devices, device fleet management, high volume, end-of-day reconciliation with the authority |

## Rules

### Minimum — always, never cut

- A sale is never blocked by the authority being unreachable: the receipt is printed and queued, and submission catches up.
- Each POS device is registered (`PosDevices (Id, TenantId, BranchId, SerialNumber, Series, LastNumber, Status)`); a receipt number is `Series` + a per-device counter, gapless, assigned in the same local transaction that saves the sale.
- Server table `EReceipts (Id, TenantId, DeviceId, ReceiptNumber, IssuedAt, Payload, PayloadHash, Status, AuthorityUuid, LastError, ReceivedAt)` with unique `(TenantId, DeviceId, ReceiptNumber)`; uploading the same receipt twice is a no-op returning the stored status.
- Same key with a different `PayloadHash` → that receipt is rejected (listed in the batch response's `Conflicts`; 409 when it is the only receipt uploaded) and an alert fires: a device reused a number, which is a bug or tampering.
- Amounts in integer piasters, VAT per line as in `domains/billing/vat-egypt.md`; the receipt stores what was printed and is never recomputed.
- Device credentials are per device and revocable; the server checks the device belongs to the tenant (`backend/data/multi-tenancy.md`).

### Standard — adds

- Local queue on the device (SQLite or IndexedDB) survives restarts; sync sends receipts in number order, in batches, and marks them synced only after the server acknowledges each key.
- A reinstalled or replaced device is a new device with a new series; the old series is closed at its last synced number. Never reset a counter.
- If the spec requires a locally computed receipt id or a hash chained to the previous receipt, it is computed on the device at issue, per device and in number order, using the configured algorithm and version; the server verifies the chain on upload and alerts on a break.
- Issue time is the device clock at sale, checked on upload against server time; a skew beyond the configured limit (default 10 minutes) is accepted but flagged for review, and devices sync time on every connection.
- Return receipts reference the original receipt's number and authority id; a return of a receipt not yet accepted waits until the original is accepted.
- Submission job: claims receipts with a conditional status update, sends in configured batch sizes, handles per-receipt results, retries with backoff (`backend/reliability/background-jobs.md`); a timeout is resolved by a lookup before resending (`domains/accounting/e-invoice-egypt.md`).
- Monitoring: receipts older than the configured deadline and still not accepted, devices that have not synced for N hours, and per-branch counts alert finance.

### Advanced — adds

- End of day per branch: count and total of issued receipts per device equals the server's accepted count and total; differences listed by number range.
- Device fleet: remote disable of a lost device; its unsynced receipts are reported as at risk.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Internet down for 6 hours at a branch | Sales continue with local numbers; queue syncs in order when back; deadline alerts only if the configured window passes |
| Device uploads receipt 1041 twice after a flaky connection | Second upload returns the stored status; one row |
| Device sends 1041 with a different total than the stored 1041 | Rejected: 1041 is listed in `Conflicts` (409 if it was uploaded alone), never in `Accepted`; alert; both payloads kept for investigation |
| POS app reinstalled and starts again at 1 | Blocked: the device must register as new and get a new series; the server rejects receipts for a closed series |
| Gap: server has 1040 and 1042, never 1041 | Alert "missing receipt in series"; the device is asked to resend; never auto-filled |
| Device clock set to last year | Upload flagged for skew; the receipt is still recorded with the device time and the server time side by side |
| Sale at 23:58 Cairo, synced 00:20 next day | Belongs to the day of `IssuedAt` in `Africa/Cairo`, not the sync day |
| Return of an item from a receipt still `Pending` at the authority | Return receipt queued with `OriginalNotAccepted`; submitted after the original |
| Old rows: sales from before e-receipts went live | Marked `NotRequired`; never submitted retroactively without the owner's choice |
| Data at 100×: 300 devices, 1M receipts a day (about 12/s, peaks of 200/s) | Uploads batched up to 500 per request; one multi-row insert with `ON CONFLICT DO NOTHING` and one hash comparison query per batch; submission claims through a partial index `(TenantId, ReceivedAt) WHERE "Status" = 'Queued'`; submission jobs partitioned by tenant and branch |
| Upload signed with a revoked device's credential, or a body of 50 MB | `403` for the revoked device; `413` from the body limit before any JSON is parsed |
| Twice / parallel: two submission workers pick the same receipts | Conditional `UPDATE … WHERE "Status" = 'Queued'` claims each once; the other gets none |

## Example — Standard, Bun + Hono + Drizzle

```ts
const ReceiptUpload = z.object({
  ReceiptNumber: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  IssuedAt: z.string().datetime(),
  PayloadHash: z.string().regex(/^[0-9a-f]{64}$/),
  Payload: z.record(z.string(), z.unknown()),
}).refine((R) => Sha256Hex(CanonicalJson(R.Payload)) === R.PayloadHash, { message: "PAYLOAD_HASH_MISMATCH" })

App.post("/pos/receipts", bodyLimit({ maxSize: 2 * 1024 * 1024 }), RequireDevice, zValidator("json", z.array(ReceiptUpload).min(1).max(500)), async (C) => {
  const { TenantId, DeviceId } = C.get("Device")
  const Rows = C.req.valid("json")
  const Inserted = await db.insert(EReceipts).values(Rows.map((R) => ({ ...R, TenantId, DeviceId, IssuedAt: new Date(R.IssuedAt), Status: "Queued" })))
    .onConflictDoNothing({ target: [EReceipts.TenantId, EReceipts.DeviceId, EReceipts.ReceiptNumber] })
    .returning({ ReceiptNumber: EReceipts.ReceiptNumber })
  const New = new Set(Inserted.map((R) => R.ReceiptNumber))
  const Existing = Rows.filter((R) => !New.has(R.ReceiptNumber))
  const Conflicts = await FindHashMismatches(TenantId, DeviceId, Existing)
  if (Conflicts.length) await AlertReceiptConflict(TenantId, DeviceId, Conflicts)
  return C.json({ Accepted: [...New, ...Existing.map((R) => R.ReceiptNumber)].filter((N) => !Conflicts.includes(N)), Conflicts })
})
```

The server recomputes the hash from the canonical payload, so a device cannot store one payload under another's hash and slip past the conflict check; the body is capped at 2 MB before parsing. `RequireDevice` authenticates the device credential, loads its tenant from the device row (never from the body) and rejects a revoked device or closed series with `403`. The device treats a number as synced only when it appears in `Accepted`; conflicts stay in its queue for support.

## Verify

- [ ] `[M]` Uploading the same batch twice leaves the row count unchanged.
- [ ] `[M]` A sale completes with the network off and appears on the server after reconnecting.
- [ ] `[S]` A reinstalled device cannot reuse its old series.
- [ ] `[S]` A missing number in a series raises an alert within one sync cycle.
- [ ] `[A]` End-of-day totals per device match the authority's accepted totals.

## Pitfalls

- **Central counter for offline devices** → sales stop when offline or numbers collide → per-device series.
- **Marking a receipt synced before the server acknowledges** → lost receipts → ack per key.
- **Calling the authority from the POS during the sale** → checkout hangs on their outage → queue and submit in the background.

## Related

`domains/accounting/e-invoice-egypt.md` · `domains/billing/vat-egypt.md` · `backend/reliability/idempotency.md` · `backend/reliability/background-jobs.md` · `backend/data/time-zones.md`
