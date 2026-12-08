# Visa applications and travel documents

- **Situation:** a travel agency handles visas for its customers (استخراج تأشيرات): Schengen, UK, US, Gulf and e-visas, the document checklist per embassy (passport, photos, bank statement, HR letter, insurance, bookings), VFS or embassy appointments, "the passport is with the embassy", tracking physical passports the agency holds, refusals, non-refundable embassy fees, deleting scans after travel.
- **Skip when:** the agency only books travel and the customer handles the visa. Pilgrim files for Hajj and Umrah: `domains/travel/hajj-umrah-groups.md`; guest IDs at a hotel: `domains/hospitality/guest-registration-id.md`.
- **Decision:** each traveller's application is checked against dated `VisaRequirements` rows per destination, visa type and nationality group (documents, passport validity, freshness of statements), computed on the server, and moves to `ReadyToSubmit` only when every required document is approved; documents live in private storage under the personal-data rules; physical passports in the agency's hands are tracked by an append-only custody log whose last event names the current holder, and a passport can move only from where it is. Checklists, retention and fees are dated rows confirmed against the embassy's current instructions; access control, custody integrity and keeping documents out of chat and email are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A few visa files a week, one destination, staff check papers by hand |
| Standard | Several destinations, checklists per nationality, appointments, passport custody, B2B agents uploading |
| Advanced | Thousands of applications a season, e-visa portal integrations, OCR of documents |

## Rules

### Minimum — always, never cut

- `VisaRequirements (Destination, VisaType, NationalityGroup, DocCode, Rule, ValidFrom, ValidTo, SourceRef, ConfirmedBy)`: e.g. `PassportValidity` (months after return), `BlankPages`, `BankStatement` (months covered, issued within N days), `Photo` (size, background), `Insurance` (coverage), each taken from the embassy or VFS page on a recorded date. Nothing hard-coded.
- `VisaApplications (TenantId, TravellerId, Destination, VisaType, TravelFrom, TravelTo, Status, AppointmentAt, SubmittedAt, Outcome, VisaValidFrom, VisaValidTo, Version)`: `Collecting → ReadyToSubmit → Submitted → Issued | Refused`, or `Withdrawn`; guarded transitions.
- `ReadyToSubmit` is computed: every requirement valid on the submission date has an `Approved` document that satisfies it → else `409 VISA_FILE_INCOMPLETE { Missing: [codes] }`.
- Documents (passport scans, bank statements, salary letters) are sensitive personal and financial data: private bucket per tenant, upload checks and virus scan (`backend/files/uploads.md`, `backend/files/virus-scanning.md`), signed URLs of minutes, audited views, never attached to emails or sent on WhatsApp (`security/personal-data.md`).
- Visa officers see the files assigned to them; a B2B agent sees only its own customers' applications; another tenant's or agency's application → `404 VISA_APPLICATION_NOT_FOUND`. Customer upload links are tokens scoped to one application with an expiry.
- `PassportCustody (TenantId, TravellerId, Event, Holder, Counterparty, By, At, SignatureFileId)` is insert-only; the current holder is the last event, and each new event is written with the traveller's passport row locked and the expected current holder checked → else `409 PASSPORT_NOT_HELD`.

### Standard — adds

- Every passport the agency holds appears on a daily list (holder `Agency` or `Embassy`, days held); passports held past the expected return alert staff.
- Handover to and from the customer records the signature and ID of the person collecting (a relative needs the owner's authorisation rule).
- Appointments are recorded with the provider's confirmation; reminders go to the customer; missing the appointment returns the file to `Collecting`.
- Documents are rejected per item with a reason code (blurred, expired, wrong size, older than N days), and the customer gets one link listing what is missing.
- Fees: the embassy fee is recorded as a pass-through and is non-refundable once submitted; the service fee follows the agency's refund policy; both shown on the quote.
- On `Issued`, a visa whose dates or entries do not cover `TravelFrom`–`TravelTo` is flagged `VisaDatesMismatch` before tickets are issued.
- Retention: scans and statements are deleted N days after the outcome or travel (dated rule from the owner's lawyer); the application row keeps statuses and dates only (`backend/data/data-retention.md`).
- A requirement row that changes re-evaluates every application not yet `Submitted`; affected ones return to `Collecting` with the new missing items.

### Advanced — adds

- E-visa portals (Saudi, UAE, Turkey and others) are called by jobs after commit, one application reference per traveller, never from staff browsers with shared logins.
- OCR proposes fields from scans; a person confirms them before they count as approved.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Bank statement issued 45 days before submission, rule says within 30 | `409 VISA_FILE_INCOMPLETE { Missing: ["BankStatement"] }`; the document shows "too old" |
| Passport valid 3 months after return, rule says 6 | `Missing: ["PassportValidity"]`; staff tell the customer to renew before booking an appointment |
| Embassy publishes a new checklist after documents were approved | New dated row; unsubmitted files re-evaluated, flagged and returned to `Collecting`; submitted files untouched |
| Staff records "sent to embassy" for a passport the customer still holds | `409 PASSPORT_NOT_HELD`; the custody log is unchanged |
| A passport is lost in transit | `Lost` custody event with an incident note; customer told; the daily list shows it until closed |
| Visa issued for 10 days, travel is 14 days | `VisaDatesMismatch` flag; ticket issue blocked until staff confirm |
| B2B agent opens another agency's application, an expired upload link, or a 60 MB `.exe` | `404 VISA_APPLICATION_NOT_FOUND`; `410` for the expired link; the upload → `400 FILE_NOT_ALLOWED` by type and size (`backend/files/uploads.md`) |
| Data at 100×: 3,000 applications a week in summer, 30,000 documents | Lists by `(TenantId, Status, AppointmentAt)`; requirement rows cached per destination and type; scans never read for listing |
| Twice / parallel: two officers mark the same file submitted | Guarded `UPDATE … WHERE "Status" = 'ReadyToSubmit'`: one wins, the other `409 INVALID_TRANSITION { Current: "Submitted" }` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const PassportCustody = pgTable("PassportCustody", {
  Id: uuid("Id").primaryKey().defaultRandom(), TenantId: uuid("TenantId").notNull(), TravellerId: uuid("TravellerId").notNull(),
  Event: text("Event").notNull(), Holder: text("Holder").notNull(), Counterparty: text("Counterparty"), By: uuid("By").notNull(),
  At: timestamp("At", { withTimezone: true }).notNull().defaultNow(),
})

export const Travellers = pgTable("Travellers", { Id: uuid("Id").primaryKey(), TenantId: uuid("TenantId").notNull(), PassportHolder: text("PassportHolder").notNull() })

const Moves: Record<string, { From: string; To: string }> = {
  ReceivedFromCustomer: { From: "Customer", To: "Agency" },
  SentToEmbassy: { From: "Agency", To: "Embassy" },
  ReturnedFromEmbassy: { From: "Embassy", To: "Agency" },
  ReturnedToCustomer: { From: "Agency", To: "Customer" },
  Lost: { From: "Agency", To: "Lost" },
}

export async function RecordCustody(TenantId: string, TravellerId: string, Event: string, UserId: string, Counterparty: string | null) {
  const Move = Moves[Event]
  if (!Move) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Event", Code: "invalid_enum" }])
  return db.transaction(async (Tx) => {
    const [T] = await Tx.update(Travellers).set({ PassportHolder: Move.To })
      .where(and(eq(Travellers.TenantId, TenantId), eq(Travellers.Id, TravellerId), eq(Travellers.PassportHolder, Move.From))).returning({ Id: Travellers.Id })
    if (!T) {
      const [Exists] = await Tx.select({ Holder: Travellers.PassportHolder }).from(Travellers).where(and(eq(Travellers.TenantId, TenantId), eq(Travellers.Id, TravellerId)))
      throw Exists ? new AppError("PASSPORT_NOT_HELD", 409, { Holder: Exists.Holder }) : new AppError("TRAVELLER_NOT_FOUND", 404)
    }
    await Tx.insert(PassportCustody).values({ TenantId, TravellerId, Event, Holder: Move.To, Counterparty, By: UserId })
  })
}

export function MissingForVisa(Rules: { DocCode: string; Satisfied: (Docs: Map<string, { IssuedOn: string; ExpiresOn: string | null }>, Trip: { SubmitOn: string; TravelTo: string }) => boolean }[],
  Docs: Map<string, { IssuedOn: string; ExpiresOn: string | null }>, Trip: { SubmitOn: string; TravelTo: string }) {
  return Rules.filter((R) => !R.Satisfied(Docs, Trip)).map((R) => R.DocCode)
}
```

The conditional `UPDATE` on `Travellers.PassportHolder` is the lock and the check in one statement; the custody row is written in the same transaction, so the log and the holder never disagree. `MissingForVisa` receives only `Approved` documents and rules built from the `VisaRequirements` rows valid on the submission date.

## Verify

- [ ] `[M]` An application with any missing or stale document cannot reach `ReadyToSubmit`.
- [ ] `[M]` Custody events out of order (`SentToEmbassy` while the customer holds it) return 409 and add no row.
- [ ] `[M]` Document URLs are never present in emails or notification payloads; only app links that re-check access.
- [ ] `[S]` Changing a requirement row returns affected unsubmitted files to `Collecting`.
- [ ] `[S]` The retention job deletes scans past the period and keeps application statuses.
- [ ] `[A]` An e-visa job retried after a timeout creates one portal application.

## Pitfalls

- **Checklists copied into code from last year's embassy page** → refusals for missing documents → dated requirement rows with a source.
- **Passports tracked in a notebook or chat** → nobody knows who holds a customer's passport → custody log with the current holder.
- **Bank statements emailed between staff** → financial data in inboxes forever → private storage and audited links.

## Related

`domains/hospitality/guest-registration-id.md` · `domains/travel/hajj-umrah-groups.md` · `security/personal-data.md` · `backend/files/uploads.md` · `backend/files/signed-urls-storage.md` · `backend/data/data-retention.md` · `backend/data/effective-dating.md`
