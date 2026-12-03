# Request validation with Zod

- **Situation:** writing the Zod schema for a route's params, query, headers or body; "the filter `IsActive=false` returns active rows", an id that crashes the endpoint with a 500, huge arrays or strings in a request, dates that shift or roll over, a bigint id that changes by one.
- **Skip when:** never for a route that reads input. Error shape: `backend/api/error-format.md`; route and status conventions: `backend/api/rest-design.md`.
- **Decision:** every input is parsed once at the route by a Zod schema with explicit bounds on every id, number, string, array and date, and handlers read only `c.req.valid(...)`; query and path values are strings, so they are converted by strict helpers (digits only, `true`/`false` only, real calendar dates), never by `z.coerce`. The status (`400`, or `422` where the project uses it), error code and unknown-key policy are defaults when the project has none; validation at the edge itself is absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Every route: bounded schemas, strict query helpers, body size limit |
| Standard | Production: shared helper module, NUL and length rules on all text, list params, header validation |
| Advanced | Public or partner API: `.strict()` bodies, documented limits per field, fuzz tests on schemas |

## Rules

### Minimum — always, never cut

- Every string has `.max()`, every array `.max()` (nested arrays too), every number `.int()` (or a decimal string for money, `backend/data/money.md`) with `.min()` and `.max()`. No unbounded input anywhere.
- Never `z.coerce.number()` on query or params: it turns `""` into `0` and accepts `"1e3"`, `"0x10"` and `" 5 "`. Use a digits-only regex, then `Number`, then bounds.
- Never `z.coerce.boolean()`: `"false"` becomes `true`. Accept only `true`/`false` (and `1`/`0` if the project's clients send them); anything else is `400`.
- Path ids are validated against the project's id type before any query: a malformed uuid or an out-of-range bigint is `400`, never a Postgres `22P02`/`22003` turned into a `500`.
- Bigint ids and amounts travel as strings and become `BigInt`, never `Number`: `9007199254740993` must not turn into `...992`.
- A body size limit runs before parsing (`hono/body-limit`): default 100 KB for JSON, larger only on routes that need it; over the limit is `413`.
- The tenant, actor and owner always come from the session; any such key in the body is stripped and ignored (`backend/data/multi-tenancy.md`).

### Standard — adds

- Text is trimmed, length-bounded and rejects `\u0000` (Postgres `text` refuses it with an error, which would be a `500`).
- Calendar dates use `z.string().date()` (Zod 4: `z.iso.date()`), which rejects `2026-02-30`; never `new Date(...)` on a date-only value. Instants require an offset (`backend/data/time-zones.md`).
- Empty query values (`?Limit=`) are treated as absent, so the default applies.
- List query params accept both repeated keys and a comma list (Hono gives a string for one value and an array for several), deduplicated and capped.
- Headers the route reads (`Idempotency-Key`, `X-App-Version`) are validated with the same rigour: length, charset.
- One helper module (`Core/Validation.ts`) holds these helpers; routes do not reinvent them.

### Advanced — adds

- Partner and public APIs use `.strict()` on bodies so a misspelled field is `400 unrecognized_keys` instead of silently ignored.
- Each field's limits appear in the OpenAPI document (`architecture/contract-first.md`).
- A property test feeds random strings, huge numbers and deep JSON to every schema; the only outcomes allowed are success or `400`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `?IsActive=false` | Parsed as `false`; `?IsActive=no` → `400 VALIDATION_FAILED` |
| `?Limit=` (empty), `?Limit=1e3`, `?Limit=0x10`, `?Limit=-1` | Empty → default 20; the others → `400`, never 1000, 16 or a negative limit |
| `GET /orders/abc` on a uuid route, or `/invoices/9223372036854775808` on a bigint route | `400 VALIDATION_FAILED` on `Id`, no query sent, never a `500` |
| Attacker: a valid uuid of another tenant's order | Passes validation, then `404` from the tenant-scoped query, same as a missing id |
| Body `{ "Id": "9007199254740993" }` on a bigint id | Kept exact as `9007199254740993n`; a JSON number id is `400` |
| `DueDate: "2026-02-30"`; `"2028-02-29"` | First → `400`; second accepted (leap year) |
| `StartsAt: "2026-03-01T10:00:00"` without offset | `400` unless the field is documented as tenant-local |
| `Name: "abc\u0000"` or 10,000 characters for a 200 limit | `400` naming the field, nothing written |
| Body with `TenantId`, `IsAdmin`, `CreatedBy` | Stripped and ignored (`.strict()` APIs: `400`); values come from the session |
| `?Status=Paid&Status=Shipped` and `?Status=Paid,Shipped` | Both parse to `["Paid", "Shipped"]`; 21 values with a cap of 20 → `400` |
| Data at 100×: 2,000 requests/s and a 5 MB JSON body sent to a 100 KB route | `413` from the `Content-Length` check, or as soon as a chunked body passes 100 KB, before JSON parsing; Nginx `client_max_body_size` stops it earlier; schemas are built once at module load, never per request |
| Twice / parallel: the same invalid request retried by a client | Same `400` with the same `Details` every time; validation has no side effects |

## Example — Standard, Bun + Hono + Drizzle

```ts
const Blank = (V: unknown) => (V === "" ? undefined : V)

export const QueryInt = (Min: number, Max: number, Default: number) =>
  z.preprocess(Blank, z.string().regex(/^\d{1,9}$/).optional())
    .transform((V) => (V === undefined ? Default : Number(V)))
    .pipe(z.number().int().min(Min).max(Max))

export const QueryBool = z.preprocess(Blank, z.enum(["true", "false"]).optional())
  .transform((V) => (V === undefined ? undefined : V === "true"))

export const QueryList = <T extends z.ZodTypeAny>(Item: T, Max: number) =>
  z.preprocess(
    (V) => (V === undefined || V === "" ? undefined : [...new Set((Array.isArray(V) ? V : [V]).flatMap((S) => String(S).split(",")))]),
    z.array(Item).min(1).max(Max).optional(),
  )

const MaxBigInt = 9223372036854775807n
export const BigIntId = z.string().regex(/^[1-9]\d{0,18}$/).transform((V) => BigInt(V)).refine((V) => V <= MaxBigInt)

export const Text = (Max: number) => z.string().trim().min(1).max(Max).refine((V) => !V.includes("\u0000"))

export const ListOrdersQuery = z.object({
  Status: QueryList(z.enum(["Pending", "Paid", "Shipped", "Cancelled"]), 20),
  IsPaid: QueryBool,
  Limit: QueryInt(1, 100, 20),
})

export const CreateOrderBody = z.object({
  CustomerId: z.string().uuid(),
  Notes: Text(1000).optional(),
  DeliveryDate: z.string().date(),
  Items: z.array(z.object({ ProductId: z.string().uuid(), Quantity: z.number().int().min(1).max(999) })).min(1).max(200),
})

const JsonLimit = bodyLimit({
  maxSize: 100 * 1024,
  onError: (c) => c.json({ Success: false, Error: { Code: "PAYLOAD_TOO_LARGE", Message: T(c, "PAYLOAD_TOO_LARGE") } }, 413),
})

OrdersRoutes.get("/", Auth, zValidator("query", ListOrdersQuery, ValidationHook), OrdersController.List)
OrdersRoutes.post("/", Auth, JsonLimit, zValidator("json", CreateOrderBody, ValidationHook), OrdersController.Create)
```

`ValidationHook` is the shared hook from `backend/api/error-format.md`. Code and status follow the project's existing validation response when it has one.

Other stacks: Fastify JSON Schema with `coerceTypes: false` and `maxLength`/`maxItems` on every field; Laravel `integer|between:1,100` and `date_format:Y-m-d`, never `boolean` on raw `"false"` strings without `filter_var`.

## Verify

- [ ] `[M]` `grep -rn "z.coerce" src/` finds nothing on query, params or body schemas.
- [ ] `[M]` `?IsActive=false` filters inactive rows; `/orders/abc` returns 400, not 500.
- [ ] `[M]` A 2 MB JSON body to a normal route returns 413.
- [ ] `[S]` A test walks every schema and fails on any `z.string()` or `z.array()` without a max.
- [ ] `[S]` `"2026-02-30"` is rejected; `"abc\u0000"` is rejected with 400.
- [ ] `[A]` Partner endpoints return 400 on an unknown key.

## Pitfalls

- **`z.coerce.number().default(20)` for `Limit`** → `?Limit=` becomes `0`, `1e3` becomes 1000 → strict digits helper.
- **`Number(Id)` on a bigint column** → ids above 2^53 silently point at another row → string → `BigInt`.
- **Unvalidated uuid reaching Postgres** → `22P02` → 500 and a noisy error tracker → validate the param.
- **`new Date("2026-02-30")`** → an engine-dependent rollover or an Invalid Date stored as null → calendar-checked date string.

## Related

`backend/api/error-format.md` · `backend/api/rest-design.md` · `backend/data/time-zones.md` · `backend/data/money.md` · `security/injection.md` · `architecture/contract-first.md`
