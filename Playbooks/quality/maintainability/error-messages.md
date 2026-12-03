# Error messages in code

- **Situation:** `throw new Error("Something went wrong")`, "invalid input" with no hint of which input, a startup crash that says `undefined is not a function` because an env var is missing, Sentry showing 4,000 separate issues for one bug, a provider error rethrown without its original cause, a Postgres error that printed a customer's email into the logs, writing messages the next developer or the person on call can act on.
- **Skip when:** the wording users read: Arabic validation and form messages are `frontend/validation-messages-arabic.md`; the response shape and codes are `backend/api/error-format.md`; error classes and the middleware are `quality/reliability/error-handling.md`. This file is about the text developers and operators read.
- **Decision:** an internal error message is a constant English sentence naming the operation that failed and what was expected (`"Paymob intention request failed"`, `"Order totals do not add up"`), with identifiers and limits in structured fields and the original error kept as `cause`; messages never interpolate user input, secrets or personal data, and users never see an internal message: they get the catalogued text for a stable code. Startup and configuration errors name the exact setting and where it is documented, never its value. Wording is a default when the project has a style; constant messages, no personal data or secrets in any message, and no internal text reaching users are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Every project: constant messages, `cause` kept, config errors name the key, no values in messages |
| Standard | Production with error tracking: invariant errors, provider errors wrapped at the adapter, database error details redacted |
| Advanced | Several teams or a public API: message lint rule, error catalog reviewed, runbook link per operational error |

## Rules

### Minimum — always, never cut

- The message is a constant: `new Error("Invoice PDF render failed", { cause: Err })` plus `Logger.error({ err, InvoiceId }, "invoice pdf failed")` (a database error is logged through `DbErrorFields`, never as `err`). No template literals with ids, names, amounts or input in `message`; ids go in fields, so the tracker groups one bug as one issue and logs stay searchable.
- Say what was attempted and what was expected: `"Expected one active price list for tenant, found several"` beats `"Invalid state"`.
- Wrapping keeps the original: `{ cause: Err }` (ES2022), never `new Error(Err.message)`, which loses the stack and type.
- Configuration errors at boot list each failing key with its issue code and the doc section (`"Invalid environment: DATABASE_URL (invalid_type). See README §Configuration"`), then the process exits non-zero; the value is never printed.
- Messages and fields never carry passwords, tokens, OTPs, national ids, card data, phone numbers or emails (`quality/observability/logging.md`, `security/log-scrubbing-pii.md`).
- Users never see `Err.message` of an internal error: the middleware answers `500 INTERNAL_ERROR` with the translated catalog text and the `RequestId` (`backend/api/error-format.md`).

### Standard — adds

- Invariants that "cannot happen" throw an `InvariantError` with the invariant's name and the ids involved, so the alert reads as the rule that broke (`"Order totals do not add up"`, `{ OrderId, TenantId }`).
- Provider errors are wrapped once at the adapter into our code (`PROVIDER_UNAVAILABLE`, `PAYMENT_DECLINED`) with the provider name, HTTP status and the provider's error code as fields; the raw provider body is truncated and redacted (`backend/reliability/outbound-calls.md`).
- Database errors: log the Postgres `code`, constraint and table only. Never log the error object as is: Drizzle wraps driver errors in `DrizzleQueryError`, whose `message` is the SQL followed by every bound parameter (emails, phones, hashes), and the driver's `detail` holds the duplicate value of a unique violation (`Key ("Email")=(…) already exists`).
- Business errors that reach users (`AppError`) carry a stable code; their catalog text says what happened and what the user can do next ("the coupon expired on 3 May; remove it to continue"), in the user's language, filled from `Details` parameters, never from internal text.
- Internal messages stay in English in every locale; translation happens only in the user catalog.

### Advanced — adds

- A lint rule (`no-restricted-syntax` on `NewExpression[callee.name=/Error$/] > TemplateLiteral`) rejects template literals in error constructors.
- Operational errors (`BACKUP_FAILED`, `QUEUE_STALLED`) carry a `Runbook` field with the section to open.
- The code catalog is reviewed like an API: adding or renaming a code is a reviewed change with its user text in Arabic and English.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `` throw new Error(`Order ${Id} not found`) `` in 4,000 requests | 4,000 tracker issues and no grouping; rewritten as a constant message with `OrderId` as a field: one issue with a count |
| User submits a name containing a newline and `{"level":50}` that ends in an error | The name is never in the message; fields are JSON-escaped by the logger, so no forged log line |
| Unique violation on `Users.Email` during sign-up | Log shows `23505` and `UsersEmailUnique`; neither the `DrizzleQueryError` message (SQL plus params) nor the driver `detail` is logged, so the email stays out; the user gets `409` with the catalog text for `EMAIL_TAKEN` |
| `DATABASE_URL` missing on a new server | Boot fails at once with "Invalid environment: DATABASE_URL (invalid_type). See README §Configuration", exit code 1, visible in `journalctl`; never a later `TypeError` |
| Env var present but malformed (`PAYMOB_HMAC_SECRET` too short) | The key and the rule are named ("too_small"); the secret's value never appears in the message or the log |
| Another tenant's order id in a request | User sees `404 ORDER_NOT_FOUND` with the generic catalog text; the log line may carry both tenant ids as fields for staff, never in the response |
| Provider returns `{"error":"card 4111********1111 declined for Ahmed"}` | Adapter maps to `PAYMENT_DECLINED` with the provider code; the raw body is redacted before logging; the user sees the catalog text |
| Error thrown inside a job, rethrown by the runner | `cause` chain kept; logged once by the runner with `JobId` and attempt, not at every layer (`quality/reliability/error-handling.md`) |
| Data at 100×: one bug hits 50,000 jobs in an hour | Constant message and code → one tracker issue and one dead-letter fingerprint (`backend/reliability/retries-dead-letters.md`), not 50,000 |
| Twice / parallel: the same invariant fails in two instances at once | Same message and code, grouped as one issue; each event keeps its own `RequestId` and ids in fields |

## Example — Standard, TypeScript

```ts
export class InvariantError extends Error {
  constructor(public readonly Invariant: string, public readonly Context: Record<string, string | number>, Options?: ErrorOptions) {
    super(Invariant, Options)
    this.name = "InvariantError"
  }
}

export function AssertTotals(Order: { Id: string; TenantId: string; SubtotalMinor: bigint; DiscountMinor: bigint; TaxMinor: bigint; TotalMinor: bigint }) {
  if (Order.SubtotalMinor - Order.DiscountMinor + Order.TaxMinor !== Order.TotalMinor) {
    throw new InvariantError("Order totals do not add up", { OrderId: Order.Id, TenantId: Order.TenantId })
  }
}

const EnvSchema = z.object({ DATABASE_URL: z.url(), PORT: z.coerce.number().int().min(1).max(65_535) })

export function LoadEnv() {
  const Parsed = EnvSchema.safeParse(process.env)
  if (Parsed.success) return Parsed.data
  const Keys = Parsed.error.issues.map((I) => `${I.path.join(".")} (${I.code})`).join(", ")
  throw new Error(`Invalid environment: ${Keys}. See README §Configuration`)
}

const PgCode = (E: unknown) => { const C = (E as { cause?: { errno?: string; code?: string } }).cause; return C?.errno ?? C?.code ?? (E as { code?: string }).code }

type TPgError = { constraint?: string; constraint_name?: string; table?: string; table_name?: string }

export function DbErrorFields(Err: unknown) {
  if (!(Err instanceof Error)) return { Code: "UNKNOWN" }
  const Pg = (Err.cause ?? Err) as TPgError
  return { Code: PgCode(Err) ?? "UNKNOWN", Constraint: Pg.constraint ?? Pg.constraint_name, Table: Pg.table ?? Pg.table_name }
}
```

The boot message is the one template literal allowed (with an `eslint-disable-next-line no-restricted-syntax` directive at Advanced): it lists key names and issue codes from a closed schema, never values. `z.url()` is Zod 4. `DbErrorFields` reads the driver error on `cause` (Drizzle 0.44+ wraps it in `DrizzleQueryError`), takes the SQLSTATE through the shared `PgCode` (`backend/data/advisory-locks.md`; Bun SQL puts it on `errno`, its `code` is `ERR_POSTGRES_SERVER_ERROR`) and reads both naming styles (node-postgres and Bun SQL `constraint`, postgres.js `constraint_name`); ran on PostgreSQL 16 with postgres.js and Bun SQL: both give `23505`, the constraint and the table; the error middleware logs `{ Db: DbErrorFields(Err) }` for database errors instead of `err`. `Context` holds strings and numbers, because a `bigint` in a log object makes `JSON.stringify` throw. The `Err as …` narrows a driver error whose fields come from the server, not from outside input. Pino's `errWithCause` serializer keeps the `cause` chain in the log.

Other stacks: Go wraps with `fmt.Errorf("render invoice pdf: %w", err)` (constant prefix, `%w` keeps the cause); Python `raise X from e`; C# `new InvalidOperationException("…", inner)`.

## Verify

- [ ] `[M]` `` grep -rnE 'new (App)?Error\(`' Src/ `` finds only the boot configuration message.
- [ ] `[M]` Booting with `DATABASE_URL` unset exits non-zero with the key name and no values.
- [ ] `[S]` A duplicate sign-up produces a log line with the constraint name and without the email or the SQL parameters.
- [ ] `[S]` A forced invariant failure appears in the tracker as one issue with `OrderId` as data.
- [ ] `[A]` The lint rule rejects a template literal in an `Error` constructor.

## Pitfalls

- **Interpolated messages** → no grouping, PII in the tracker → constant text, fields for ids.
- **`new Error(Err.message)`** → original stack and type lost → `{ cause: Err }`.
- **Logging the database error object** → SQL parameters and unique-violation values (emails, phones) in logs → log code, constraint and table only.
- **Showing `Err.message` to users** → internals and English text in an Arabic UI → catalog text by code.

## Related

`quality/reliability/error-handling.md` · `backend/api/error-format.md` · `frontend/validation-messages-arabic.md` · `quality/observability/logging.md` · `quality/observability/error-tracking.md` · `backend/reliability/outbound-calls.md`
