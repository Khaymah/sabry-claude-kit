# Citizen complaints

- **Situation:** a ministry, governorate, city council, utility or public hospital takes complaints (شكاوى المواطنين) from a portal, hotline, WhatsApp or a paper form, routes them to the responsible department, must reply within a set number of working days, escalates late ones, and lets the citizen follow up by a tracking number; "the employee I complained about read my complaint", "closed without any reply", the same water cut reported by 3,000 people.
- **Skip when:** customer support for a company (`domains/support/helpdesk-tickets.md`, whose messages, assignment and merge rules this file builds on); requests for a service with a fee (`domains/government/e-service-applications-fees.md`).
- **Decision:** a complaint is a helpdesk-style ticket with a public tracking number plus a random access token (never the number alone), a complainant identity visible only to the complaints unit, and a routing record per department; anyone named in the complaint and their reporting line are excluded from it by one visibility predicate, a statutory reply deadline in working days is stored at registration and escalated, and closing requires a reply to the citizen and a closure reason code. Deadlines, categories and codes are defaults when the project has none; the owner's regulations win; identity protection, the exclusion rule and token-based public access are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One office, a web form, manual routing, reply by SMS |
| Standard | Several departments, statutory deadlines with escalation, anonymous complaints, complaints against employees, citizen appeal of closure |
| Advanced | National or governorate scale, incident grouping, inspection follow-up, public dashboards |

## Rules

### Minimum — always, never cut

- `Complaints(Id, TenantId, Number, AccessTokenHash, Channel, CategoryId, GovernorateId, ComplainantId null, IsAnonymous, Status, DepartmentId, AssignedTo, DueOn, ClientRequestId, Version)` with unique `(TenantId, Number)` and `(TenantId, ClientRequestId)`; the number from `NextNumber(Tx, TenantId, "Complaint", Year)`, the token 128 random bits shown once and stored as a hash.
- Public status checks need number plus token (or an OTP to the registered phone); a wrong pair answers the same `404` as a missing number, with a rate limit per IP and number.
- Complainant name, national ID, phone and address live in `Complainants`, readable with `Complaints.ReadIdentity` (the complaints unit) only; department staff see the complaint text and a masked contact.
- A complaint that names employees (one `ComplaintSubjects(TenantId, ComplaintId, EmployeeId)` row each, written in the registration transaction) is invisible to that employee and to everyone above them in their reporting line (`domains/hr/org-chart-positions.md`), whatever their role; the predicate is part of every list, search, count and export.
- Closing needs a public reply message and a `ClosureReason` from the catalogue (Resolved, NotInJurisdiction, Duplicate, InsufficientInfo, Referred) → else `409 REPLY_REQUIRED` / `400 VALIDATION_FAILED`.
- Bodies 10–5,000 characters, attachments via `backend/files/uploads.md`; phones normalised with `NormalizePhone`; every query and UPDATE filters `TenantId`.

### Standard — adds

- Statuses `Registered → Routed → InProgress → Replied → Closed`, plus `Reopened` and `Merged`, through guarded transitions; `StatusHistory` keeps who and when (`backend/workflows/state-machines.md`).
- Reply deadline `DueOn` = registration date + the category's working days on the authority's calendar (`backend/data/working-days-holidays-calendar.md`), stored at registration; rerouting to another department does not reset it unless the category changes by decision.
- Escalation ladder from `DueOn` (`backend/workflows/reminders-escalations.md`): department head at −2 working days, the complaints unit on the day, the inspection or governor's office at +5; each step once.
- Internal notes are `Internal` messages, never visible on the public status page, SMS or export (`CustomerVisible` helper of `helpdesk-tickets.md`).
- Anonymous complaints get number and token only; no contact field is stored, and lost tokens cannot be recovered (stated on the form).
- Citizen appeal: within N days of `Closed` (rule row), the citizen can reopen once with a reason; a second appeal goes to the complaints unit's supervisor only.
- Duplicate from the same complainant within 7 days on the same category and location is linked, not counted twice; `Merged` keeps both texts.
- Counts per governorate, category and department come from stored timestamps; complainant identity never appears in reports.

### Advanced — adds

- Incidents: many complaints about one event (a water cut in one district) are grouped under an `Incident`; one public update reaches every linked complainant by SMS through the outbox.
- Whistle-blowing category routed only to the inspection unit, with identity encrypted under a separate key.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Complaint names an employee of the licensing department; it is routed there | Employee and their managers get `404` on it and do not see it in lists or counts; the department's other staff handle it |
| Head of the department is the subject | Routed to the complaints unit or the next level up; never to the head's own queue |
| Status page with the correct number and a wrong token | `404`, same body and timing as an unknown number; attempt counted for the rate limit |
| Officer closes with no reply text | `409 REPLY_REQUIRED` |
| Department staff open the complainant's phone | Masked `010*****678`; the full value needs `Complaints.ReadIdentity` and writes an audit row |
| Complaint registered Thursday 2026-12-03, 5 working days, Sunday–Thursday week, a holiday row on Sunday 2026-12-06 | `DueOn` = Sunday 2026-12-13 (registration day not counted; Friday, Saturday and the holiday skipped); stored at registration |
| Bot submits 2,000 complaints from rotating IPs | OTP to a phone for identified complaints, CAPTCHA and rate limits for anonymous ones (`security/captcha-bot-defence.md`) → `429` |
| Data at 100×: 15k complaints a day after a power cut, 5M stored | Grouped into an incident; queues on partial index `(TenantId, DepartmentId, DueOn) WHERE "Status" IN ('Routed','InProgress','Reopened')`; reports aggregate per day and governorate |
| Twice / parallel: two officers close the same complaint | Guarded update on `Status = 'Replied'`: one closes, the other `409 INVALID_TRANSITION` |
| Twice: citizen submits the form twice (double tap) | Unique `(TenantId, ClientRequestId)`: the same number and token are returned |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const CanSeeComplaint = (TenantId: string, EmployeeId: string, DepartmentIds: string[]) => and(
  eq(Complaints.TenantId, TenantId),
  inArray(Complaints.DepartmentId, DepartmentIds),
  sql`NOT EXISTS (SELECT 1 FROM "ComplaintSubjects" S WHERE S."TenantId" = ${TenantId} AND S."ComplaintId" = ${Complaints.Id}
    AND (S."EmployeeId" = ${EmployeeId} OR S."EmployeeId" IN (SELECT R."EmployeeId" FROM "ReportingLines" R WHERE R."TenantId" = ${TenantId} AND R."ManagerId" = ${EmployeeId})))`,
)

export async function PublicStatus(TenantId: string, Number: string, Token: string) {
  if (!/^[A-Z0-9-]{6,24}$/.test(Number) || Token.length < 20 || Token.length > 64) throw new AppError("COMPLAINT_NOT_FOUND", 404)
  const [Row] = await db.select({ Id: Complaints.Id, Status: Complaints.Status, DueOn: Complaints.DueOn, AccessTokenHash: Complaints.AccessTokenHash })
    .from(Complaints).where(and(eq(Complaints.TenantId, TenantId), eq(Complaints.Number, Number)))
  const Expected = Row?.AccessTokenHash ?? DummyHash
  if (!SafeEqualHex(TokenHash(Token), Expected) || !Row) throw new AppError("COMPLAINT_NOT_FOUND", 404)
  const Replies = await db.select({ Body: ComplaintMessages.Body, CreatedAt: ComplaintMessages.CreatedAt }).from(ComplaintMessages)
    .where(and(eq(ComplaintMessages.TenantId, TenantId), eq(ComplaintMessages.ComplaintId, Row.Id), eq(ComplaintMessages.Visibility, "Public")))
    .orderBy(desc(ComplaintMessages.CreatedAt)).limit(20)
  return { Status: Row.Status, DueOn: Row.DueOn, Replies }
}
```

`ReportingLines` holds every (manager, employee) pair of the chain, maintained from the org chart, so one `IN` covers all levels. `SafeEqualHex` compares in constant time and the dummy hash keeps the miss path the same length (`security/timing-attacks-comparisons.md`). The route is rate-limited per IP and per number before this runs.

Other stacks: the same predicate as a global scope; identity in a separate table with its own permission.

## Verify

- [ ] `[M]` The named employee and each manager above them get 404 on the complaint and do not see it in any count.
- [ ] `[M]` The public status page never returns identity fields or internal notes; a wrong token gives the same 404 as an unknown number.
- [ ] `[S]` `DueOn` skips weekends and holidays; the ladder fires each step once.
- [ ] `[S]` Closing without a reply is refused.
- [ ] `[A]` One incident update reaches every linked complainant once.

## Pitfalls

- **Routing by department only** → the accused employee reads the complaint and the complainant's phone → subject exclusion predicate and identity in its own table.
- **Tracking by number alone** → anyone reads others' complaints by counting → number plus token.
- **Closing as "done" with no reply** → citizens never learn the outcome → reply required with a reason code.

## Related

`domains/support/helpdesk-tickets.md` · `backend/workflows/reminders-escalations.md` · `backend/data/working-days-holidays-calendar.md` · `domains/hr/org-chart-positions.md` · `security/personal-data.md` · `security/enumeration-attacks.md`
