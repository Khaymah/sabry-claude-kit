# Proof of delivery

- **Situation:** proving a parcel was delivered: OTP code the customer tells the driver, photo of the parcel at the door, signature on the phone, delivered to someone else (guard, neighbour), failed delivery attempts, "customer says he never received it".
- **Skip when:** a third-party courier owns delivery and we only receive its status (`domains/commerce/shipping.md`).
- **Decision:** `Delivered` is accepted only with the proof the delivery's policy requires (OTP, photo, signature, or a set of them), checked on the server and stored as an immutable `DeliveryProofs` row in the same transaction as the status change; a failed attempt is a recorded attempt with a reason code and evidence, never just a status.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Photo or signature on delivery, failed attempts with a reason |
| Standard | Customer OTP for prepaid or high-value orders, max attempts, evidence for disputes |
| Advanced | Geofence check on the proof, ID check for age-restricted goods, proof retention and redaction policy |

## Rules

### Minimum — always, never cut

- The required proof is decided by the server from the delivery (`ProofPolicy`: amount, prepaid vs COD, category), never from a flag the driver app sends.
- Photos and signatures upload to private object storage first (`backend/files/uploads.md`); the `Delivered` call references the upload ids, and the server checks they exist, belong to this delivery and were uploaded by this driver.
- `DeliveryProofs(DeliveryId, Kind, FileId, OtpVerifiedAt, RecipientName, RecipientRelation, Lat, Lng, CapturedAt)` is insert-only; a wrong proof is corrected by a new row with a reason, never an update.
- Every query and UPDATE on deliveries, proofs and attempts carries `TenantId`, and driver endpoints also `DriverId = caller`; another driver's delivery → 404. Edge bounds: at most 5 proofs per call, `RecipientName` ≤ 100 chars, `CapturedAt` not in the future nor older than 72 h, OTP exactly 6 digits, collected amount 0 to 10^8 piasters. The OTP and its hash are never logged.
- A failed attempt requires a reason from a fixed list (`CustomerNotAnswering`, `WrongAddress`, `Refused`, `Closed`, `NoCash`, `Other` with text; plus `CustomerRescheduled` and `NotAttempted` from `domains/logistics/delivery-attempts-rescheduling.md`, `NotCollected` from `domains/logistics/pickup-points-lockers.md` and `QualityRejected` from `domains/logistics/cold-chain.md`, which those flows write) and, for `CustomerNotAnswering`, a call log or photo of the door.

### Standard — adds

- Delivery OTP: 6 digits from a CSPRNG as in `backend/auth/otp.md`, stored hashed, sent to the customer when the delivery goes `OutForDelivery`, valid until a final state; max 5 wrong tries, then locked and the supervisor can unlock (rules from `backend/auth/otp.md`, minus the short expiry).
- The OTP is verified server-side together with the status change in one transaction; the driver app never receives the code or its hash.
- Resend OTP is rate limited (3 per delivery) and goes to the phone on the order, never to a number typed by the driver.
- Attempts are rows `DeliveryAttempts(DeliveryId, AttemptNo, Outcome, Reason, OccurredAt)` with unique `(TenantId, DeliveryId, AttemptNo)`; after `MaxAttempts` (default 3, config per tenant) the delivery moves to `ReturnedToHub` instead of another attempt.
- COD with OTP: cash collected is recorded in the same transaction as `Delivered` (`domains/logistics/cod-settlement.md`).
- Proof media is served only to staff and the customer of that order through short-lived signed URLs.

### Advanced — adds

- Store the device location with the proof; distance from the drop point over a threshold (default 300 m) flags the delivery for review, it does not block it.
- Age or ID check: record the ID type and last 4 digits only, never a photo of the ID unless the law requires it.
- Proof media is deleted after the dispute window (default 90 days) by a retention job; the proof row keeps a hash of the file.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Driver marks `Delivered` without the required OTP | `422 PROOF_REQUIRED` (default code; keep the project's) listing the missing kinds; status unchanged |
| Wrong OTP 5 times | Locked; 6th try `423 OTP_LOCKED` even with the right code; supervisor unlock is audited |
| Photo upload id belongs to another delivery or another driver | `422 PROOF_INVALID`; no status change |
| Customer not home, neighbour receives it | Allowed only if the policy permits; `RecipientName` and `RecipientRelation` required plus photo; OTP-required deliveries cannot be handed to a third party |
| Phone offline at the door; proof captured and synced 2 hours later | Proof and `Delivered` posted together with the device `CapturedAt`; OTP verification happens on sync and fails if the code was regenerated meanwhile |
| Third failed attempt | Attempt stored, delivery moves to `ReturnedToHub` (or awaiting return pickup); a fourth attempt is `409 MAX_ATTEMPTS_REACHED` |
| Customer refuses a COD parcel | Attempt with `Refused`; no cash recorded; parcel goes back to hub |
| Customer claims non-delivery a week later | Support sees photo, signature, location and OTP time; the claim opens a dispute record, the proof is never edited |
| Driver posts `Delivered` for a delivery assigned to another driver or tenant | `404 DELIVERY_NOT_FOUND`; the locked lookup filters `TenantId` and `DriverId` |
| Twenty parallel `Delivered` calls with guessed OTPs | Serialised on the row lock; each wrong guess commits its increment before the next reads the count, so the sixth and later get `423 OTP_LOCKED` |
| Data at 100×: 5M proof photos | Files in object storage, rows hold ids; old media moved to cold storage or deleted by retention; no blobs in Postgres |
| Twice / parallel: driver taps `Delivered` twice with the same OTP | First verifies and finalises; the second finds the delivery final and returns 200 with the same state, no second proof row |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ConfirmDelivered(TenantId: string, DriverId: string, Input: TConfirmInput, Now: Date) {
  const Result = await db.transaction(async (Tx) => {
    const [D] = await Tx.select().from(Deliveries)
      .where(and(eq(Deliveries.Id, Input.DeliveryId), eq(Deliveries.TenantId, TenantId), eq(Deliveries.DriverId, DriverId))).for("update")
    if (!D) throw new AppError("DELIVERY_NOT_FOUND", 404)
    if (D.Status === "Delivered") return { Delivery: D }
    const Required = RequiredProofs(D)
    const Missing = Required.filter((K) => !Input.Proofs.some((P) => P.Kind === K))
    if (Missing.length) throw new AppError("PROOF_REQUIRED", 422, { Missing })
    if (Required.includes("Otp")) {
      if (D.OtpFailedCount >= 5) throw new AppError("OTP_LOCKED", 423)
      if (!(await VerifyHash(Input.Otp ?? "", D.OtpHash))) {
        await Tx.update(Deliveries).set({ OtpFailedCount: sql`${Deliveries.OtpFailedCount} + 1` })
          .where(and(eq(Deliveries.Id, D.Id), eq(Deliveries.TenantId, TenantId)))
        return { WrongOtp: true }
      }
    }
    await AssertUploadsOwned(Tx, TenantId, DriverId, D.Id, Input.Proofs)
    if (D.CodAmountMinor > 0n) await RecordCodCollection(Tx, TenantId, DriverId, D, Input.CollectedMinor)
    await Tx.insert(DeliveryProofs).values(Input.Proofs.map((P) => ({ TenantId, DeliveryId: D.Id, Kind: P.Kind, FileId: P.FileId, CapturedAt: P.CapturedAt, OtpVerifiedAt: P.Kind === "Otp" ? Now : null })))
    const [Done] = await Tx.update(Deliveries).set({ Status: "Delivered", StatusRank: 7, DeliveredAt: Now })
      .where(and(eq(Deliveries.Id, D.Id), eq(Deliveries.TenantId, TenantId), eq(Deliveries.Status, D.Status))).returning()
    return { Delivery: Done }
  })
  if (Result.WrongOtp) throw new AppError("OTP_INVALID", 422)
  return Result.Delivery
}
```

`RecordCodCollection` writes the `Collected` cash entry of `domains/logistics/cod-settlement.md` (unique per delivery) in this transaction; the `DeliveryEvents` row and outbox row of `domains/logistics/tracking-status.md` are written by the same transaction (left out here). A wrong OTP increments the counter under the row lock and returns instead of throwing, so the increment commits before the error is raised: thrown inside the transaction it would roll back (unlimited guesses), and incremented after the lock is released, parallel requests could all read the same count and guess past the limit.

Other stacks: same order of checks; the failed-try counter must survive the rejection.

## Verify

- [ ] `[M]` `Delivered` without the policy's proof is rejected; the driver app cannot lower the policy.
- [ ] `[M]` A proof row cannot be updated or deleted by the app role.
- [ ] `[S]` Five wrong OTPs lock the delivery; the right code afterwards is still refused.
- [ ] `[S]` The third failed attempt moves the delivery to `ReturnedToHub`; a fourth is 409.
- [ ] `[A]` Proof media older than the retention window is gone; the row keeps the hash.

## Pitfalls

- **Proof policy sent by the app** → drivers skip OTP → server decides.
- **OTP counter incremented inside the transaction that throws, or after the lock is released** → unlimited or parallel guesses → increment under the lock and commit before raising the error.
- **Proof photos on a public bucket URL** → customers' doors and faces exposed → private, signed URLs.

## Related

`domains/logistics/tracking-status.md` · `domains/logistics/cod-settlement.md` · `backend/auth/otp.md` · `backend/files/uploads.md` · `backend/data/data-retention.md` · `domains/marketplace/disputes.md`
