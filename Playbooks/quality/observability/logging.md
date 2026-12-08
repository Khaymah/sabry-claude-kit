# Logging

- **Situation:** adding logs, choosing log levels, "why did this fail in production?", logs too noisy or empty, log storage and rotation.
- **Skip when:** never for server code. Frontend logging is error tracking (`quality/observability/error-tracking.md`).
- **Decision:** structured JSON logs through one project logger (pino in Node/Bun), one event per line with a stable message and fields, never secrets or personal data, written to stdout and rotated by the platform.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Every server |
| Standard | Production with real users |
| Advanced | Several instances or services, regulated data |

## Rules

### Minimum — always, never cut

- One logger module (`Config/Logger.ts`); no `console.log` in server code.
- JSON lines with `level`, `time`, `msg` and fields; the message is a stable sentence (`"order paid"`), values go in fields (`{ OrderId, AmountMinor }`), never interpolated into `msg`.
- Levels: `error` = someone must act; `warn` = unexpected but handled; `info` = business events and lifecycle (start, stop, job done); `debug` = off in production.
- Every caught error that is not rethrown is logged once through `ErrFields(Err)` (stack included) with the ids needed to find the case. Rethrown errors are logged by the error handler only, never at each layer.
- A database error is never logged as `err`: Drizzle's `DrizzleQueryError` carries the SQL and every bound parameter in `message`, `stack`, `query` and `params`, and the driver's `detail` echoes the duplicate value. `ErrFields` logs `{ Db: { Code, Table, Constraint } }` for it (`DbErrorFields`, `quality/maintainability/error-messages.md`).
- Redact by config, not by memory: `password`, `token`, `authorization`, `cookie`, `secret`, `apiKey`, `otp`, national id, card numbers, full request bodies of auth routes. pino's `*` matches exactly one level, so list each depth the project logs (`Password`, `*.Password`, `*.*.Password`) and never log whole request bodies; a test logs a nested sample and asserts the censor.
- User input goes in fields, never in `msg`: JSON encoding escapes newlines, so a username containing `\n{"level":50}` cannot forge a log line.

### Standard — adds

- Every line carries `RequestId` (and `UserId`, `TenantId` when known) through a child logger (`quality/observability/request-correlation.md`).
- One access-log line per request: method, route pattern (not the raw URL with ids), status, duration, size. Health checks are not logged.
- Log level from `SystemSettings` (`Logging.Level`) so it can change without a deploy.
- Rotation and retention: PM2 `pm2-logrotate` or `logrotate` (daily, 14 days, compressed) on the VPS; journald if run under systemd.
- Personal data: user ids, not emails or phone numbers; IPs only where needed for security, with the retention stated.

### Advanced — adds

- Shipped to a central store (Grafana Loki, Better Stack, Elastic) with the service name and version as labels; queries saved for the top incidents.
- An audit log (who did what to which record) is a database table, not the application log (`backend/data/audit-log.md`).
- Log volume budget: per-request `info` lines capped; sampling for high-volume success paths.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Unique violation on sign-up surfaces as a `DrizzleQueryError` | The line has `Db: { Code: "23505", Table: "Users", Constraint: "Users_Email_key" }`; no SQL, email or `detail` text |
| Error object from a library with circular references or huge payloads | Logged through pino's `err` serializer; provider responses truncated to a size limit |
| Error thrown inside a background job | Logged by the job runner with `JobId`, job name and attempt number |
| Validation failures (400s) | `info` or not at all; they are the client's mistake, not an alert |
| Expected business outcomes (card declined) | `info` with the reason code, not `error` |
| A log line would include a whole user or order object | Log ids and the 2–3 fields that matter |
| Logging inside a hot loop | Aggregate: one line with counts after the loop |
| 100×: Traffic 100× higher (2,000 requests/s) | pino writes asynchronously to stdout (`pino.destination({ sync: false })` or the platform's collector); 2xx access lines sampled (default 10%), errors and warnings always kept; retention by size and days; no `JSON.stringify` of large objects on the request path |
| Attacker: sends `Authorization`, `?token=` or a nested `{ "User": { "Password": … } }` body that ends in an error | Header and nested keys redacted; the access line has the route pattern, not the query string |
| Twice / parallel: Concurrent requests write at the same time | Every line carries `RequestId`; no multi-line messages, so lines never interleave into one another |

## Example — Standard, Bun + Hono

```ts
import pino from "pino"
import { DrizzleQueryError } from "drizzle-orm"
import { routePath } from "hono/route"
import { version as AppVersion } from "../../package.json"

const RedactKeys = ["password", "Password", "PasswordHash", "token", "Token", "RefreshToken", "authorization", "cookie", "ApiKey", "Secret", "Otp", "NationalId", "CardNumber"]

export const Logger = pino({
  level: "info",
  base: { Service: "api", Version: AppVersion },
  redact: {
    paths: RedactKeys.flatMap((K) => [K, `*.${K}`, `*.*.${K}`]).concat(["req.headers.authorization", "req.headers.cookie"]),
    censor: "[redacted]",
  },
  serializers: { err: pino.stdSerializers.err },
})

export const ErrFields = (Err: unknown) => (Err instanceof DrizzleQueryError ? { Db: DbErrorFields(Err) } : { err: Err })

export const AccessLog = createMiddleware<AppEnv>(async (c, Next) => {
  const Start = performance.now()
  await Next()
  if (c.req.path === "/health" || c.req.path === "/ready") return
  c.get("Log").info({ Method: c.req.method, Route: routePath(c, -1), Status: c.res.status, DurationMs: Math.round(performance.now() - Start) }, "request")
})
```

Boot starts at `info`; after settings load, `Logger.level = GetSetting("Logging.Level")`, and the settings cache invalidation sets it again on change.

Other stacks: Next.js server code uses the same pino logger; Laravel uses its `Log` facade with the JSON formatter; Go `log/slog` with the JSON handler.

## Verify

- [ ] `[M]` `grep -rn "console\.\(log\|error\)" Src/` finds nothing outside scripts.
- [ ] `[M]` Sign-in with a wrong password: the logs contain no password or token (`grep -i password` on the log output).
- [ ] `[M]` A forced error produces exactly one `error` line with a stack.
- [ ] `[M]` A forced duplicate insert logs the SQLSTATE and constraint, and `grep -c 'Failed query' ` on the log output is 0.
- [ ] `[S]` Every line of one request shares the same `RequestId`; `/health` and `/ready` produce no line.
- [ ] `[S]` Log files rotate (check `pm2 conf pm2-logrotate` or `/etc/logrotate.d/`).
- [ ] `[A]` A query in the central store finds a request by `RequestId` within a minute.

## Pitfalls

- **Logging the error at every layer** → one failure looks like five → log where handled.
- **`logger.info(\`user ${Id} paid ${Amount}\`)`** → impossible to query → fields.
- **Raw URL in the access log** → ids and tokens in query strings leak, cardinality explodes → route pattern.

## Related

`quality/observability/request-correlation.md` · `quality/observability/error-tracking.md` · `quality/reliability/error-handling.md`
