# Student behaviour notes

- **Situation:** behaviour and discipline records (ملاحظات سلوكية، انضباط، استدعاء ولي امر), praise and concerns, a fight involving several students, bullying, notes from the social worker (الاخصائي الاجتماعي), points and escalation after repeated incidents, parents seeing notes in the app, a parent disputing a note, confidential counselling or child-protection concerns.
- **Skip when:** the school keeps behaviour only on paper files and nothing is shown to parents.
- **Decision:** an incident is one internal record with a staff description, and each involved student gets their own involvement row with a role, a guardian-facing summary written for that family and a visibility flag; guardians and students read only their own child's involvement rows, never the staff description or other children's names, and confidential categories are readable only by the counsellor and principal. Notes are never deleted: edits are versions and removal is a withdrawal with a reason. Categories, points, thresholds and retention the owner or the school's policy states win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Staff record notes per student, visible to staff only |
| Standard | Incidents with several students, guardian-visible summaries, praise and concern categories, points and escalation, appeals, confidential notes |
| Advanced | Behaviour plans with targets, merit systems shared with report cards, safeguarding case management |

## Rules

### Minimum — always, never cut

- Who sees what: the student and linked guardians (an `Active` link; a school that wants a separate switch adds `CanViewBehaviour` to the link) see only their own child's involvement rows marked `VisibleToGuardian` (`domains/education/parent-portal.md`); teachers see non-confidential notes of students they teach this year; the homeroom teacher and social worker see all non-confidential notes of their students; only staff with `Behaviour.Confidential` (counsellor, principal) see confidential ones. Anything else, and any id from another school, is `404`, and list endpoints simply omit it.
- `BehaviourIncidents(AcademicYearId, OccurredAt, Category, Kind: Praise | Concern, Severity 1–3, StaffDescription, Confidential, ReportedBy, IdempotencyKey, Status: Open | Resolved | Withdrawn)` unique `(TenantId, ReportedBy, IdempotencyKey)`, and `IncidentStudents(IncidentId, StudentId, Role: Involved | Affected | Witness, GuardianSummary, VisibleToGuardian, Points, ActionTaken, Edited)` unique `(TenantId, IncidentId, StudentId)`.
- Guardian and student responses are built from an explicit column list (`GuardianSummary`, category label, date, action); `StaffDescription`, other involvement rows, the reporter's notes and other students' names are never selected for them.
- Edge validation: `StaffDescription` and `GuardianSummary` at most 2,000 characters, at most 30 students per incident, `OccurredAt` not in the future and at most one academic year back, category from the school's list; else `400 VALIDATION_FAILED`.
- Notes are never deleted: a change creates a version (`backend/data/versioned-records-history.md`), removal sets `Withdrawn` with a reason; both are audited (`backend/data/audit-log.md`).

### Standard — adds

- A teacher records incidents only for students they teach (or any student with `Behaviour.RecordAny`, for duty staff in the playground); the reporter's identity is shown to guardians only if the school chooses.
- `Affected` students (the bullied child) get a summary written for their family, such as "your child was supported by the social worker after an incident", never the other children's names.
- Confidential categories (bullying victim, family circumstances, health, self-harm, child protection) default to `Confidential = true` and `VisibleToGuardian = false`; child-protection concerns follow the school's safeguarding procedure outside app notifications.
- Notifications: guardians with `CanReceiveNotifications` get "a new note was added for <first name>, open the app" for guardian-visible notes; no category, description or points in push, SMS or WhatsApp.
- Points and escalation: rules as data (example: 3 concerns of severity 2 or more in 30 days → a meeting task for the homeroom teacher and social worker); a daily job creates tasks with unique `(TenantId, StudentId, RuleId, WindowStart)`; withdrawn notes stop counting.
- Appeals: a guardian can add one appeal per involvement row (unique), which a named staff member resolves with a reply; the note itself changes only through a staff edit.
- Retention: guardian visibility ends at the end of the academic year (default); records are deleted or anonymised after the period the owner's lawyer confirms; confidential records follow the safeguarding policy. Report cards show only the summary the school chooses (`domains/education/report-cards.md`).

### Advanced — adds

- Behaviour plans: targets and review dates per student, visible to the same people as the notes they reference.
- Merit points shared with report cards and house competitions as totals only.
- Safeguarding cases as their own restricted module with case owners; the behaviour note only links to it, and the link is visible only with `Behaviour.Confidential`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| A fight between three students | One incident, three involvement rows; each family sees only its child's summary and action; no names of the others anywhere in their responses |
| The bullied child's guardian opens the app | Sees the summary written for them as `Affected`; never the staff description or the other children |
| Teacher of 2A requests notes of a student in 3B they do not teach | `404 NOT_FOUND`; the student's notes list omits them |
| Homeroom teacher lists a student's notes that include a confidential counselling note | The confidential note is not in the list and its id returns `404` |
| Note edited after the guardian read it | The guardian sees the current version marked "edited"; staff see the history |
| Note withdrawn after a guardian's appeal | Gone from guardian and teacher views, excluded from points and escalation; the audit row keeps who withdrew it and why |
| Notes imported from last year's spreadsheets | Imported with `VisibleToGuardian = false` and reviewed before anything is shown |
| Guardian of another child, a restricted guardian, or another school's id | `404 NOT_FOUND` through the guardian link and `TenantId` |
| Data at 100×: 5,000 students, 40,000 notes a year | Timelines read `IncidentStudents (TenantId, StudentId)` joined to incidents ordered by `OccurredAt DESC` with keyset pages (`backend/api/pagination.md`); the teacher's view joins their classes, never loads all notes and filters in code |
| Twice / parallel: a teacher double-submits the same incident | The client's idempotency key is unique per reporter; the second returns the first incident |
| Twice / parallel: the escalation job runs twice | Unique `(TenantId, StudentId, RuleId, WindowStart)`: one meeting task |

## Example — Standard, Bun + Hono + Drizzle

```ts
App.get("/parent/children/:StudentId/behaviour", async (C) => {
  const Ctx = C.get("Ctx")
  const StudentId = C.req.param("StudentId")
  if (!z.uuid().safeParse(StudentId).success) throw new AppError("NOT_FOUND", 404)
  const Link = await db.select({ Id: GuardianLinks.Id }).from(GuardianLinks)
    .where(and(eq(GuardianLinks.TenantId, Ctx.TenantId), eq(GuardianLinks.GuardianUserId, Ctx.UserId), eq(GuardianLinks.StudentId, StudentId), eq(GuardianLinks.Status, "Active")))
  if (!Link.length) throw new AppError("NOT_FOUND", 404)
  const Rows = await db.select({
    IncidentId: BehaviourIncidents.Id, OccurredAt: BehaviourIncidents.OccurredAt, Kind: BehaviourIncidents.Kind, Category: BehaviourIncidents.Category,
    Summary: IncidentStudents.GuardianSummary, ActionTaken: IncidentStudents.ActionTaken, Edited: IncidentStudents.Edited,
  }).from(IncidentStudents)
    .innerJoin(BehaviourIncidents, and(eq(BehaviourIncidents.TenantId, IncidentStudents.TenantId), eq(BehaviourIncidents.Id, IncidentStudents.IncidentId)))
    .where(and(eq(IncidentStudents.TenantId, Ctx.TenantId), eq(IncidentStudents.StudentId, StudentId), eq(IncidentStudents.VisibleToGuardian, true),
      eq(BehaviourIncidents.Confidential, false), ne(BehaviourIncidents.Status, "Withdrawn"), eq(BehaviourIncidents.AcademicYearId, CurrentYearId(Ctx))))
    .orderBy(desc(BehaviourIncidents.OccurredAt), desc(BehaviourIncidents.Id)).limit(50)
  return C.json(Rows)
})
```

The select lists only guardian-facing columns, so a later column added to the incident cannot leak by default; a snapshot test pins the response keys. `CurrentYearId` returns the current academic year's id as a value. Keyset paging continues from the last `(OccurredAt, Id)`. Typechecked against drizzle-orm 0.45 and hono 4.

Other stacks: a dedicated guardian read model or view with only the guardian columns; never serialise the incident entity for parents.

## Verify

- [ ] `[M]` A guardian response for a three-student incident contains no other student's name or id (snapshot test).
- [ ] `[M]` Confidential notes are absent for every role except `Behaviour.Confidential`, in lists and by id.
- [ ] `[S]` Push and SMS texts for a new note contain no category or description.
- [ ] `[S]` A withdrawn note stops counting towards escalation.
- [ ] `[S]` A teacher gets 404 for a student they do not teach.
- [ ] `[A]` A safeguarding case link is invisible to the homeroom teacher.

## Pitfalls

- **One description shared by all involved families** → every parent learns the other children's names and part → per-student guardian summary.
- **`SELECT *` serialised to the parent app** → staff descriptions leak when a column is added → explicit guardian columns.
- **Deleting a disputed note** → no record of what was shown or decided → versions and withdrawal with reason.
- **"Ahmed hit a classmate" in a push notification** → minors' behaviour on lock screens and shared phones → "a new note, open the app".

## Related

`domains/education/parent-portal.md` · `domains/education/report-cards.md` · `backend/data/versioned-records-history.md` · `backend/data/audit-log.md` · `backend/workflows/reminders-escalations.md` · `security/personal-data.md` · `domains/messaging/notifications.md`
