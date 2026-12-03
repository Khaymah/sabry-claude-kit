# Telemedicine video consultations

- **Situation:** online consultations (كشف اونلاين / استشارة فيديو), the patient pays and joins a video call with the doctor, the join link, "the link opened for someone else", the call dropped and they must rejoin, the doctor did not show up, recording the call, chat and files during the call, the prescription after an online visit.
- **Skip when:** consultations by phone call or WhatsApp outside the system (record them as normal visits); a hosted telemedicine product owns booking and video and we only receive a summary.
- **Decision:** a video consultation is a clinic appointment with `Kind = 'Video'` (`domains/healthcare/clinic-appointments.md`); its room is created at the video provider by a job after the booking commits (Outbox, never inside the transaction), named by a random id, and each participant joins with a short-lived token our server signs on request after checking the caller is that appointment's patient (or a linked guardian) or its doctor and the time window is open. No patient name, phone or clinical text goes to the provider, room names, URLs or notifications; recording is off unless a signed consent row exists; notes and prescriptions go to the normal clinical records. Which provider, where it processes data, and the rules for remote prescribing and for patients abroad are for the owner, the medical director and the lawyer to confirm; codes and names are defaults when the project has none.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A few doctors, prepaid video visits, room per appointment, join tokens |
| Standard | Join window, rejoin, provider webhooks for attendance, doctor and patient no-show rules, refunds |
| Advanced | Waiting room with the next patient, chat and files, interpreters or a guardian as extra participant, consented recordings |

## Rules

### Minimum — always, never cut

- Join tokens are minted per request, per participant, valid 5 minutes for joining (the provider keeps the session alive after join), bound to the room and a random participant id; never a reusable link with a token in the URL that works for anyone.
- The join endpoint resolves the caller to the appointment's `PatientId` through the portal link (`domains/healthcare/patient-portal.md`) or to its `DoctorId`; any other appointment id → `404`.
- Room names and provider metadata are random ids (`ShortCode`, `backend/data/ids-and-numbers.md`); display names shown in our UI come from our API, not from the provider.
- Room creation and deletion are provider calls in jobs, after commit (`backend/reliability/background-jobs.md`, `backend/reliability/outbound-calls.md`), deduped by `DedupeKey = TeleRoom:<AppointmentId>`.
- Recording is off by default; turning it on needs a valid consent signature (`domains/healthcare/consent-forms.md`) and the recording is stored as clinical data in private storage.
- Notifications ("your consultation starts in 10 minutes") carry the time and a link to the app, no complaint, doctor speciality or diagnosis.
- Every query filters by `TenantId`; appointment id is a UUID, nothing else from the client decides the room.

### Standard — adds

- `TeleRooms(TenantId, AppointmentId unique, ProviderRoomName, Status: Pending | Ready | Closed, ExpiresAt)`; join while `Pending` → `409 ROOM_NOT_READY` and the client retries in a few seconds.
- Join window: from `StartsAt − JoinEarlyMinutes` (default 10) to `EndsAt + GraceMinutes` (default 30), tenant settings; before → `409 TOO_EARLY` with the opening time; after → `409 CALL_WINDOW_CLOSED`.
- Video visits are prepaid unless the owner says otherwise: the patient gets a token only when the visit invoice is paid (`domains/healthcare/visit-billing.md`) → else `409 PAYMENT_REQUIRED`; the doctor never waits on it.
- Provider webhooks (participant joined, left, room ended) are verified and deduped with `ProcessedWebhooks` (`security/incoming-webhook-verification.md`) and stored as `TeleSessionEvents`; attendance and duration are derived from them.
- No-show rules: doctor absent for the whole window → automatic full refund and an apology message; patient absent → `NoShow` per the clinic's policy (`domains/booking/cancellations.md`).
- After the call the doctor writes a signed clinical entry and, if needed, a prescription (`domains/healthcare/prescriptions.md`); drugs the medical director marks as not prescribable remotely are blocked on video visits.

### Advanced — adds

- Waiting room: the doctor admits the next patient; a guardian or interpreter joins with their own token issued by the clinic.
- In-call chat and files through our API, stored as clinical attachments with scanning (`backend/files/virus-scanning.md`), never in the provider's chat.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Patient opens the join page 25 minutes early, `JoinEarlyMinutes` 10 | `409 TOO_EARLY` with `OpensAt` |
| Call dropped, patient taps join again inside the window | A new token for the same room; the old token is just expired, nothing to revoke |
| Patient forwards the join link to a friend | The link holds no token; the friend's account is not linked to the patient → `404` |
| Logged-in patient requests a token for another patient's appointment id, or another tenant's | `404 NOT_FOUND`; no room name or doctor details returned |
| Visit unpaid at start time | Patient gets `409 PAYMENT_REQUIRED` with a payment link; the doctor's join works |
| Provider down when the booking commits | The room job retries with backoff; join returns `409 ROOM_NOT_READY` until it succeeds; after the retry limit, staff are alerted and the patient offered a reschedule |
| Doctor never joins | After the window closes, a job refunds the visit in full once (`DedupeKey`) and marks it `DoctorNoShow` |
| Same "participant left" webhook delivered three times | `ProcessedWebhooks` unique key: one event row |
| Data at 100×: 2,000 concurrent calls, 50 joins/s at the top of the hour | Tokens are signed locally (no provider call per join); the join check is one query on `(TenantId, Id)` of the appointment plus the room row; webhooks are inserted and processed by a job |
| Twice / parallel: two devices of the doctor join at once | Each gets its own token and participant id; the provider shows two connections; attendance counts the doctor once |
| Twice / parallel: room job enqueued twice | `DedupeKey` keeps one job; `TeleRooms.AppointmentId` unique keeps one room row |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function GetJoinToken(Ctx: TCtx & { PatientIds: string[] }, AppointmentId: string) {
  const [Row] = await db.select({ Appt: { Id: Appointments.Id, PatientId: Appointments.PatientId, DoctorId: Appointments.DoctorId, StartsAt: Appointments.StartsAt, EndsAt: Appointments.EndsAt, Status: Appointments.Status, InvoicePaid: Appointments.InvoicePaid }, Room: { Name: TeleRooms.ProviderRoomName, Status: TeleRooms.Status } })
    .from(Appointments)
    .leftJoin(TeleRooms, and(eq(TeleRooms.TenantId, Appointments.TenantId), eq(TeleRooms.AppointmentId, Appointments.Id)))
    .where(and(eq(Appointments.TenantId, Ctx.TenantId), eq(Appointments.Id, AppointmentId), eq(Appointments.Kind, "Video"),
      or(eq(Appointments.DoctorId, Ctx.UserId), Ctx.PatientIds.length > 0 ? inArray(Appointments.PatientId, Ctx.PatientIds) : undefined)))
  if (!Row) throw new AppError("NOT_FOUND", 404)
  const IsDoctor = Row.Appt.DoctorId === Ctx.UserId
  if (!["Booked", "CheckedIn", "InConsultation"].includes(Row.Appt.Status)) throw new AppError("APPOINTMENT_STATE", 409, { Status: Row.Appt.Status })
  const S = await GetTeleSettings(Ctx.TenantId)
  const Now = Date.now()
  const OpensAt = Row.Appt.StartsAt.getTime() - S.JoinEarlyMinutes * 60_000
  if (Now < OpensAt) throw new AppError("TOO_EARLY", 409, { OpensAt: new Date(OpensAt).toISOString() })
  if (Now > Row.Appt.EndsAt.getTime() + S.GraceMinutes * 60_000) throw new AppError("CALL_WINDOW_CLOSED", 409)
  if (!IsDoctor && !Row.Appt.InvoicePaid) throw new AppError("PAYMENT_REQUIRED", 409)
  if (!Row.Room || Row.Room.Status !== "Ready") throw new AppError("ROOM_NOT_READY", 409)
  const ParticipantId = crypto.randomUUID()
  await db.insert(TeleSessionEvents).values({ TenantId: Ctx.TenantId, AppointmentId, Kind: "TokenIssued", ParticipantId, Role: IsDoctor ? "Doctor" : "Patient", UserId: Ctx.UserId })
  return { Token: await SignVideoToken({ Room: Row.Room.Name, Identity: ParticipantId, CanPublish: true, TtlSeconds: 300 }), Room: Row.Room.Name }
}
```

`Ctx.PatientIds` is resolved from the caller's verified portal links (`patient-portal.md`), never from the request. `SignVideoToken` signs with the provider's API secret held in `SystemSettings`/secrets (LiveKit- and Agora-style tokens are signed locally); the secret never leaves the server or the logs. Typechecked against drizzle-orm 0.44.7 (tables and helpers as stubs).

Other stacks: providers that only issue tokens through their API need that call outside any transaction, with a timeout, and a cached room id.

## Verify

- [ ] `[M]` A token request for an appointment the caller is not part of returns 404 (patient, other doctor, other tenant).
- [ ] `[M]` No room name, URL or notification contains a patient name or phone (grep the provider request logs in staging).
- [ ] `[S]` Tokens expire after 5 minutes; rejoin inside the window issues a new one.
- [ ] `[S]` A doctor no-show refunds once even if the job runs twice.
- [ ] `[A]` Recording cannot start without a consent signature on the visit.

## Pitfalls

- **One static meeting link per doctor** → strangers enter other patients' consultations → room per appointment, token per participant.
- **Creating the room inside the booking transaction** → slow bookings and orphan rooms on rollback → job after commit.
- **Patient name as the room or participant name** → health data at a third party → random ids.
- **Attendance from the client ("I joined")** → refund disputes with no evidence → verified provider webhooks.

## Related

`domains/healthcare/clinic-appointments.md` · `domains/healthcare/patient-portal.md` · `domains/healthcare/visit-billing.md` · `domains/healthcare/consent-forms.md` · `security/incoming-webhook-verification.md` · `backend/reliability/outbound-calls.md` · `security/privacy-law-egypt.md`
