# Consent forms

- **Situation:** informed consent before a procedure or surgery (اقرار موافقة), consent to treatment, photos or data sharing, signing on a tablet, a guardian signing for a child, "the patient withdrew consent", "we changed the form text".
- **Skip when:** consent is on paper only and nothing in the system checks it; scan it as an attachment (`backend/files/uploads.md`).
- **Decision:** form templates are versioned and immutable once published; a signature row records exactly which version, who signed (patient or guardian and relation), how, and when, with a stored rendered copy and its hash. Withdrawal is a new row effective from its time, never a delete, and actions that need consent check for a valid, non-withdrawn signature on the server at the moment they start. Statuses, signature methods and validity periods the owner or counsel states win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few fixed forms signed on paper, recorded as "signed" with a scan |
| Standard | Digital signing on a tablet, versioned templates, consent required before procedures, withdrawal |
| Advanced | OTP or remote signing, witness flows, consent scopes for data sharing and research, expiry and re-consent campaigns |

## Rules

### Minimum — always, never cut

- Every query filters by `TenantId`; consent records are clinical data with the access rules of `domains/healthcare/patient-records.md`.
- A signed consent is never updated or deleted, including by admins; correction means a new signature.
- What the patient saw is stored: template version id and the rendered document (PDF) with a SHA-256 hash, saved at signing time.

### Standard — adds

- `ConsentTemplates(Id, TenantId, Code, Version, Language, Body, Status: Draft | Published | Retired, PublishedAt)`; unique `(TenantId, Code, Version, Language)`. Publishing freezes the body; edits make a new version.
- `Consents(Id, TenantId, PatientId, TemplateId, Scope: VisitId | ProcedureId | General, SignedBy: Patient | Guardian, GuardianName, GuardianRelation, Method: Tablet | Otp | Paper, SignatureFileId, DocumentFileId, DocumentSha256, SignedAt, ValidUntil null, WitnessUserId null)`.
- `ConsentWithdrawals(ConsentId unique, WithdrawnAt, Reason, RecordedBy)`. A consent is valid when signed, `ValidUntil` is null or in the future, and no withdrawal row exists.
- Starting a procedure that requires consent checks validity in the same transaction as the status change to `InProgress`; missing → 409 `CONSENT_REQUIRED`.
- A patient below the consent age needs `SignedBy = 'Guardian'` with name and relation. The age is computed from the birth date on the signing date in `Africa/Cairo`; the threshold is a setting (`ConsentAgeYears`, 18 in the examples below) whose legal value, per procedure type, comes from the owner's counsel, not this file.
- Each signing session has an id used as the idempotency key (unique `(TenantId, SigningSessionId)` on `Consents`), so a retried submit returns the same consent and PDF.
- Withdrawal does not undo what already happened: actions before `WithdrawnAt` stand; anything scheduled after it that depends on consent is blocked and flagged for staff.

### Advanced — adds

- OTP signing for remote consent: the OTP is sent to the patient's verified phone, bound to the document hash (`backend/auth/otp.md`).
- Patients who cannot write sign by thumbprint with a staff witness recorded.
- Re-consent when a template's major version changes, by a job that lists patients with ongoing consent-dependent processes.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Template text changed after 300 patients signed | New version; the 300 keep their version and stored PDF; new signatures use the new one |
| Procedure starts with consent signed for another procedure | 409 `CONSENT_REQUIRED`; scope must match the procedure or be `General` for that template |
| Consent age 18, patient is 17 years and 360 days on the signing date | Guardian signature required; 400 `GUARDIAN_REQUIRED` if `SignedBy = 'Patient'` |
| Patient withdraws consent for photo use after photos were taken | Withdrawal row; photos already taken stay with the record per counsel's rule; new uploads tagged for marketing are refused |
| Withdrawal while the procedure is in progress | Recorded with its time; the clinical team is alerted; the system does not cancel an in-progress procedure on its own |
| Consent with `ValidUntil` yesterday, procedure today | Not valid: 409 `CONSENT_REQUIRED`; the patient signs again |
| Stored PDF hash does not match the file on re-check | Alert as tampering or storage corruption; the consent shows as unverifiable |
| Paper consents from before the system | Imported with `Method = 'Paper'`, a scan and the date written on paper; valid for their stated scope |
| Data at 100×: 5M consents, procedure starts at 50/s across branches | Validity check reads a handful of rows by index `(TenantId, PatientId, TemplateId)` with the withdrawal joined by unique `ConsentId`; PDFs in object storage, not the database; the start transaction holds one procedure row lock for milliseconds |
| Staff open, sign against or start a procedure with a patient, consent or procedure id from another tenant or outside their branch | `404 NOT_FOUND`; every lookup carries `TenantId` and the branch scope; the signature image is capped (default 1 MB, PNG only) and the PDF is served only through an expiring signed link |
| Twice / parallel: "sign" submitted twice from the tablet | Idempotency key per signing session: one consent row, one PDF; the second returns the first |
| Twice / parallel: withdrawal and procedure start at the same moment | Both lock the consent row; if withdrawal commits first the start gets 409; if the start commits first the withdrawal is recorded after it and staff are alerted |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function StartProcedure(Ctx: TCtx, ProcedureId: string) {
  return db.transaction(async (Tx) => {
    const [Proc] = await Tx.select().from(Procedures)
      .where(and(eq(Procedures.TenantId, Ctx.TenantId), eq(Procedures.Id, ProcedureId), eq(Procedures.Status, "Scheduled")))
      .for("update")
    if (!Proc) {
      const [Seen] = await Tx.select({ Id: Procedures.Id }).from(Procedures)
        .where(and(eq(Procedures.TenantId, Ctx.TenantId), eq(Procedures.Id, ProcedureId)))
      throw Seen ? new AppError("PROCEDURE_STATE", 409) : new AppError("NOT_FOUND", 404)
    }
    if (Proc.ConsentTemplateCode) {
      const Candidates = await Tx.select({ Id: Consents.Id }).from(Consents)
        .innerJoin(ConsentTemplates, eq(ConsentTemplates.Id, Consents.TemplateId))
        .where(and(
          eq(Consents.TenantId, Ctx.TenantId), eq(Consents.PatientId, Proc.PatientId),
          eq(ConsentTemplates.Code, Proc.ConsentTemplateCode),
          or(eq(Consents.ProcedureId, Proc.Id), eq(Consents.Scope, "General")),
          or(isNull(Consents.ValidUntil), gt(Consents.ValidUntil, sql`now()`)),
        ))
        .for("share", { of: Consents })
      const [Valid] = Candidates.length ? await Tx.select({ Id: Consents.Id }).from(Consents)
        .leftJoin(ConsentWithdrawals, eq(ConsentWithdrawals.ConsentId, Consents.Id))
        .where(and(eq(Consents.TenantId, Ctx.TenantId), inArray(Consents.Id, Candidates.map((C) => C.Id)), isNull(ConsentWithdrawals.ConsentId)))
        .limit(1) : []
      if (!Valid) throw new AppError("CONSENT_REQUIRED", 409)
    }
    const [Row] = await Tx.update(Procedures).set({ Status: "InProgress", StartedAt: sql`now()`, StartedBy: Ctx.UserId })
      .where(and(eq(Procedures.TenantId, Ctx.TenantId), eq(Procedures.Id, Proc.Id))).returning()
    return Row
  })
}
```

Withdrawal takes `FOR UPDATE` on the consent row before inserting its withdrawal, so it waits for the `FOR SHARE` above. The withdrawal check is a second statement after the lock on purpose: a re-check after waiting on a lock does not re-read other tables, so a join in the locking query would miss a withdrawal committed meanwhile.

Other stacks: same check inside the transaction that starts the procedure.

## Verify

- [ ] `[M]` No API or admin path updates or deletes a `Consents` row (route test plus revoked DB privileges).
- [ ] `[S]` A procedure without a valid consent cannot move to `InProgress`.
- [ ] `[S]` Publishing a new template version leaves old signatures pointing at the old version and PDF.
- [ ] `[S]` A minor's consent signed as `Patient` is rejected.
- [ ] `[A]` OTP signing fails if the document hash changed after the OTP was sent.

## Pitfalls

- **Linking a signature to the template code only** → nobody can prove which text was signed → version id plus stored PDF and hash.
- **Deleting a consent on withdrawal** → no proof the earlier procedure was consented → withdrawal row.
- **Consent checked only in the UI** → procedures start without it → server check in the start transaction.

## Related

`domains/healthcare/patient-records.md` · `backend/files/uploads.md` · `backend/auth/otp.md` · `security/personal-data.md` · `backend/data/audit-log.md` · `backend/files/pdf-generation.md`
