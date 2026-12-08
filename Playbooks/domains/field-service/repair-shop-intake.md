# Repair shop intake and pickup

- **Situation:** a walk-in repair shop or service counter for phones, laptops, tablets and home appliances (صيانة موبايلات ولابتوبات، إيصال استلام): receiving the device with its charger and case, the screen already scratched, the customer's screen lock code, a diagnosis fee, a price the customer approves by phone or WhatsApp, "it will cost more than we said", "my photos are gone", the customer lost the receipt or sends his brother, devices left on the shelf for months, the same fault coming back after a week.
- **Skip when:** cars and workshop bays (`domains/automotive/workshop-job-cards.md`); technicians repairing at the customer's site (`domains/field-service/work-orders-dispatch.md`); a retailer swapping a faulty serialised unit over the counter (`domains/inventory/serial-numbers-warranty.md`).
- **Decision:** each received device is one `RepairTickets` row numbered by `NextNumber` per branch and year, with accessories, condition photos and the accepted data-loss disclaimer version recorded at intake, the screen code stored only encrypted and wiped at release, and a 6-digit claim code from a CSPRNG stored as an HMAC; work beyond the approved estimate version needs a new approval (the estimate versions of `domains/automotive/workshop-job-cards.md`), and the device leaves only by one guarded `Delivered` update that requires the claim code (attempt-limited, counted before checking), a collector name with ID digits, and nothing due. Fees, storage and warranty days, status names and codes are defaults when the project has none; abandonment and legal warranty terms are confirmed with the owner's lawyer; the encrypted code, hashed claim code, guarded release and the tenant filter stay absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One counter, a printed receipt with a ticket number, release on the receipt |
| Standard | Claim codes, estimate approval by link, diagnosis fee, condition photos, ready notices, workmanship warranty |
| Advanced | Several branches moving devices to a central lab, storage fees and abandonment, parts ordering per ticket |

## Rules

### Minimum — always, never cut

- `RepairTickets (TenantId, BranchId, Number, CustomerId, DeviceKind, Brand, Model, Serial, Fault, Status, ClaimCodeHash, ClaimFailures, PasscodeSealed, DisclaimerVersion, DueMinor, WarrantyDays, WarrantyEndsOn, Version)`; the number is `<BranchCode>-<Year>-<Seq>` from `NextNumber` with kind `Repair-<BranchCode>` (`backend/data/ids-and-numbers.md`), unique `(TenantId, Number)`.
- Customer phone through `NormalizePhone`; the serial or IMEI (15 digits, Luhn check) is stored when readable, else `Serial` is null with the reason ("لا يعمل").
- Accessories received are rows (`RepairIntakeItems`: charger, case, SIM, memory card, pen); SIM and memory cards are handed back at intake by default, and the receipt lists exactly the rows stored.
- Statuses: `Received → Diagnosing → AwaitingApproval → InRepair ⇄ WaitingParts → Ready → Delivered`, plus `ReturnedUnrepaired` (declined or not repairable) `→ Delivered`, and `Abandoned`; each move is a guarded update (`backend/workflows/state-machines.md`).
- The screen lock code is optional; when given it is sealed with `EncryptField` (`security/encryption-at-rest-key-rotation.md`), shown only to the assigned technician with an audit row, never printed, logged or sent (`security/log-scrubbing-pii.md`), and set to null at release.
- Every ticket lookup filters by `TenantId` and the staff's branches; another tenant's ticket id → `404 TICKET_NOT_FOUND`.

### Standard — adds

- Intake evidence: photos of every side with the screen on when it powers on (`backend/files/uploads.md`); a device that does not power on is marked "functions untested", so a dead speaker found later is not the shop's.
- Data-loss disclaimer: the customer accepts a dated, versioned text by signature (`frontend/signature-pad.md`) and the ticket stores `DisclaimerVersion`; a backup offer is a priced line, not a promise.
- Claim code: 6 digits from `randomInt`, stored as `HMAC-SHA256(pepper, TicketId|code)`, printed only on the customer's receipt and sent by SMS (`domains/messaging/sms.md`); the label on the device carries the number and a QR to the internal ticket, never the code (`domains/inventory/barcode-labels.md`).
- Release: the failure count rises before the code is checked (`security/brute-force-lockout.md`); 5 wrong codes → `423 CLAIM_CODE_LOCKED` until a manager unlocks after OTP to the customer's phone (`backend/auth/otp.md`); a wrong code → `400 CLAIM_CODE_INVALID`; digests compared with `timingSafeEqual` (`security/timing-attacks-comparisons.md`).
- Collector: name and the last 4 digits of the ID are stored (never a full national ID or ID photo by default, `security/personal-data.md`); a lost receipt is the customer's own ID plus an OTP to the stored phone.
- Diagnosis fee (default 100 EGP, per device kind) is charged when the customer declines the estimate or the device is not repairable, and waived when the repair is approved.
- Estimate approval by link or at the counter records the version; work or parts beyond it need a new version (`409 SUBJECT_CHANGED` for an old link, as in `domains/automotive/workshop-job-cards.md`); the invoice follows `domains/billing/quote-to-invoice.md` and raises `DueMinor`, payments lower it.
- `Ready` sends a WhatsApp notice with the amount due (`domains/messaging/whatsapp.md`) and starts the reminder schedule (`backend/workflows/reminders-escalations.md`).
- Workmanship warranty (default 90 days, per repair kind) covers the repaired fault and replaced parts from the local delivery date; a return inside it opens a new ticket linked to the first, free unless the photos show new physical or liquid damage (`domains/field-service/warranty-claims.md`).

### Advanced — adds

- Storage fee after a grace period (default 30 days from the ready notice) per day with a cap, added as an invoice line at release; the policy text is on the receipt the customer signed.
- Abandonment: after the configured period and written notices at 30, 60 and 90 days, the ticket moves to `Abandoned` for a manager's decision; nothing is sold or scrapped automatically, and the period and procedure are confirmed with the owner's lawyer.
- Transfers between a branch and a central lab are custody moves with scan in and out; the ticket's `BranchId` stays the receiving branch for release.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Phone received with a cracked back, customer later says "you broke it" | Intake photo and the signed receipt show the crack |
| Customer gives the screen code `1379` | Sealed with `EncryptField`; technician view audited; null after delivery |
| Estimate 1,200 EGP approved, technician finds a dead board needing 2,400 EGP more | New estimate version sent; nothing beyond 1,200 EGP is done until approved |
| Customer declines the estimate | `ReturnedUnrepaired`, diagnosis fee 100 EGP due before release |
| Brother collects with the claim code and his own ID | Released; his name and ID last 4 digits stored |
| Wrong claim code 5 times, then the right one | `423 CLAIM_CODE_LOCKED`; the right code is not checked until unlocked |
| Release with 300 EGP still due | `409 BALANCE_DUE { DueMinor }`; device stays |
| Same fault returns 50 days after delivery, warranty 90 days | New linked ticket, free, counted against the first technician |
| Another tenant's ticket id or a ticket of another branch at the counter | `404 TICKET_NOT_FOUND` |
| Data at 100×: 40 branches, 3,000 tickets a day | One counter row per branch and year, so branches never wait on each other; tickets indexed `(TenantId, BranchId, Status)` for the shelf screen |
| Twice / parallel: two cashiers release the same laptop | Guarded `Status IN ('Ready','ReturnedUnrepaired')`: one gets the ticket, the other `409 INVALID_TRANSITION` |

## Example — Standard, Bun + Hono + Drizzle

```ts
import { createHmac, randomInt, timingSafeEqual } from "node:crypto"

const ClaimDigest = (Pepper: string, TicketId: string, Code: string) => createHmac("sha256", Pepper).update(`${TicketId}|${Code}`).digest()

export async function IntakeDevice(Tx: TTx, TenantId: string, Branch: { Id: string; Code: string }, Zone: string, Pepper: string, Input: {
  CustomerId: string; DeviceKind: string; Brand: string; Model: string; Serial: string | null; Fault: string; Passcode: string | null; Accessories: string[]; DisclaimerVersion: number
}) {
  const Id = crypto.randomUUID()
  const ClaimCode = String(randomInt(0, 1_000_000)).padStart(6, "0")
  const PasscodeSealed = Input.Passcode ? await EncryptField(TenantId, "RepairTickets.Passcode", Id, Input.Passcode) : null
  const Year = TenantYear(new Date(), Zone)
  const Seq = await NextNumber(Tx, TenantId, `Repair-${Branch.Code}`, Year)
  const [Ticket] = await Tx.insert(RepairTickets).values({
    Id, TenantId, BranchId: Branch.Id, Number: `${Branch.Code}-${Year}-${String(Seq).padStart(5, "0")}`, CustomerId: Input.CustomerId, Status: "Received",
    DeviceKind: Input.DeviceKind, Brand: Input.Brand, Model: Input.Model, Serial: Input.Serial, Fault: Input.Fault, DisclaimerVersion: Input.DisclaimerVersion,
    ClaimCodeHash: ClaimDigest(Pepper, Id, ClaimCode).toString("hex"),
    PasscodeSealed,
  }).returning({ Id: RepairTickets.Id, Number: RepairTickets.Number })
  if (Input.Accessories.length) await Tx.insert(RepairIntakeItems).values(Input.Accessories.map((Item) => ({ TenantId, TicketId: Id, Item })))
  return { ...Ticket, ClaimCode }
}

export async function ReleaseDevice(TenantId: string, BranchId: string, TicketId: string, Zone: string, Pepper: string, Input: { ClaimCode: string; CollectorName: string; CollectorIdLast4: string }) {
  if (!/^\d{6}$/.test(Input.ClaimCode) || !/^\d{4}$/.test(Input.CollectorIdLast4) || !Input.CollectorName.trim()) throw new AppError("VALIDATION_FAILED", 400)
  const Mine = and(eq(RepairTickets.TenantId, TenantId), eq(RepairTickets.Id, TicketId), eq(RepairTickets.BranchId, BranchId))
  const [Try] = await db.update(RepairTickets).set({ ClaimFailures: sql`${RepairTickets.ClaimFailures} + 1` })
    .where(and(Mine, lt(RepairTickets.ClaimFailures, 5))).returning({ Hash: RepairTickets.ClaimCodeHash })
  if (!Try) {
    const [Found] = await db.select({ Id: RepairTickets.Id }).from(RepairTickets).where(Mine)
    throw Found ? new AppError("CLAIM_CODE_LOCKED", 423) : new AppError("TICKET_NOT_FOUND", 404)
  }
  if (!timingSafeEqual(Buffer.from(Try.Hash, "hex"), ClaimDigest(Pepper, TicketId, Input.ClaimCode))) throw new AppError("CLAIM_CODE_INVALID", 400)
  const Result = await db.transaction(async (Tx) => {
    const [Done] = await Tx.update(RepairTickets).set({
      Status: "Delivered", DeliveredAt: sql`now()`, ClaimFailures: 0, PasscodeSealed: null, CollectorName: Input.CollectorName.trim(), CollectorIdLast4: Input.CollectorIdLast4,
      WarrantyEndsOn: sql`CASE WHEN ${RepairTickets.Status} = 'Ready' THEN (now() AT TIME ZONE ${Zone})::date + ${RepairTickets.WarrantyDays} END`,
      Version: sql`${RepairTickets.Version} + 1`,
    }).where(and(Mine, inArray(RepairTickets.Status, ["Ready", "ReturnedUnrepaired"]), lte(RepairTickets.DueMinor, 0n))).returning()
    if (Done) return { Ticket: Done }
    const [Now] = await Tx.update(RepairTickets).set({ ClaimFailures: 0 }).where(Mine).returning({ Status: RepairTickets.Status, DueMinor: RepairTickets.DueMinor })
    return { Now }
  })
  if (Result.Ticket) return Result.Ticket
  if (Result.Now && Result.Now.DueMinor > 0n && ["Ready", "ReturnedUnrepaired"].includes(Result.Now.Status)) throw new AppError("BALANCE_DUE", 409, { DueMinor: String(Result.Now.DueMinor) })
  throw new AppError("INVALID_TRANSITION", 409, { Current: Result.Now?.Status })
}
```

The attempt is counted in its own statement before the code is checked, so a wrong code cannot roll it back; a right code resets it whether or not the release succeeds. The number is taken after the sealing, so the branch counter row is locked only for the two inserts. The claim code is returned once for the receipt and the SMS and never stored. `DueMinor` is moved only by the invoice and payment code in the same transactions as those documents. Typechecked against drizzle-orm 0.45 (`tsc --strict`) and run against PostgreSQL 16 and Bun: a wrong code 5 times then the right one gave `CLAIM_CODE_LOCKED`; a ready ticket with 300 EGP due gave `BALANCE_DUE`; two parallel releases delivered once; the warranty end was the Cairo delivery date plus 90 days and the sealed code was null afterwards.

Other stacks: the same HMAC digest and counted attempts; one conditional `UPDATE` for the release in any SQL database.

## Verify

- [ ] `[M]` No screen code appears in plain text in the database, logs, receipts or messages.
- [ ] `[M]` Two parallel releases of one ticket deliver it once.
- [ ] `[S]` The sixth claim-code attempt is refused even with the right code.
- [ ] `[S]` Work beyond the approved estimate version is blocked until the customer approves the new one.
- [ ] `[A]` No ticket reaches `Abandoned` before its notices were sent and the configured period passed.

## Pitfalls

- **Screen code written on the ticket or a sticky note** → customer data exposed to every technician → sealed field, wiped at release.
- **Releasing on the ticket number alone** → anyone who saw the receipt takes the phone → claim code plus ID digits.
- **No photos at intake** → every scratch becomes the shop's fault → photos and "untested" flags.
- **"Not responsible after 30 days" printed and acted on** → selling a customer's device without legal basis → notices, manager decision, lawyer-confirmed period.

## Related

`domains/automotive/workshop-job-cards.md` · `backend/data/ids-and-numbers.md` · `security/encryption-at-rest-key-rotation.md` · `security/brute-force-lockout.md` · `domains/field-service/warranty-claims.md` · `domains/messaging/whatsapp.md`
