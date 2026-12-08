# Egypt's personal data law in the product

- **Situation:** a client asks "are we compliant with Egypt's data protection law (Law 151 of 2020)?", consent checkboxes, marketing SMS or WhatsApp, health or financial data, sending data to a provider abroad (email, SMS, cloud, LLM), the client wants a data protection officer contact, licences from the Personal Data Protection Center, a breach and "who do we notify".
- **Skip when:** the product stores no data about identifiable people in Egypt. Engineering habits for personal data (inventory, encryption, masking): `security/personal-data.md`; handling individual requests: `security/data-subject-requests.md`; incidents: `security/breach-response-runbook.md`. This file is not legal advice: it turns the law into product features whose legal values the owner's lawyer confirms.
- **Decision:** every legal value (deadlines, consent wording, sensitive categories, licence numbers, approved transfer destinations) lives in dated `LegalRules` rows confirmed by the owner's or client's lawyer, never as constants in code; the product implements the features the law needs (processing register, consent records, sensitive-data controls, transfer register, request handling, breach clock, marketing consent and opt-out) so that a change in the lawyer's reading is a new row, not a release. Feature names are defaults when the project has none; unconfirmed legal values never shown to users as facts stays absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any product with Egyptian users' personal data: register, consent records, opt-out, dated rules, lawyer contact named |
| Standard | Marketing messages, sensitive data, providers abroad, or a B2B client acting as controller: transfer register, sensitive-data controls, request and breach tooling, processor terms |
| Advanced | Health, finance, children, or a licence obligation: licence and DPO records per client, per-tenant settings, audit-ready evidence exports |

## Rules

### Minimum — always, never cut

- A processing register in the repo (extends `.agents/data-inventory.md` from `security/personal-data.md`): each purpose, the personal fields, the legal basis the lawyer chose (consent, contract, legal obligation…), retention, recipients, and whether data leaves Egypt.
- Consent is recorded as an append-only row: subject, purpose, granted or withdrawn, the exact text version shown, channel, time, IP or device. A checkbox state in a profile table is not evidence.
- Consent for each purpose is separate and never pre-ticked; withdrawing is as easy as granting and takes effect at once for future processing.
- Marketing by SMS, WhatsApp, email or push is sent only with recorded consent for marketing, identifies the sender, and carries a working opt-out (`domains/messaging/sms.md`, `domains/messaging/email.md`).
- Every legal value is a `LegalRules` row with `EffectiveFrom`, `Source` (law article, regulation or lawyer memo), `ConfirmedBy` and `ConfirmedAt`; code reads the row effective at the event date.
- The privacy notice names the controller, purposes, recipients, transfers abroad, rights and a contact; its version is stored with every consent row.
- Who is the controller is written per product: in B2B SaaS the client is usually the controller for its customers' data and we are the processor; that changes who answers requests and who notifies, and the contract (data processing terms) says so.

### Standard — adds

- Sensitive categories (as the lawyer lists them; the law names health, genetic, biometric, financial, religious, political and criminal data and children's data, confirm the current list) are tagged in the register; those fields are encrypted, access is logged, and collecting them needs the stronger consent the lawyer confirms.
- Transfer register: each provider that receives personal data (SMS, email, push, cloud region, error tracking, LLM) with its country, what it receives, and the lawyer's recorded basis for the transfer; a provider without an approved row is not called with personal data (`architecture/data-residency-multi-region.md`).
- Data subject requests run through one tracked flow with the deadline from `LegalRules` (`security/data-subject-requests.md`).
- Breach handling has a clock: the hours to notify the regulator and the days to notify people come from `LegalRules`; the runbook starts the clock at detection (`security/breach-response-runbook.md`).
- The data protection officer's name and contact (ours, or the client's) are recorded and shown where the lawyer says they must be.

### Advanced — adds

- Licence and permit records from the Personal Data Protection Center (number, scope, expiry) per legal entity, with a reminder 60 days before expiry; features outside a licence's scope are switched off per tenant.
- Per-tenant settings for controller-specific choices (retention, consent texts, transfer approvals), so each client's lawyer decides for their data.
- An evidence export (register, consents, requests, breaches, transfers) for an audit, generated from the tables, not assembled by hand.

## Values to confirm with counsel (as understood on 2026-12-03)

| Topic | Working understanding to confirm | Where it is used |
|---|---|---|
| Law and regulation | Law No. 151 of 2020; its executive regulation and any transition period: confirm the current text and dates | Whole register |
| Regulator | Personal Data Protection Center; licences or permits for controllers and processors: confirm which apply to the owner and each client | Licence records |
| Breach notification | Regulator within 72 hours of knowing, the people affected within a few days after: confirm exact hours, days and content | `Breach.NotifyRegulatorHours`, `Breach.NotifySubjectsDays` |
| Request deadline | A response within a short fixed number of working days: confirm the number | `Dsr.DeadlineWorkingDays` |
| Sensitive data | Categories listed above, explicit consent, possibly licence: confirm | Sensitive tags |
| Cross-border transfer | Allowed to destinations with adequate protection and with the Center's approval: confirm conditions per provider | Transfer register |
| Exemptions | Some sectors (for example entities supervised by the Central Bank) may be exempt in part: confirm before relying on it | Register header |

## Edge cases

| Case | Expected behaviour |
|---|---|
| Users who signed up before consent records existed | No consent evidence → treated as no marketing consent; a re-consent prompt collects it; transactional messages continue on the contract basis the lawyer confirmed |
| User withdraws marketing consent while a campaign batch is queued | The send job re-checks the latest consent row per recipient at send time; the withdrawn user is skipped |
| Product team adds a US-hosted LLM to summarise support tickets | Blocked until the transfer register has an approved row for that provider and purpose; until then personal data is redacted before the call (`ai/pii-redaction.md`) |
| Client claims an exemption ("we're a bank") | Recorded only with their lawyer's written confirmation in `Source`; defaults stay on until then |
| The lawyer changes the request deadline from one value to another | A new `LegalRules` row with a new `EffectiveFrom`; requests opened before keep the rule effective when they were opened |
| Tenant B's admin opens the processing register or consent report | Sees only rows with B's `TenantId`; another tenant's subject id returns `404` |
| Consent API receives an unknown purpose, a 5,000-character text version, or a future timestamp | `400 VALIDATION_FAILED`: purposes from the register only, version ids not free text, time set by the server |
| Breach detected Thursday 23:00 Cairo before a long holiday | The clock counts in hours from detection (UTC stored, Cairo shown, DST-aware); holidays do not pause it unless counsel confirms otherwise |
| 100×: 20 million consent rows, a marketing send to 2 million people | Latest consent per subject and purpose from an index on `(TenantId, SubjectId, Purpose, Id DESC)`, read in keyset batches of 5,000 with the send batch, never one query per recipient |
| Twice / parallel: a user toggles marketing on and off quickly from two devices | Both rows are appended; the latest by `Id` (time-ordered `uuidv7`) wins; the send job reads the latest at send time |

## Example — Standard, Bun + Drizzle

```ts
export const LegalRules = pgTable("LegalRules", {
  Id: uuid("Id").primaryKey().$defaultFn(() => uuidv7()),
  Key: text("Key").notNull(),
  Value: jsonb("Value").notNull(),
  EffectiveFrom: date("EffectiveFrom").notNull(),
  Source: text("Source").notNull(),
  ConfirmedBy: text("ConfirmedBy").notNull(),
  ConfirmedAt: timestamp("ConfirmedAt", { withTimezone: true }).notNull(),
}, (T) => [uniqueIndex("LegalRulesKeyFrom").on(T.Key, T.EffectiveFrom)])

export const Consents = pgTable("Consents", {
  Id: uuid("Id").primaryKey().$defaultFn(() => uuidv7()),
  TenantId: uuid("TenantId").notNull(),
  SubjectId: uuid("SubjectId").notNull(),
  Purpose: text("Purpose").notNull(),
  Granted: boolean("Granted").notNull(),
  NoticeVersion: text("NoticeVersion").notNull(),
  Channel: text("Channel").notNull(),
  IdentifierValue: text("IdentifierValue"),
  Source: text("Source"),
  Evidence: jsonb("Evidence"),
  RecordedBy: uuid("RecordedBy"),
  CreatedAt: timestamp("CreatedAt", { withTimezone: true }).notNull().defaultNow(),
}, (T) => [
  index("ConsentsLatest").on(T.TenantId, T.SubjectId, T.Purpose, T.Id.desc()),
  index("ConsentsByIdentifier").on(T.TenantId, T.IdentifierValue, T.Purpose, T.Id.desc()),
])

export async function LegalRule<T>(Key: string, At: string): Promise<T> {
  const [Row] = await db.select({ Value: LegalRules.Value }).from(LegalRules)
    .where(and(eq(LegalRules.Key, Key), lte(LegalRules.EffectiveFrom, At)))
    .orderBy(desc(LegalRules.EffectiveFrom)).limit(1)
  if (!Row) throw new Error(`Legal rule ${Key} not confirmed for ${At}`)
  return Row.Value as T
}

export async function MarketingAllowed(TenantId: string, SubjectIds: string[]) {
  if (SubjectIds.length === 0) return new Set<string>()
  const Rows = await db.selectDistinctOn([Consents.SubjectId], { SubjectId: Consents.SubjectId, Granted: Consents.Granted })
    .from(Consents)
    .where(and(eq(Consents.TenantId, TenantId), eq(Consents.Purpose, "Marketing"), inArray(Consents.SubjectId, SubjectIds)))
    .orderBy(Consents.SubjectId, desc(Consents.Id))
  return new Set(Rows.filter((R) => R.Granted).map((R) => R.SubjectId))
}
```

A missing rule stops the feature with an error instead of guessing a legal value. The nullable `IdentifierValue` (E.164 phone or normalised email the consent was given for), `Source`, `Evidence` and `RecordedBy` (staff user, `null` for self-service) are the CRM columns of `domains/crm/consent-unsubscribes.md`; `NoticeVersion` and `Channel` stay required on every row. `Consents` is insert-only for the app role (`security/least-privilege-db-roles.md`). `MarketingAllowed` is called per send batch of up to 5,000 ids. Rules are seeded by a reviewed migration after the lawyer's memo, never edited in place (`backend/data/seeding.md`).

Other jurisdictions: Saudi PDPL and the EU GDPR fit the same tables with their own `LegalRules` rows; a product serving several countries keys rules by country as well.

## Verify

- [ ] `[M]` Every personal field in the schema appears in the processing register with a purpose and legal basis.
- [ ] `[M]` A marketing send skips a user whose latest consent row is a withdrawal made one second before the send.
- [ ] `[M]` `grep` finds no hard-coded legal deadline (`72`, `working days`) outside `LegalRules` seeds.
- [ ] `[S]` Calling a provider not in the transfer register with personal data fails a test.
- [ ] `[S]` Each `LegalRules` row has a source and a confirmation by name and date.
- [ ] `[A]` The evidence export for one tenant runs as a job and contains register, consents, requests and transfers.

## Pitfalls

- **Writing "72 hours" or a request deadline as a constant** → the law or counsel's reading changes and nobody notices → dated rows.
- **A `MarketingOptIn boolean` column** → no proof of what was shown or when → append-only consent rows with the notice version.
- **Assuming we are the controller in B2B** → we answer requests that belong to our client, or miss our processor duties → write the roles down per product.
- **Sending personal data to a new SaaS tool "just for a trial"** → an unrecorded transfer abroad → register first.

## Related

`security/personal-data.md` · `security/data-subject-requests.md` · `security/breach-response-runbook.md` · `architecture/data-residency-multi-region.md` · `backend/data/data-retention.md` · `ai/pii-redaction.md` · `domains/messaging/sms.md`
