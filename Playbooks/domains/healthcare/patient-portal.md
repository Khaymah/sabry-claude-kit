# Patient portal

- **Situation:** patients log in to see their results, prescriptions, visits and invoices (بوابة المريض / تطبيق المريض), a mother managing her children's files, one phone shared by the whole family, registering and proving who you are, results visible only after the doctor releases them, downloading a report PDF, "I changed the id in the link and saw someone else's results", the child grows up.
- **Skip when:** patients never log in (reports are handed or sent by the clinic); a hospital-group portal product owns patient access and we only push documents to it.
- **Decision:** a portal account sees a patient only through a verified `PatientPortalLinks(UserId, PatientId, Relation: Self | Guardian | Proxy, Scopes, ValidUntil, RevokedAt)` row, created when the account redeems a single-use code the clinic issued after checking identity in person (or an equivalent check the owner approves), and resolved on the server for every request; matching a phone number alone never links anyone. The portal shows only released content (signed entries of kinds the owner marks shareable, final results after the release delay, issued prescriptions, invoices), writes every clinical view to `RecordAccessLogs`, and its notifications say "a new item is in your portal" with no clinical content. Release delays, shareable kinds and the age at which guardian access ends are for the owner, the medical director and the lawyer; codes and names are defaults when the project has none.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Patients view their own invoices and appointments; clinical items handed on paper |
| Standard | Results, prescriptions and reports in the portal, guardian links for children, release delays, PDF downloads |
| Advanced | Proxy access for carers with limited scopes, messaging the doctor, consent and forms signed in the portal, access history shown to the patient |

## Rules

### Minimum — always, never cut

- Sign-in by phone OTP or password plus OTP (`backend/auth/otp.md`, `backend/auth/sessions.md`); phones normalised with `NormalizePhone` (`domains/egypt/phone-numbers.md`). A phone may belong to several patients; it is never the key to a record.
- Every portal route takes a `PatientId` and resolves it through the caller's active links with the scope the route needs, in the same query as the data (`backend/auth/scoped-access.md`); no link → `404`, never `403`, never the record.
- Link codes: at least 10 characters from `ShortCode` (`backend/data/ids-and-numbers.md`), stored as a hash, single use, expiring in 72 hours, bound to the patient, the relation and the phone the clinic recorded; redemption is a conditional update `WHERE "UsedAt" IS NULL AND "ExpiresAt" > now()` and is rate-limited per account and per IP (`backend/reliability/rate-limit.md`).
- Released content only: lab results `Final`/`Amended` after the owner's delay (`domains/healthcare/lab-results.md`), signed entries of shareable kinds, issued prescriptions; drafts and internal notes never.
- Each clinical view, download and print writes `RecordAccessLogs` with the portal user (`domains/healthcare/patient-records.md`); downloads are generated server-side and served by signed URLs valid minutes with `Cache-Control: no-store` (`backend/files/signed-urls-storage.md`).
- Push, SMS and email say "لديك نتيجة جديدة في البوابة" or "a new item is available", never test names, values or diagnoses (`domains/messaging/notifications.md`).
- Every query filters by `TenantId`; portal users of one clinic tenant never see another tenant's patients even with the same phone.

### Standard — adds

- Guardian links are created by the clinic for minors, with `ValidUntil` = the date the child reaches `GuardianAccessEndsAtAge`, a dated `LegalRules` row (confirm with the owner's lawyer; it may differ by record kind for older children), never a constant; a job revokes expired links and tells both sides, and the young adult gets a code for their own account.
- The patient selector lists only linked patients; switching patients is a request parameter checked on every call, never a session flag trusted later.
- Revoking a link (custody change, request by the adult patient) takes effect on the next request; open sessions do not keep access.
- Deleting the portal account removes the account and its links; clinical records stay under the retention rules (`domains/healthcare/patient-records.md`).
- Session idle timeout shorter than staff apps (owner setting, default 15 minutes) and step-up before downloading a full record export (`backend/auth/step-up-auth.md`).

### Advanced — adds

- Proxy links with narrow scopes (appointments only, invoices only) for carers.
- The patient sees their own access history (which staff role opened the file, when), from `RecordAccessLogs`.
- Secure messages to the care team stored as clinical correspondence; replies notify with generic text only.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Logged-in mother changes `PatientId` in `/patients/:id/results` to a neighbour's child | `404 NOT_FOUND`; no data, no access-log row for that child |
| New account registers with a phone that three family members share | Account created, no patient linked; the portal asks for the clinic's code |
| Link code typed wrong 10 times | Rate limit → `429` with `Retry-After`; codes are 10+ random characters, so guessing stays impractical |
| Code redeemed by an account whose verified phone differs from the one on the code | `404 LINK_CODE_INVALID`; the same response as a wrong code |
| Twice / parallel: the same code redeemed twice (double tap) | The conditional update lets one pass and creates the link; the second gets `404 LINK_CODE_INVALID` and the app reloads the linked patients |
| Lab result final at 10:00, release delay 24 hours | Hidden until 10:00 next day; the notification is enqueued for then |
| Result amended after the patient saw it | The new version shows marked "updated"; a generic "an item was updated" notification is sent once |
| Child reaches `GuardianAccessEndsAtAge` | Guardian link revoked by the nightly job; the mother's next request for that child → `404` |
| Data at 100×: 2M portal users, 5,000 requests/min at 9 a.m. after results release | Link resolution is one indexed lookup on the partial unique index `(TenantId, UserId, PatientId) WHERE "RevokedAt" IS NULL`; result lists keyset-paginated 20 per page; PDFs pre-generated by a job, not per request |
| Twice / parallel: the clinic revokes a guardian link while the guardian downloads | The download checks the link at request time; a download started before the revoke finishes, the next one is `404` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function RedeemLinkCode(Ctx: { TenantId: string; UserId: string; VerifiedPhone: string }, Code: string) {
  const Clean = Code.trim().toUpperCase()
  if (!/^[0-9A-HJKMNP-TV-Z]{10,16}$/.test(Clean)) throw new AppError("LINK_CODE_INVALID", 404)
  return db.transaction(async (Tx) => {
    const [Used] = await Tx.update(PortalLinkCodes).set({ UsedAt: sql`now()`, UsedBy: Ctx.UserId })
      .where(and(eq(PortalLinkCodes.TenantId, Ctx.TenantId), eq(PortalLinkCodes.CodeHash, KeyedHash(Clean)), eq(PortalLinkCodes.Phone, Ctx.VerifiedPhone),
        isNull(PortalLinkCodes.UsedAt), gt(PortalLinkCodes.ExpiresAt, sql`now()`)))
      .returning({ PatientId: PortalLinkCodes.PatientId, Relation: PortalLinkCodes.Relation, Scopes: PortalLinkCodes.Scopes, ValidUntil: PortalLinkCodes.LinkValidUntil })
    if (!Used) throw new AppError("LINK_CODE_INVALID", 404)
    const [Link] = await Tx.insert(PatientPortalLinks).values({ TenantId: Ctx.TenantId, UserId: Ctx.UserId, PatientId: Used.PatientId, Relation: Used.Relation, Scopes: Used.Scopes, ValidUntil: Used.ValidUntil })
      .onConflictDoNothing().returning({ PatientId: PatientPortalLinks.PatientId })
    await WriteAudit(Tx, { TenantId: Ctx.TenantId, ActorId: Ctx.UserId, Action: "Portal.LinkCreated", EntityType: "Patient", EntityId: Used.PatientId })
    return Link ?? { PatientId: Used.PatientId }
  })
}

export async function ResolvePortalPatient(Tx: TTx, Ctx: { TenantId: string; UserId: string }, PatientId: string, Scope: string) {
  const [Link] = await Tx.select({ PatientId: PatientPortalLinks.PatientId }).from(PatientPortalLinks)
    .where(and(eq(PatientPortalLinks.TenantId, Ctx.TenantId), eq(PatientPortalLinks.UserId, Ctx.UserId), eq(PatientPortalLinks.PatientId, PatientId),
      isNull(PatientPortalLinks.RevokedAt), or(isNull(PatientPortalLinks.ValidUntil), gte(PatientPortalLinks.ValidUntil, CairoToday())), sql`${Scope} = ANY(${PatientPortalLinks.Scopes})`))
  if (!Link) throw new AppError("NOT_FOUND", 404)
  return Link.PatientId
}
```

The partial unique index `(TenantId, UserId, PatientId) WHERE "RevokedAt" IS NULL` makes a second redemption for the same pair a no-op. `Scope` is a single string parameter, so `= ANY(column)` binds one value (not an array). Every portal handler calls `ResolvePortalPatient` and then queries with the returned id and the tenant filter. Typechecked against drizzle-orm 0.44.7 (tables and helpers as stubs).

Other stacks: the same link table and per-request resolution; never cache "allowed patients" in a long-lived token.

## Verify

- [ ] `[M]` Route enumeration with a patient id not linked to the caller returns 404 on every portal endpoint.
- [ ] `[M]` Notification templates contain no result names or values (snapshot test).
- [ ] `[S]` A result inside its release delay is absent from the list and the detail endpoint.
- [ ] `[S]` A revoked guardian link blocks the next request immediately.
- [ ] `[A]` The patient's access-history page lists staff opens with role and time.

## Pitfalls

- **Linking by phone number match** → a relative or the next owner of the number sees someone's records → clinic-issued code bound to the patient.
- **Selected patient stored in the session or JWT** → access survives revocation → resolve the link on every request.
- **Results visible the moment they are final** → patients read critical results before the doctor calls → release delay set by the owner.
- **Clinical words in push notifications** → diagnoses on lock screens and at the push provider → generic text.

## Related

`domains/healthcare/patient-records.md` · `domains/healthcare/lab-results.md` · `domains/education/parent-portal.md` · `backend/auth/scoped-access.md` · `backend/auth/otp.md` · `security/idor-object-access.md` · `security/privacy-law-egypt.md`
