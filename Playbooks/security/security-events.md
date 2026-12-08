# Security event logging and alerts

- **Situation:** "log failed logins", "alert us if someone is attacking", who changed a role or created an API key, suspicious activity, a pentest asked for security monitoring, a tenant admin wants a sign-in history, an incident and nobody can tell what happened.
- **Skip when:** never for production with real users; a prototype still logs sign-in failures. General application logging and log format: `quality/observability/logging.md`; alert routing and on-call: `quality/observability/alerting.md`; business change history: `backend/data/audit-log.md`.
- **Decision:** a fixed list of security events is written through one `LogSecurityEvent` function as structured records (actor, tenant, IP, user agent, outcome, request id; never secrets or personal values) to the application log and, from Standard, to an append-only `SecurityEvents` table; a job evaluates a small set of threshold rules every minute and alerts a person, deduplicated per rule. The project's existing convention wins where it already decides this.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any production app: the fixed event list in structured logs, no secrets |
| Standard | Paying clients: `SecurityEvents` table, threshold alerts, tenant-visible sign-in history |
| Advanced | Regulated data or a security team: shipping to a SIEM, tamper-evident storage, anomaly baselines |

## Rules

### Minimum — always, never cut

- Event names are a closed list in code: `Auth.SignInFailed`, `Auth.SignInSucceeded`, `Auth.Locked`, `Auth.MfaChanged`, `Auth.PasswordChanged`, `Auth.PasswordResetRequested`, `Access.Denied`, `Access.ReferenceNotFound`, `Role.Changed`, `ApiKey.Created`, `ApiKey.Revoked`, `Webhook.SignatureInvalid`, `Csrf.Rejected`, `RateLimit.Tripped`, `Impersonation.Started`, `Export.Downloaded`, `Data.DecryptFailed`, `Link.SignatureInvalid`, `Auth.ContactChanged`, `Account.TakeoverReported`, `Session.BindingMismatch`, `Fetch.TargetForbidden`, `Listing.PhoneRevealed`, `Payment.AmountMismatch`, `Payment.ModeMismatch`, `Xml.DtdRejected`, `File.Infected`. A file that needs a new name adds it here.
- Each record: `Event`, `At` (UTC), `ActorId` or `null`, `SubjectUserId` (the account the event is about: the signed-in user, or the matched account on a failed sign-in; `null` when none), `TenantId` or `null`, `Ip`, `UserAgent` (truncated to 256), `RequestId`, `Outcome`, and a small typed `Details` object.
- Never logged: passwords, tokens, cookies, API keys, OTP codes, full card or national id numbers, request bodies. An email typed at sign-in is stored as a keyed hash (`security/personal-data.md`), not in clear.
- Values from the request (user agent, username attempted) are length-bounded and written through the structured logger, so newlines and JSON cannot forge log lines.
- Logging never fails the request: a write error is counted and reported, the user's action proceeds.

### Standard — adds

- `SecurityEvents` table, append-only for `app_rw` (`INSERT` only, no `UPDATE`/`DELETE` grant), partitioned by month, indexed `("TenantId", "At")`, `("ActorId", "At")`, `("SubjectUserId", "At" DESC, "Id" DESC)` (sign-in history, `backend/auth/login-history.md`) and `("Event", "At")`; retention from a dated setting recorded in the retention table (`backend/data/data-retention.md`), dropped by partition. 12 months is only a working default, not a legal figure: the owner confirms it (with their lawyer for regulated data).
- Writes are batched: events go to an in-memory buffer (capped at 20,000; overflow is counted, the log line still written) flushed every second or at 500 events with one multi-row insert per 500; on shutdown the buffer is flushed (`quality/reliability/graceful-shutdown.md`).
- Alert rules run every minute in a job on counters, not on full scans: failure ratio of sign-ins over 5 minutes, one IP trying many identifiers, many `Access.ReferenceNotFound` from one user (IDOR probing), any `Data.DecryptFailed`, any `Webhook.SignatureInvalid` burst, a new platform admin, MFA disabled for an admin.
- Alerts deduplicate per rule and key for 15 minutes and carry the count, the top keys and a link to the query; they go to a named person or channel (`quality/observability/alerting.md`).
- Tenant admins see their own tenant's sign-in and permission events (paginated, 90 days), never another tenant's.

### Advanced — adds

- Events are shipped to a SIEM or a separate log store the application cannot delete from (write-only credentials).
- Hash chaining per partition (each row stores the hash of the previous) makes tampering detectable.
- Baselines per tenant (usual sign-in countries, hours) flag outliers for review, not automatic blocks.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Attacker requests 500 sequential order ids in 2 minutes | 500 `Access.ReferenceNotFound` events; the IDOR rule (default 50 in 5 minutes per user) alerts once with the count |
| Username field `admin\n{"level":"info","msg":"ok"}` | Stored as an escaped JSON string inside `Details`, truncated; no forged line appears |
| A developer adds `Details: { Body }` to debug | Code review rule plus a test that fails when `Details` contains keys named `Password`, `Token`, `Secret`, `Authorization` |
| Log pipeline down | Events still reach the `SecurityEvents` table (Standard); the shipping job retries; the request is unaffected |
| 10,000 failed sign-ins in a minute (stuffing) | One alert per rule per 15 minutes with the count and top IPs, not 10,000 messages |
| Cross-tenant: tenant A's admin opens `GET /security-events?TenantId=B` | The parameter is ignored; the query uses the session tenant; B's events never appear (`404` for a B event id) |
| Daily security summary at 08:00 Cairo time | Scheduled in `Africa/Cairo` (DST-aware), covering the previous Cairo day computed from UTC timestamps |
| Old rows: events stored with clear-text emails before the hashing rule | A one-time job replaces them with the keyed hash; then the column is constrained by format |
| Data at 100×: 10M events a month, or a 5,000/s stuffing burst | Monthly partitions, inserts batched (one statement per 500 events, the flush drains the whole buffer), buffer capped at 20,000 rows with a dropped counter (the log line is still written), queries always bounded by `At` and `TenantId`; retention drops whole partitions |
| Twice / parallel: a retried request logs the same `Auth.SignInFailed` twice | Both rows stay; alert counts use distinct `RequestId`, so a retry does not double the score |
| `Details` from a client of 50 KB | At most 8 keys of 256 characters each (about 2 KB) are written; the rest is dropped |

## Example — Standard, Bun + Hono + Drizzle

```ts
export type TSecurityEvent = "Auth.SignInFailed" | "Auth.SignInSucceeded" | "Auth.Locked" | "Auth.ContactChanged" | "Access.ReferenceNotFound" | "Role.Changed"
  | "Webhook.SignatureInvalid" | "Data.DecryptFailed" | "Link.SignatureInvalid" | "Fetch.TargetForbidden" | "File.Infected" | "Xml.DtdRejected"
  | "Account.TakeoverReported" | "Session.BindingMismatch" | "Listing.PhoneRevealed" | "Payment.AmountMismatch" | "Payment.ModeMismatch"
type TDetails = Record<string, string | number | boolean | null>

const Pending: (typeof SecurityEvents.$inferInsert)[] = []
let Dropped = 0
const Forbidden = /password|token|secret|authorization|cookie|otp/i

const Clean = (Details: TDetails) => Object.fromEntries(Object.entries(Details).filter(([K]) => !Forbidden.test(K)).slice(0, 8).map(([K, V]) => [K.slice(0, 64), typeof V === "string" ? V.slice(0, 256) : V]))

export function LogSecurityEvent(C: Context, Event: TSecurityEvent, Details: TDetails = {}, SubjectUserId: string | null = C.get("User")?.Id ?? null) {
  const User = C.get("User")
  Push({ Event, At: new Date(), ActorId: User?.Id ?? null, SubjectUserId, TenantId: User?.TenantId ?? null,
    Ip: C.get("ClientIp"), UserAgent: (C.req.header("User-Agent") ?? "").slice(0, 256), RequestId: C.get("RequestId"), Details: Clean(Details) })
}

export function LogJobSecurityEvent(TenantId: string | null, Event: TSecurityEvent, Details: TDetails = {}, SubjectUserId: string | null = null) {
  Push({ Event, At: new Date(), ActorId: null, SubjectUserId, TenantId, Ip: null, UserAgent: null, RequestId: null, Details: Clean(Details) })
}

function Push(Row: typeof SecurityEvents.$inferInsert) {
  Logger.warn({ SecurityEvent: Row })
  if (Pending.length >= 20_000) { Dropped++; return }
  Pending.push(Row)
  if (Pending.length === 500) void Flush()
}

export async function Flush() {
  while (Pending.length > 0) {
    const Batch = Pending.splice(0, 500)
    await db.insert(SecurityEvents).values(Batch).catch((E) => Logger.error({ Code: PgCode(E), Lost: Batch.length }, "SecurityEvents flush failed"))
  }
  if (Dropped > 0) { Logger.error({ Dropped }, "SecurityEvents buffer full"); Dropped = 0 }
}

setInterval(Flush, 1000)

export async function CheckIdorProbing() {
  const Rows = await db.select({ ActorId: SecurityEvents.ActorId, TenantId: SecurityEvents.TenantId, Hits: sql<number>`count(DISTINCT ${SecurityEvents.RequestId})::int` })
    .from(SecurityEvents)
    .where(and(eq(SecurityEvents.Event, "Access.ReferenceNotFound"), gt(SecurityEvents.At, sql`now() - interval '5 minutes'`)))
    .groupBy(SecurityEvents.ActorId, SecurityEvents.TenantId)
    .having(sql`count(DISTINCT ${SecurityEvents.RequestId}) >= 50`)
  for (const R of Rows) await RaiseAlert({ Rule: "IdorProbing", Key: `${R.TenantId}:${R.ActorId}`, Count: R.Hits })
}
```

`PgCode` is the helper of `backend/data/advisory-locks.md`; the raw error is never logged (it holds the SQL and the bound values). `RaiseAlert` deduplicates by `Rule` and `Key` for 15 minutes. The probing query reads only the last 5 minutes through an index on `("Event", "At")` in the current partition. Jobs and workers without a request context call `LogJobSecurityEvent(TenantId, Event, Details, SubjectUserId)`; `Ip`, `UserAgent` and `RequestId` are `null` there.

Other stacks: Laravel listens to `Illuminate\Auth\Events\Failed` and friends and writes the same records; managed identity providers (Auth0, Clerk, Supabase) already emit sign-in logs: stream them into the same table rather than duplicating.

## Verify

- [ ] `[M]` A failed sign-in produces one structured log line with `Event`, `Ip`, `RequestId`, and no password or email in clear.
- [ ] `[M]` `grep -iE "bearer|password=|token=" ` over a day of logs finds nothing.
- [ ] `[S]` 60 requests for random order ids from one user raise exactly one alert within 2 minutes.
- [ ] `[S]` `app_rw` cannot `UPDATE` or `DELETE` `SecurityEvents` (permission denied).
- [ ] `[S]` Tenant A's admin sees only A's sign-in history.
- [ ] `[A]` Editing one row in a closed partition breaks the hash chain check.

## Pitfalls

- **Logging the whole request on auth failure** → passwords and tokens in logs → named fields only.
- **One alert per event** → alert fatigue, real attacks ignored → threshold rules, dedup, counts.
- **Security events in the business audit table** → mixed retention and access rules → separate table.
- **Synchronous insert per event in the request** → a sign-in storm doubles database load → batched buffer.

## Related

`quality/observability/logging.md` · `quality/observability/alerting.md` · `backend/data/audit-log.md` · `security/brute-force-lockout.md` · `security/idor-object-access.md`
