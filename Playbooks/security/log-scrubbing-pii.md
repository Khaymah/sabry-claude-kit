# Scrubbing personal data from logs

- **Situation:** customers' phone numbers or national ids found in the logs, emails in Sentry, search terms and phone numbers in Nginx access logs, "we log the request body for debugging", a pentest or client audit asks what personal data our logs hold, cleaning logs after a leak was found.
- **Skip when:** the app handles no personal data. Logger setup and key-path redaction: `quality/observability/logging.md`; secrets in logs: `security/secrets.md`; Sentry `beforeSend`: `quality/observability/error-tracking.md`; prompts sent to LLMs: `ai/pii-redaction.md`. This file covers what key-path redaction misses.
- **Decision:** personal data is kept out of logs at the source (ids instead of values, never in URLs, never interpolated into error messages), key-path redaction removes known fields, and a value-pattern scrubber runs on every finished log line as the last net for Egyptian phones, national ids, emails, card numbers and tokens; a canary test proves it, and leaked logs are purged like any personal-data incident. Patterns and retention are defaults when the project has none; no personal values in URLs or log lines stays absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any app with users: ids not values, no PII in URLs or error text, Nginx logs without query strings, pattern scrubber |
| Standard | Production with personal data: canary test in CI, every sink scrubbed at the source, retention per log type, purge procedure |
| Advanced | Sensitive or regulated data: production canary alert, time-boxed body logging behind a flag, log access audited |

## Rules

### Minimum — always, never cut

- Log ids (`UserId`, `CustomerId`, `OrderId`), never names, phones, emails, addresses or national ids. Support finds the person from the id.
- Personal values never travel in a URL path or query: search by phone or national id is a `POST` with a JSON body. URLs are copied into access logs, CDN logs, browser history and `Referer` where no app code can scrub them.
- Error messages are fixed sentences; the values go in structured fields that the redaction covers. `throw new AppError("CUSTOMER_NOT_FOUND", 404)`, never `` `No customer with phone ${Phone}` ``.
- Database errors are logged by `code`, `constraint` and `table`, read from `err.cause` first (drizzle-orm 0.44+ wraps the driver error), never their `detail` (Postgres echoes the value: `Key ("Phone")=(+2010…) already exists`) and never the wrapper's `message`, which holds the SQL and every bound parameter.
- Nginx `log_format` uses `$uri` (path without the query string), not `$request` or `$request_uri`; the same for any proxy or CDN log the project controls.
- A value-pattern scrubber runs on each serialised line before it is written (pino `hooks.streamWrite`): Egyptian mobiles written without spaces (`+20…`, `0020…`, `01…`), 14-digit national ids, emails, Luhn-valid card numbers, JWTs and `Bearer` values become `[pii]` or `[secret]`. Arabic-Indic digits are matched too.
- Request and response bodies are not logged by default on any route.

### Standard — adds

- A CI test sends requests carrying canary values (`+201099990001`, `29901011234567`, `canary@example.test`) through sign-up, search, a failing validation and a database unique violation, captures every log line and the error-tracker payload, and fails if any canary appears.
- Every sink is scrubbed where the data leaves the process: logger, error tracker, APM spans and attributes, analytics events, job payload logs; never "the log platform will mask it".
- Retention per log type in the data inventory (`security/personal-data.md`): application logs 14 days, access logs 30, security events per `security/security-events.md`; rotation enforces it (`devops/monitoring-logs.md`).
- When personal data is found in logs: fix the source first, then purge the affected range (rotate and vacuum journald, delete by query in the log store, remove exported copies), record what was exposed and to whom, and treat exposure to people without access as a personal-data incident (`security/breach-response-runbook.md`).
- Who can read production logs is a short named list; logs are not pasted into chats or tickets unscrubbed.

### Advanced — adds

- A synthetic monitor in production uses the canary identity; an alert fires if a canary value appears in the log store.
- Body logging for a debug session is a per-tenant flag with an expiry of at most one hour, scrubbed by the same patterns, and its use is audited.
- Log store access is audited; bulk log exports need a stated reason.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `GET /customers?phone=01012345678` from an old frontend | Nginx logs `/customers` only; the endpoint is moved to `POST /customers/search` and the old route answers `410` after the client update |
| Validation fails on an email field: `"x@y.com" is not a valid …` message from the validator | Validation details log field paths and codes, not received values; the scrubber masks any email that still slips through |
| Unique violation on `Users.Phone`, wrapped in a `DrizzleQueryError` whose message holds the SQL and the phone as a parameter | Logged as `{ code: "23505", constraint: "UsersTenantPhone", message: "database error" }` from `err.cause`; no `detail`, no wrapper message, stack frames only (`at …` lines) |
| Free text with personal data: a support note "call him on ٠١٠١٢٣٤٥٦٧٨" logged by a job | The Arabic-Indic digits match the mobile pattern → `[pii]` |
| A 14-digit order number that looks like a national id | The national-id pattern checks century, month and day, so most order numbers pass; a false mask is accepted, a leak is not |
| Third-party SDK error includes the request config with headers and body | The error is logged through the `err` serializer with an allowlist of fields; the scrubber masks any token left |
| An attacker sends a 5 MB header or a body full of digits to make scrubbing slow | Lines are truncated to 16 KB before scrubbing; the patterns are linear (no nested quantifiers), so cost is bounded per line |
| Support asks for "logs for this customer's phone" | They search by `CustomerId`; the phone is never searchable in logs |
| Tenant B's admin can see the "activity log" screen | It reads the audit table filtered by B's `TenantId`, never raw application logs, which mix tenants |
| 100×: 5,000 log lines/s | One precompiled alternation regex per line, a quick `test` before `replace`, and truncation keep scrubbing under a few microseconds per line; measured in a benchmark before rollout |
| Twice / parallel: the same error retried by a job 10 times | Ten scrubbed lines; retries add attempt numbers, never the payload |

## Example — Standard, Bun + pino + Nginx

```ts
const D = "[0-9٠-٩]"
const Patterns: [RegExp, string][] = [
  [/eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/g, "[secret]"],
  [/Bearer\s+[\w.~+/-]{8,}=*/gi, "Bearer [secret]"],
  [new RegExp(`(?<!${D})[23٢٣]${D}{2}(?:[0٠][1-9١-٩]|[1١][0-2٠-٢])(?:[0٠][1-9١-٩]|[12١٢]${D}|[3٣][01٠١])${D}{7}(?!${D})`, "g"), "[pii]"],
  [new RegExp(`(?<!${D})(?:(?:\\+|00)?(?:20|٢٠)|[0٠])[1١][0125٠١٢٥]${D}{8}(?!${D})`, "g"), "[pii]"],
  [/[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}/g, "[pii]"],
]
const Card = new RegExp(`(?<!${D})(?:${D}[ -]?){12,18}${D}(?!${D})`, "g")
const Any = new RegExp(`${D}{6}|@|eyJ|Bearer`, "i")

const ToAscii = (S: string) => S.replace(/[٠-٩]/g, (C) => String(C.charCodeAt(0) - 0x0660))

function Luhn(Raw: string) {
  const Digits = ToAscii(Raw).replace(/\D/g, "")
  let Sum = 0
  for (let I = 0; I < Digits.length; I++) {
    let N = Number(Digits[Digits.length - 1 - I])
    if (I % 2 === 1) N = N * 2 > 9 ? N * 2 - 9 : N * 2
    Sum += N
  }
  return Sum % 10 === 0
}

export function ScrubLine(Line: string) {
  let Out = Line.length > 16_384 ? `${Line.slice(0, 16_384)}…${Line.endsWith("\n") ? "\n" : ""}` : Line
  if (!Any.test(Out)) return Out
  for (const [Re, To] of Patterns) Out = Out.replace(Re, To)
  return Out.replace(Card, (M) => (Luhn(M) ? "[pii]" : M))
}

const PgCode = (E: unknown) => { const C = (E as { cause?: { errno?: string; code?: string } }).cause; return C?.errno ?? C?.code ?? (E as { code?: string }).code }

export function SerializeError(E: any) {
  const C = E?.cause ?? E
  const Code = PgCode(E)
  const IsDb = E?.name === "DrizzleQueryError" || (typeof Code === "string" && /^[0-9A-Z]{5}$/.test(Code))
  return { type: E?.name, code: Code, constraint: C?.constraint_name ?? C?.constraint, table: C?.table_name ?? C?.table,
    message: IsDb ? "database error" : E?.message, stack: E?.stack?.split("\n").filter((L: string) => L.trimStart().startsWith("at ")).join("\n") }
}

export const Logger = pino({
  redact: { paths: RedactPaths, censor: "[redacted]" },
  serializers: { err: SerializeError },
  hooks: { streamWrite: ScrubLine },
})
```

```nginx
log_format app '$remote_addr [$time_iso8601] "$request_method $uri $server_protocol" $status $body_bytes_sent $request_time';
access_log /var/log/nginx/app.access.log app;
```

`RedactPaths` is the path list built in `quality/observability/logging.md`. A phone typed with spaces (`010 1234 5678`) is not matched; that is why values are kept out at the source first. The national-id pattern runs before the card pattern, so a 14-digit id is masked as `[pii]` without a Luhn check. A truncated line is no longer valid JSON; the log store keeps it as text, which is acceptable for a line that should not have been that long.

Other stacks: Winston uses a custom `format` with the same function; Laravel uses a Monolog processor; Fluent Bit and Vector can add the same patterns at the shipper as a second net, never as the only one.

## Verify

- [ ] `[M]` `grep -E "01[0125][0-9]{8}|@[a-z0-9-]+\." /var/log/app/*.log` over a day of staging logs finds nothing but `[pii]` markers.
- [ ] `[M]` The Nginx access log shows no `?` query strings.
- [ ] `[M]` A duplicate-phone sign-up logs the constraint name and no phone.
- [ ] `[S]` The CI canary test passes, and fails when a log line with `Phone` interpolated is added.
- [ ] `[S]` Scrubbing 100,000 typical lines takes under a second in the benchmark.
- [ ] `[A]` The production canary alert fires in a staged test.

## Pitfalls

- **Trusting key-path redaction alone** → values in messages, URLs and third-party errors pass → pattern scrubber on the final line.
- **Search endpoints with `?phone=`** → every proxy and CDN keeps the number → `POST` bodies.
- **"We'll mask it in the log platform"** → the raw value already left the server → scrub in the process.
- **Deleting the bad log line but not the shipped copy and backups** → the leak stays → purge every copy, recorded.

## Related

`quality/observability/logging.md` · `quality/observability/error-tracking.md` · `security/personal-data.md` · `security/secrets.md` · `devops/monitoring-logs.md` · `security/breach-response-runbook.md` · `security/regex-dos.md`
