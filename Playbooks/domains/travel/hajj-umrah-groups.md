# Hajj and Umrah group programmes

- **Situation:** a licensed Egyptian tourism company runs Hajj (حج سياحي) or Umrah (عمرة) programmes: quota from the ministry, programme tiers (economy, standard, five-star), pilgrim files (passport, photo, vaccination), mahram and family links, rooming in Makkah and Madinah (quad, triple, double), Nusuk or Saudi platform visa status, supervisors per bus, installments in EGP with SAR costs, visa refused, quota cut, "الباسبورات بتتبعت على جروب الواتساب".
- **Skip when:** ordinary leisure packages (`domains/travel/tour-packages-departures.md`); a licensed partner company runs the whole programme and we only market it.
- **Decision:** a programme holds a quota counter taken by one conditional increment only when the pilgrim's file passes every requirement row valid for that programme (passport validity, vaccination, age, mahram or family link, deposit paid), all of which are dated rows confirmed with the Ministry of Tourism rules, the Saudi partner and the owner's lawyer, never constants in code; rooms are filled by conditional bed counters with same-gender-or-same-family checks; pilgrims' passports, photos and health certificates are sensitive data handled in the system, never in chat groups. Tiers, statuses, codes and refund rules the owner or project already uses win; the atomic quota, dated requirements and data protection are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One Umrah programme a month, a few dozen pilgrims, staff check files by hand |
| Standard | Several programmes and tiers, quota, rooming per city, installments, visa tracking, supervisors |
| Advanced | Hajj seasons with thousands of pilgrims, several Saudi service providers, camp (Mina) allocation, mobile apps for supervisors |

## Rules

### Minimum — always, never cut

- `Programmes (TenantId, Season, Kind Hajj|Umrah, Tier, QuotaCapacity, QuotaUsed, QuotaSource, DepartureDate, ReturnDate, Status)` with `CHECK ("QuotaUsed" BETWEEN 0 AND "QuotaCapacity")`; `QuotaSource` records the allocation letter or platform reference.
- `Pilgrims (TenantId, ProgrammeId, PersonId, Gender, BirthDate, FamilyGroupId, MahramPilgrimId, Status)`: `Registered → FileComplete → QuotaConfirmed → VisaIssued → Travelled`, or `Cancelled` / `VisaRefused`, each a guarded update.
- `PilgrimRequirements (Kind, Code, Rule, ValidFrom, ValidTo, ConfirmedBy, SourceRef)`: passport valid N months after `ReturnDate`, meningitis vaccination certificate valid for the travel dates, minimum age, mahram or family rule, photo, deposit. Values come from the current ministry and Saudi rules and are confirmed before each season; none is hard-coded.
- Confirming a pilgrim evaluates every requirement valid on the programme's departure date; failures → `409 PILGRIM_FILE_INCOMPLETE { Missing: [codes] }`; success takes quota with `UPDATE … SET "QuotaUsed" = "QuotaUsed" + 1 WHERE "QuotaUsed" < "QuotaCapacity"` → else `409 QUOTA_EXHAUSTED`, in the same transaction as the status change.
- Cancellation or visa refusal releases quota by relative decrement in the same transaction.
- Passports, photos and vaccination or medical documents are sensitive personal data (`security/personal-data.md`, `domains/hospitality/guest-registration-id.md`): encrypted numbers, private storage, signed URLs, audited reveals, operations role only. They are never collected or shared through WhatsApp groups or personal phones; the agency gives pilgrims an upload link.
- Every query filters `TenantId`; another tenant's programme or pilgrim → `404`.

### Standard — adds

- Mahram/family: a link must point to a non-cancelled pilgrim of the same programme; cancelling the linked pilgrim flags dependants for staff (`MahramMissing`) instead of cancelling them.
- Rooming per city: `Rooms (ProgrammeId, City Makkah|Madinah, Beds, Occupants, Gender)` filled by `UPDATE … SET "Occupants" = "Occupants" + 1 WHERE "Occupants" < "Beds"`; occupants share a room only if same gender or same `FamilyGroupId` → else `409 ROOMING_RULE_VIOLATED`. Tier fixes the room type (quad, triple, double).
- Price per tier and room type in EGP, set per programme by the owner; SAR components converted at the rate recorded on the pricing date; whether part must be paid in foreign currency is a dated rule to confirm with the accountant. Installments follow a schedule; the balance is due before visa submission.
- Visa: each pilgrim's platform application id and status are imported idempotently (by application id); credentials of the Saudi platform stay in the secret store; staff never share one login.
- Refund on visa refusal or programme cancellation follows dated refund rows (what is refundable, which incurred fees are deducted with evidence), through `domains/billing/refunds.md`.
- Supervisors (مشرفين) see their own bus or group: names, phone, room, flight; never passport numbers or medical notes unless their role is the group doctor.
- Manifests (flight, bus, hotel rooming per city, platform group list) are versioned snapshots (`domains/travel/traveller-manifests.md`).

### Advanced — adds

- Mina and Arafat camp places are another counter per camp and tier with the same conditional take.
- Several Saudi service providers per season: each programme names its provider; imports are keyed by provider and application id.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Quota 200 with 199 used; two staff confirm two pilgrims at once | One update succeeds; the other `409 QUOTA_EXHAUSTED`; `QuotaUsed = 200` |
| Passport expires 4 months after return, requirement says 6 | `409 PILGRIM_FILE_INCOMPLETE { Missing: ["PassportValidity"] }`; no quota taken |
| Vaccination rule changes mid-season (new dated row) | Pilgrims not yet submitted for visa are re-evaluated and flagged; already submitted files are not changed automatically |
| A woman's linked mahram cancels | She is flagged `MahramMissing`; quota kept until staff resolve it with her (new link or cancellation by her request) |
| Staff puts a male pilgrim into a female quad outside his family | `409 ROOMING_RULE_VIOLATED`; bed counter unchanged |
| Visa refused for one pilgrim | `VisaRefused`, quota released, refund computed from the dated rule minus documented incurred fees |
| Ministry cuts the quota from 200 to 180 after 195 confirmed | Lowering fails the `CHECK` → `409 CAPACITY_BELOW_SOLD`; the cut is recorded, staff move 15 pilgrims by the published order (default: registration order), then lower the quota |
| Supervisor account asks for passport scans, or a pilgrim of another bus or tenant | `403` for scans; `404` for pilgrims outside their group or tenant |
| Data at 100×: 5,000 pilgrims in 30 programmes, platform status file of 5,000 rows | Import in batches of 500 keyed by application id; lists by `(TenantId, ProgrammeId, Status)`; requirement rows loaded once per programme, not per pilgrim |
| Twice / parallel: the same status file imported twice | Each row is applied only if its status time is newer; the second import changes nothing |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const Programmes = pgTable("Programmes", {
  Id: uuid("Id").primaryKey().defaultRandom(), TenantId: uuid("TenantId").notNull(), ReturnDate: date("ReturnDate", { mode: "string" }).notNull(),
  QuotaCapacity: integer("QuotaCapacity").notNull(), QuotaUsed: integer("QuotaUsed").notNull().default(0),
}, (T) => [check("ProgrammesQuota", sql`${T.QuotaUsed} BETWEEN 0 AND ${T.QuotaCapacity}`)])

export const Pilgrims = pgTable("Pilgrims", {
  Id: uuid("Id").primaryKey().defaultRandom(), TenantId: uuid("TenantId").notNull(), ProgrammeId: uuid("ProgrammeId").notNull(),
  Gender: text("Gender").notNull(), FamilyGroupId: uuid("FamilyGroupId"), Status: text("Status").notNull(),
})

type TCheck = { Code: string; Passes: (P: TPilgrimFile) => boolean }
type TPilgrimFile = { PassportExpiry: string; ReturnDate: string; VaccinatedUntil: string | null; BirthDate: string; DepositPaid: boolean; HasRequiredMahram: boolean }

export async function ConfirmPilgrim(Tx: TTx, TenantId: string, PilgrimId: string, File: TPilgrimFile, Checks: TCheck[]) {
  const Missing = Checks.filter((C) => !C.Passes(File)).map((C) => C.Code)
  if (Missing.length) throw new AppError("PILGRIM_FILE_INCOMPLETE", 409, { Missing })
  const [P] = await Tx.update(Pilgrims).set({ Status: "QuotaConfirmed" })
    .where(and(eq(Pilgrims.TenantId, TenantId), eq(Pilgrims.Id, PilgrimId), eq(Pilgrims.Status, "FileComplete"))).returning({ ProgrammeId: Pilgrims.ProgrammeId })
  if (!P) throw new AppError("INVALID_TRANSITION", 409, { Requested: "QuotaConfirmed" })
  const [Q] = await Tx.update(Programmes).set({ QuotaUsed: sql`${Programmes.QuotaUsed} + 1` })
    .where(and(eq(Programmes.TenantId, TenantId), eq(Programmes.Id, P.ProgrammeId), sql`${Programmes.QuotaUsed} < ${Programmes.QuotaCapacity}`)).returning({ Used: Programmes.QuotaUsed })
  if (!Q) throw new AppError("QUOTA_EXHAUSTED", 409)
}

export const CanShareRoom = (A: { Gender: string; FamilyGroupId: string | null }, B: { Gender: string; FamilyGroupId: string | null }) =>
  A.Gender === B.Gender || (A.FamilyGroupId !== null && A.FamilyGroupId === B.FamilyGroupId)
```

`Checks` are built from the `PilgrimRequirements` rows valid on the departure date (e.g. `PassportValidity`: expiry ≥ return date + N months, N from the row), loaded once per programme. A thrown `QUOTA_EXHAUSTED` rolls back the status change in the same transaction. `CanShareRoom` is applied against every current occupant of the room, under the room row's lock taken by the bed-counter update.

## Verify

- [ ] `[M]` 30 parallel confirmations on a programme with 10 places left: 10 succeed, `QuotaUsed` at capacity.
- [ ] `[M]` No requirement value (months, ages, vaccine names) appears as a literal in application code.
- [ ] `[M]` No passport number or scan URL in logs, notifications or supervisor responses.
- [ ] `[S]` A mixed-gender room outside one family is rejected; a family room is accepted.
- [ ] `[S]` Visa refusal releases quota once and produces one refund row.
- [ ] `[A]` Camp allocation never exceeds camp capacity under parallel assignment.

## Pitfalls

- **Requirements hard-coded from last season** → files approved that the platform rejects → dated rows confirmed per season.
- **Counting confirmed pilgrims to check the quota** → over-quota registrations the ministry refuses → conditional counter.
- **Passports collected in WhatsApp groups** → sensitive data on personal phones with no trace → upload link and private storage.

## Related

`domains/travel/traveller-manifests.md` · `domains/travel/visa-documents.md` · `domains/travel/tour-packages-departures.md` · `security/personal-data.md` · `domains/hospitality/guest-registration-id.md` · `backend/data/effective-dating.md` · `domains/billing/refunds.md`
