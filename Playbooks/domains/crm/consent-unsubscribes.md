# CRM consent: duplicates, merges and reps

- **Situation:** "العميل قال مش عايز رسايل" told to a rep on the phone, a customer who sent STOP and then reappeared as a duplicate contact and got offers again, merging two contacts with different consent, a lead form's consent checkbox, a complaint that says "stop contacting me", a rep who switches marketing back on, imported lists "they all agreed".
- **Skip when:** the send-time gate, purposes per channel, STOP keywords, quiet hours and the `Consents` table are `domains/messaging/consent-quiet-hours.md` (this file only adds what a CRM changes about them); legal register and notice versions: `security/privacy-law-egypt.md`; app notification settings: `backend/workflows/notification-preferences.md`.
- **Decision:** consent stays in the append-only `Consents` rows of `consent-quiet-hours.md` (purpose `Marketing.<Channel>`), with the identifier the consent was given for (`IdentifierValue`: E.164 phone or normalised email) stored on each row; a withdrawal is written for every contact in the tenant that holds that identifier, a new or merged contact inherits any withdrawal recorded for its identifiers, a delayed grant never overrides a newer withdrawal, and reps and admins can record withdrawals but never grants. Names and codes are defaults when the project has none; the owner's lawyer decides purposes and wording. Tenant filter, send-time gate, withdrawal-wins and evidence on every grant are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One marketing channel, contacts entered by staff |
| Standard | Forms, imports, WhatsApp and calls create contacts; duplicates and merges; reps record opt-outs; complaints |
| Advanced | Several brands per tenant with separate consent, evidence exports per identifier, consent dashboards per source |

## Rules

### Minimum — always, never cut

- `Consents` rows carry `TenantId`, `SubjectId` (the contact), `Purpose`, `Channel`, `Granted`, `NoticeVersion` (both not null), `Source`, `Evidence`, `IdentifierValue`, `RecordedBy`, server time; index `(TenantId, IdentifierValue, Purpose, Id DESC)` next to the subject index of `consent-quiet-hours.md`.
- Every marketing send in the CRM (campaigns, journeys, a rep's marketing template in the inbox, SMS blasts) goes through the send-time gate of `consent-quiet-hours.md`; no CRM screen sends around it.
- Contact ids in consent requests are loaded with the tenant and CRM scope (`domains/crm/territories-teams.md`); another tenant's or out-of-scope contact → `404`.

### Standard — adds

- Withdrawal by identifier: STOP from a phone, an unsubscribe of an email, or a rep's "customer asked us to stop" writes one withdrawal row per contact in the tenant whose `ContactIdentifiers` hold that value, in one holder query and one multi-row insert, so a duplicate contact with the same number is covered too.
- Inheritance on create: a new contact or a new identifier on a contact copies, in the same transaction and before any grant, the latest withdrawal per purpose recorded for that identifier in the tenant (including merged or deleted contacts), with `Source = 'inherited'`.
- Merge (`domains/crm/contacts-dedup.md`): `Consents` is in the merge child-table list; after re-pointing, for each purpose where any merged contact's latest row is a withdrawal, the survivor gets a new withdrawal row with `Source = 'merge'`, so the most restrictive answer wins.
- Delayed grants: a grant from a job (lead form, import, integration) is written only if no withdrawal for that identifier and purpose is newer than the grant's own event time, checked under the contact row lock; otherwise it is stored as `Source = 'superseded'` with `Granted = false` evidence and ignored.
- Grants come only from the person: the lead form's unticked checkbox with its notice version and the submission id as evidence (`domains/crm/lead-capture-forms.md`), a double opt-in click, START from the number, the WhatsApp opt-in flow. A rep or admin trying to grant → `403 CONSENT_GRANT_NOT_ALLOWED`, unless the owner enables recorded verbal grants (mandatory note, audit row).
- Complaints flagged "stop contacting me" (`domains/crm/complaints.md`) write withdrawals for every marketing purpose and set `DoNotContact`, which also blocks feedback surveys and sales outreach templates.
- Imports follow `consent-quiet-hours.md` (no source and date → no consent) and also never write a grant over an identifier that has a withdrawal.
- The contact screen shows each identifier's state per purpose with the last source and date (`domains/crm/customer-360.md`), read-only for reps.

### Advanced — adds

- Brands: purpose `Marketing.<Brand>.<Channel>` when one tenant markets several brands and the lawyer says consent is per brand.
- Evidence export per identifier, every row with notice version and source (`security/data-subject-requests.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Customer sent STOP on WhatsApp; a week later a lead form creates a second contact with the same phone without ticking consent | The new contact inherits the WhatsApp withdrawal; no marketing reaches the number |
| Same, but the customer ticks the consent box on the new form | A fresh grant from the person, newer than the withdrawal: recorded with the form's notice version and allowed |
| Merge of a contact that granted SMS marketing with one that withdrew it | Survivor gets a `merge` withdrawal for `Marketing.Sms`; no SMS offers |
| A form submission queued for 2 hours carries consent, but the customer sent STOP in between | The grant's event time is older than the withdrawal: stored as superseded, state stays withdrawn |
| A rep turns marketing back on for an unsubscribed customer | `403 CONSENT_GRANT_NOT_ALLOWED`; nothing written |
| Rep records "asked not to be contacted" on a contact with two phones and an email | Withdrawals for all marketing purposes on each identifier, across every contact holding them |
| Request for another tenant's contact consent | `404` |
| Old contacts with a `MarketingOptIn = true` column and no evidence | Migration writes no grant rows; they are listed for the owner, who imports evidence or leaves them without consent |
| Data at 100×: 3M contacts, STOP on a number held by 4 duplicate contacts | One indexed holder query (at most 500 contacts) and one multi-row insert; send batches still read the gate's one indexed query per batch |
| Twice / parallel: two STOP messages for the same number arrive together | Two withdrawal rows per contact; the state is withdrawn either way; nothing to undo |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TPurpose = `Marketing.${"Email" | "Sms" | "WhatsApp" | "Push"}`
const Derived = ["inherited", "merge", "superseded"]

export async function WithdrawIdentifier(Tx: TTx, W: { TenantId: string; IdentifierValue: string; Purposes: TPurpose[]; Source: string; RecordedBy: string | null; NoticeVersion: string; Evidence: Record<string, unknown> }) {
  const Holders = await Tx.execute<{ ContactId: string }>(sql`
    SELECT "Id" AS "ContactId" FROM "Contacts" WHERE "TenantId" = ${W.TenantId} AND ("PhoneE164" = ${W.IdentifierValue} OR "EmailNormalized" = ${W.IdentifierValue})
    UNION SELECT "ContactId" FROM "ContactIdentifiers" WHERE "TenantId" = ${W.TenantId} AND "Value" = ${W.IdentifierValue}
    LIMIT 500`)
  const Rows = Holders.flatMap((H) => W.Purposes.map((Purpose) => ({
    TenantId: W.TenantId, SubjectId: H.ContactId, Purpose, Channel: Purpose.slice("Marketing.".length), Granted: false,
    NoticeVersion: W.NoticeVersion, Source: W.Source, Evidence: W.Evidence, IdentifierValue: W.IdentifierValue, RecordedBy: W.RecordedBy,
  })))
  if (Rows.length) await Tx.insert(Consents).values(Rows)
}

export async function GrantIfNotSuperseded(Tx: TTx, G: { TenantId: string; ContactId: string; IdentifierValue: string; Purpose: TPurpose; NoticeVersion: string; Source: string; Evidence: Record<string, unknown>; EventAt: Date }) {
  await Tx.select({ Id: Contacts.Id }).from(Contacts).where(and(eq(Contacts.TenantId, G.TenantId), eq(Contacts.Id, G.ContactId))).for("update")
  const [Newer] = await Tx.select({ Id: Consents.Id }).from(Consents)
    .where(and(eq(Consents.TenantId, G.TenantId), eq(Consents.IdentifierValue, G.IdentifierValue), eq(Consents.Purpose, G.Purpose), eq(Consents.Granted, false), notInArray(Consents.Source, Derived), gt(Consents.CreatedAt, G.EventAt)))
    .limit(1)
  await Tx.insert(Consents).values({
    TenantId: G.TenantId, SubjectId: G.ContactId, Purpose: G.Purpose, Channel: G.Purpose.slice("Marketing.".length), Granted: !Newer, NoticeVersion: G.NoticeVersion,
    Source: Newer ? "superseded" : G.Source, Evidence: G.Evidence, IdentifierValue: G.IdentifierValue, RecordedBy: null,
  })
}
```

`Consents` and its gate are those of `domains/messaging/consent-quiet-hours.md` (columns `Id` uuidv7 filled by Drizzle, `Channel` and `NoticeVersion` not null), extended with `IdentifierValue`, `Source`, `Evidence` and `RecordedBy`; rows go through `Tx.insert` so the uuidv7 `Id` that orders "latest row wins" is set. Holders include deleted, merged and shared-phone contacts, so `Contacts` needs plain `(TenantId, PhoneE164)` and `(TenantId, EmailNormalized)` indexes next to the partial unique ones. Copies written by inheritance, merge or supersession are ignored when deciding whether a delayed grant is stale (the original withdrawal is still there with its own time), so a fresh form grant is not blocked by the copy made seconds earlier for the new contact. Writing a `superseded` row as `Granted = false` keeps the gate's "latest row wins" read correct without changing it. Withdrawals for a phone use the `NormalizePhone` value; the STOP handler calls `WithdrawIdentifier` with the purpose of the channel the STOP came on, a rep's request with every marketing purpose.

## Verify

- [ ] `[M]` No CRM send path reaches a provider without the send-time gate (a test lists the send jobs).
- [ ] `[S]` STOP on a number, then a new contact with that number: the new contact gets no marketing.
- [ ] `[S]` A merge of granted and withdrawn contacts leaves the survivor withdrawn.
- [ ] `[S]` A delayed form grant older than a STOP is stored as superseded.
- [ ] `[S]` A rep's grant attempt returns `403` and writes nothing.

## Pitfalls

- **Consent only on the contact row** → a duplicate contact with the same phone gets offers after STOP → withdraw and inherit by identifier.
- **Merge keeping the survivor's consent** → a withdrawal on the loser is lost → withdrawal wins.
- **Reps toggling consent on** → no evidence and complaints → grants only from the person.

## Related

`domains/messaging/consent-quiet-hours.md` · `domains/crm/contacts-dedup.md` · `domains/crm/lead-capture-forms.md` · `domains/crm/complaints.md` · `security/privacy-law-egypt.md` · `domains/crm/marketing-journeys.md`
