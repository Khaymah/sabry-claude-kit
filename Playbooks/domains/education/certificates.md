# Certificates

- **Situation:** issuing course or graduation certificates (شهادة), a verification code or QR on the certificate, employers checking a certificate online, a misspelled name that needs reissuing, revoking a certificate issued by mistake or for cheating, Arabic and English names.
- **Skip when:** certificates are printed by hand outside the system and nobody verifies them online.
- **Decision:** a certificate is an immutable snapshot (holder name, course, grade, dates, issuer) with a serial number and a separate random verification code; issuing is allowed only when the server confirms eligibility, and the PDF is rendered once from the snapshot and stored with its hash. Corrections reissue a new certificate that supersedes the old one; revocation is a status with a reason, and the public verification page shows the current status of any code. Numbering, eligibility rules and what the public page shows are the owner's to state and win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Certificates issued by an admin, a serial number, no public verification |
| Standard | Eligibility checks, public verification by code or QR, reissue and revocation |
| Advanced | Bulk issuing for a whole cohort, digital signatures on the PDF, verification API for third parties |

## Rules

### Minimum — always, never cut

- Every admin query filters by `TenantId`; issuing needs `Certificates.Issue`.
- `Certificates(TenantId, Serial, VerifyCode, StudentId, HolderNameAr, HolderNameEn, CourseTitle, GradeText, CompletedOn date, IssuedOn date, IssuedBy, Status: Issued | Superseded | Revoked, SupersedesId, RevokedAt, RevokedReason, PdfFileId, PdfSha256)`; the holder and course fields are copied at issue and never updated.
- Eligibility is checked on the server at issue: enrollment still `Enrolled` (not `Dropped` or `Withdrawn`) in a course run that has ended, published final grade passing (`domains/education/grading.md`), attendance threshold if the course has one, no unpaid balance if the owner requires it. A failed rule → 409 `NOT_ELIGIBLE` listing the reasons.
- One active certificate per `(StudentId, CourseRunId)`: partial unique index `WHERE "Status" = 'Issued'`.

### Standard — adds

- `Serial` is human-readable per tenant and year (`CERT-2026-000451`) from a counter row; `VerifyCode` is 10+ random characters from an unambiguous alphabet (no `0/O`, `1/I`), unique, never derived from the serial or the id.
- Public verification `GET /verify/:Code` needs no login, is rate-limited per IP (`backend/reliability/rate-limit.md`), and returns only: status, holder name, course title, completion date, issuer. No email, phone, national id or grade details unless the owner chooses.
- An unknown code and a malformed code return the same 404 response.
- Reissue (name correction, grade change after re-publish): one transaction marks the old `Superseded` and inserts a new certificate with `SupersedesId` and a new serial and code; verifying the old code shows "superseded" and the issue date of the replacement, not its details.
- Revocation needs a reason and `Certificates.Revoke`; it is audited (`backend/data/audit-log.md`); verifying shows "revoked" with the date.
- PDF rendered by a job from the snapshot, stored privately, hash saved; downloads use expiring links. Arabic names render RTL with an embedded Arabic font.

### Advanced — adds

- Bulk issue for a cohort as a job, idempotent per `(StudentId, CourseRunId)`, with a report of who was not eligible and why.
- PDF signed with the institution's certificate; the verification page shows the hash so a printed copy can be compared.
- Verification API for employers with API keys (`backend/auth/api-keys.md`) and per-key quotas.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Student passed the course but has an unpaid balance and the owner requires payment | 409 `NOT_ELIGIBLE` with `UNPAID_BALANCE`; issued after payment |
| Grade re-published lower after the certificate was issued, now failing | Certificate is not changed automatically; staff are alerted to revoke or keep, by the owner's rule |
| Name misspelled, student asks for a correction | New certificate with a new serial and code; old one `Superseded`; old code verifies as superseded |
| Verify with code typed in lowercase or with spaces | Normalised (trim, uppercase, remove spaces and dashes) before lookup |
| Brute-force attempts on `/verify/` | Rate limit returns 429 after the threshold; codes have enough entropy that guessing is impractical |
| Revoked certificate verified | 200 with `Status: Revoked`, revocation date, no grade |
| Student's account deleted under a privacy request | Certificate kept as an issued record per retention; verification still works with the holder name; contact data removed (`backend/data/data-retention.md`) |
| Certificates issued before verification codes existed | Backfill random codes in a migration; their serials are unchanged; reprints include the new QR |
| `CompletedOn` near midnight Cairo | Stored as a `date` from the Cairo date of completion, never derived from a UTC timestamp at render time |
| Data at 100×: cohort of 10,000 issued at once | Job in chunks of 500, serials from one counter update per chunk (`+ 500 RETURNING`), PDFs rendered in a separate queue |
| Admin issues for a student or course run id from another tenant | `404`; enrollment and grade are loaded with `TenantId`, nothing issued, no counter consumed |
| Twice / parallel: "issue" clicked twice, or bulk job retried | Partial unique index on active certificates per student and course run: one certificate; the second call returns it |
| Twice / parallel: reissue and revoke at the same moment | Both lock the old row; the second sees it no longer `Issued` and gets 409 with the current state |

## Example — Standard, Bun + Hono + Drizzle

```ts
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

export function NewVerifyCode(Length = 12) {
  const Bytes = crypto.getRandomValues(new Uint8Array(Length))
  return Array.from(Bytes, (B) => ALPHABET[B % ALPHABET.length]).join("")
}

export const NormaliseCode = (Input: string) => Input.toUpperCase().replace(/[\s-]/g, "")

App.get("/verify/:Code", RateLimit({ Key: "Ip", PerMinute: 20 }), async (C) => {
  const Code = NormaliseCode(C.req.param("Code"))
  if (!/^[A-Z2-9]{12}$/.test(Code)) return C.json({ Error: "NOT_FOUND" }, 404)
  const [Row] = await db.select({
    Status: Certificates.Status, HolderNameAr: Certificates.HolderNameAr, HolderNameEn: Certificates.HolderNameEn,
    CourseTitle: Certificates.CourseTitle, CompletedOn: Certificates.CompletedOn, Issuer: Tenants.DisplayName, RevokedAt: Certificates.RevokedAt,
  }).from(Certificates).innerJoin(Tenants, eq(Tenants.Id, Certificates.TenantId))
    .where(eq(Certificates.VerifyCode, Code))
  if (!Row) return C.json({ Error: "NOT_FOUND" }, 404)
  return C.json(Row)
})
```

`256 % 32 = 0`, so the modulo has no bias with this 32-character alphabet. The public route has no tenant from a session; the code itself is globally unique and the response carries the issuer.

Other stacks: a CSPRNG (`secrets.choice`, `RandomNumberGenerator`) for codes; never `Math.random` or a sequence.

## Verify

- [ ] `[M]` Issuing for a student without a passing published grade returns 409.
- [ ] `[S]` The verification response has only the agreed fields (snapshot test).
- [ ] `[S]` Reissue leaves exactly one `Issued` certificate; the old code shows superseded.
- [ ] `[S]` 30 verification requests a minute from one IP hit 429.
- [ ] `[A]` Re-running the cohort job issues no duplicates.

## Pitfalls

- **Verification code = serial or id** → anyone can enumerate certificates → separate random code.
- **Rendering the PDF from live student data** → a name change silently alters issued certificates → snapshot fields.
- **Deleting revoked certificates** → verification says "not found" instead of "revoked" → status with reason.

## Related

`domains/education/grading.md` · `domains/education/enrollment.md` · `backend/reliability/rate-limit.md` · `backend/data/audit-log.md` · `backend/reliability/background-jobs.md` · `backend/data/data-retention.md` · `backend/files/pdf-generation.md`
