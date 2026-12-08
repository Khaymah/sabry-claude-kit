# Parent portal

- **Situation:** parents logging in to see grades, attendance and fees (بوابة اولياء الامور), a parent with several children in the school, switching between children, both parents with accounts, divorced parents and custody restrictions, paying fees for all children at once, "a parent saw another student's grades".
- **Skip when:** students are adults managing their own accounts and parents never log in.
- **Decision:** a parent sees a child only through an active `GuardianLinks(GuardianUserId, StudentId, Relation, Permissions)` row created or verified by the school, resolved server-side on every request; the selected child is a request parameter checked against those links, never a trusted id. Each link carries its own permissions (grades, attendance, fees, pickup), so one guardian can be restricted without touching another. Link rules, permission names and the age policy the owner or the school states win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One guardian account per child, read-only grades and attendance |
| Standard | Several children per parent, two guardians per child, per-link permissions, fee payment |
| Advanced | Custody restrictions with legal documents, adult students controlling guardian access, guardian-initiated link requests with verification |

## Rules

### Minimum — always, never cut

- Every parent endpoint takes the child as a path parameter and loads it with a join to `GuardianLinks` on `GuardianUserId = session user`, `Status = 'Active'` and the needed permission; no link → 404, not 403 (`backend/auth/rbac.md`).
- Tenant filter on every query (`backend/data/multi-tenancy.md`); one guardian account may have children in two schools (tenants) only through separate links per tenant.
- Links are created by school staff (or verified by them); a parent cannot create a link by entering a student code alone.
- List endpoints for parents (grades, attendance, invoices) filter by the linked student ids; no endpoint returns class-wide data with other students' names, marks or rank unless the school chose to show anonymous class statistics.

### Standard — adds

- `GuardianLinks(TenantId, GuardianUserId, StudentId, Relation, CanViewGrades, CanViewAttendance, CanPayFees, CanReceiveNotifications, Status: Pending | Active | Revoked, VerifiedBy)` with unique `(TenantId, GuardianUserId, StudentId)`.
- Child switcher: the dashboard lists linked children from links; the selected child id is stored client-side only for convenience, never trusted.
- Revoking a link takes effect on the next request (links are read per request, or cached with a version bump on change, as in `backend/auth/scoped-access.md`).
- Notifications (absence, grades published, fee due) go to each guardian with `CanReceiveNotifications` on the link, once per guardian per event.
- Paying for several children in one checkout creates one payment allocated to each child's installments; every child in the basket must have a link with `CanPayFees` (`domains/education/fees-installments.md`).
- Guardian invitation and phone or email verification follow `backend/auth/invitations.md` and `backend/auth/otp.md`; an existing account with the same verified phone is linked, not duplicated.

### Advanced — adds

- Custody restriction: an admin sets a link to `Revoked` or reduces permissions with a reason and a document; the restricted guardian sees no trace of the child (404), and the change is audited.
- Adult students (age set by the owner) choose which guardian links stay active.
- Guardian-initiated link requests with a code given by the school on paper (at least 10 characters from a CSPRNG, stored hashed), expiring and single-use, at most 5 attempts per guardian per hour, ending as `Pending` until staff verify.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Parent changes the child id in the URL to a classmate's | 404 `NOT_FOUND`; no difference in timing or message from a nonexistent id |
| Parent of 3 children, one moved to another school (tenant) | That child disappears from the switcher; past invoices for that child stay accessible only if the school keeps the link `Active` for billing |
| Father's link revoked by court order while he is signed in | Next request for that child is 404; pending notifications for him are dropped by the sender re-checking the link |
| Mother has `CanPayFees`, father does not | Father sees fees read-only; the pay endpoint returns 404 for him on that child |
| Basket pays fees for 2 children, one link lacks `CanPayFees` | 404 naming no child, for the whole basket, before any payment is created; nothing is charged |
| Class average and rank shown to parents | Only aggregated numbers the school enabled; never a list of other students |
| Two guardians with the same phone (shared family phone) | One account cannot belong to two people; the school links the second guardian by a different phone or email |
| Old student records with a parent phone but no guardian account | Migration creates `Pending` links; parents activate by verifying that phone, never by entering the student's name |
| Data at 100×: 30,000 guardians opening grades on result day | Link lookup is an indexed join on `(GuardianUserId, StudentId)`; results come from published snapshots (`domains/education/grading.md`), cacheable per student and version |
| Twice / parallel: staff revoke a link while the guardian is paying | The payment transaction re-checks the link `FOR SHARE`; revoke takes `FOR UPDATE`; if revoke commits first, the payment is refused before calling the gateway |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function LinkedStudent(Ctx: TCtx, StudentId: string, Permission: "CanViewGrades" | "CanViewAttendance" | "CanPayFees") {
  return and(
    eq(GuardianLinks.TenantId, Ctx.TenantId),
    eq(GuardianLinks.GuardianUserId, Ctx.UserId),
    eq(GuardianLinks.StudentId, StudentId),
    eq(GuardianLinks.Status, "Active"),
    eq(GuardianLinks[Permission], true),
  )
}

App.get("/parent/children/:StudentId/grades", async (C) => {
  const Ctx = C.get("Ctx")
  const StudentId = C.req.param("StudentId")
  if (!IsUuid(StudentId)) throw new AppError("NOT_FOUND", 404)
  const Rows = await db.select({ Course: PublishedGrades.CourseId, Total: PublishedGrades.TotalPct, Letter: PublishedGrades.Letter })
    .from(PublishedGrades)
    .innerJoin(GuardianLinks, eq(GuardianLinks.StudentId, PublishedGrades.StudentId))
    .where(and(LinkedStudent(Ctx, StudentId, "CanViewGrades"), eq(PublishedGrades.TenantId, Ctx.TenantId), IsLatestVersion(PublishedGrades)))
  if (!Rows.length && !(await HasLink(Ctx, StudentId, "CanViewGrades"))) throw new AppError("NOT_FOUND", 404)
  return C.json(Rows)
})
```

Every parent route uses `LinkedStudent`; a route-enumeration test fails the build when a `/parent/` route does not.

Other stacks: a query scope or policy that joins the link table; never a check on a child id list held in the session.

## Verify

- [ ] `[M]` For every `/parent/` route, a guardian of child A requesting child B gets 404 (generated test over the route list).
- [ ] `[S]` Revoking a link denies the next request without signing out.
- [ ] `[S]` A guardian without `CanPayFees` cannot start a payment for that child.
- [ ] `[S]` A multi-child basket with one unpermitted child creates no payment.
- [ ] `[A]` A restricted guardian sees no trace of the child in lists, notifications or search.

## Pitfalls

- **Children ids stored in the token at login** → revoked links keep working until the token expires → read links per request or version them.
- **403 for someone else's child** → confirms the student exists → 404.
- **Class ranking lists in the parent view** → other children's grades leak → aggregates only.

## Related

`backend/auth/scoped-access.md` · `backend/auth/rbac.md` · `backend/auth/invitations.md` · `security/personal-data.md` · `domains/education/fees-installments.md` · `domains/education/grading.md` · `domains/education/attendance.md`
