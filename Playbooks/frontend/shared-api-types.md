# Shared API types in the frontend

- **Situation:** the web app calls our API and needs its types: "the frontend says `Total` is a number but the API sends a string", copying interfaces from the backend by hand, `any` on every response, "the app crashed after the backend added a status", dates that are strings in one place and `Date` in another, money above 2^53, one fetch helper per developer, "which errors can this call return".
- **Skip when:** the API is third-party with no schemas (wrap it in its own adapter); a tRPC or GraphQL codegen setup already gives typed calls end to end (keep it, apply only the runtime-parse and wire-type rules). Where the contracts package lives and its boundaries: `architecture/shared-packages.md` and `architecture/contract-first.md`.
- **Decision:** the frontend never writes an API type by hand: requests and responses come from the Zod schemas in `@acme/contracts`, every response passes through one `ApiFetch(Path, Schema)` that parses the success envelope with the response schema and turns every failure into one `ApiError` (`Status`, `Code`, `Message`, `Details`, `RequestId`), and the client maps wire types (money strings, ISO dates, unknown enum values) to view types in its own schema extensions, never in the shared schema. The project's envelope, error shape and package name win over these defaults; runtime parsing of responses and "no hand-written API types" stay absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One frontend and one API in the same repository |
| Standard | Production: several screens, money, enums that grow, mobile or second frontend on the same contracts |
| Advanced | Clients that stay open for days, several API versions live, partners on the same contracts |

## Rules

### Minimum — always, never cut

- Types are inferred from the contracts: `z.input<typeof X>` for what the form holds and sends, `z.output<typeof X>` for what code uses after parsing. No `interface Order { … }` copied from the backend, no `as Order` on a `fetch` result.
- Every response is parsed with its schema before any component sees it; a failed parse is an error state with the request id (`frontend/four-states.md`), never a crash on `undefined.map` deep in a component.
- The contracts package imports only `zod` (no Drizzle, no server code, no secrets); the client cannot import `server/` modules (`server-only` guard, `frontend/nextjs-app-router-structure.md`).
- Response DTOs are written for the client; a table type (`$inferSelect`) never reaches the frontend, so hidden columns cannot appear in a client type.
- Requests send only the fields of the input schema; the client never sends computed or authoritative fields (`TotalMinor`, `TenantId`, `Role`); the server ignores them anyway (`security/mass-assignment.md`).

### Standard — adds

- One `ApiFetch` for the whole app: same-origin, `credentials: "same-origin"`, JSON headers, abort signal passed through, error body parsed into `ApiError`; components switch on `Error.Code`, never on `Message` or the HTTP text (`backend/api/error-format.md`).
- Money travels as a decimal string of integer minor units (`"125050"`) and becomes `bigint` in the client extension; never `number` past `Number.MAX_SAFE_INTEGER` and never a float (`backend/data/money.md`).
- Dates stay ISO strings on the wire and in the cache; formatting turns them into text at render (`frontend/rtl-i18n.md`). A `Date` object in query data breaks structural sharing and serialisation between server and client components.
- Enums from the server are open in the client: an unknown value maps to `"Unknown"` and renders a neutral badge, so a new backend status never crashes an older open tab. Requests still send only known values.
- Unknown response fields are stripped by the parse (default Zod object behaviour), so a field the backend adds by mistake never spreads into the UI.
- Query keys and fetch functions live next to the schema they use (`frontend/data-fetching.md`); one function per endpoint (`GetOrder`, `ListOrders`), no inline `fetch` in components.
- Server components and server actions use the same contracts; data passed to client components is the parsed DTO, never the raw database row (`frontend/server-actions-rsc.md`).

### Advanced — adds

- The client sends `X-Client-Version` (the build id); the API answers `426 CLIENT_OUTDATED` for versions it no longer supports and the UI shows "Reload to update" instead of failing calls.
- Contract changes are additive inside a version; a removed or renamed field ships behind a new API version while old clients are alive (`backend/api/versioning.md`).
- A contract test in CI parses recorded real API responses with the current schemas.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Backend adds status `Refunded`; a tab opened yesterday receives it | Parsed as `"Unknown"`; neutral badge; no crash; a reload shows the new label |
| Backend removes or renames `CustomerName` without a new version | Parse fails; the view shows the error state with `RequestId`; the contract test in CI should have caught it |
| `TotalMinor: "9007199254740993"` (above 2^53) | Becomes `9007199254740993n`; formatting stays exact; never rounded through `Number` |
| API sends `TotalMinor: 100` (number) after a backend bug | Parse fails with `CONTRACT_MISMATCH`, error state shown; never silently coerced |
| API returns HTML (proxy error page, 502) | `response.json()` fails, `ApiError` with `Status 502`, `Code "SERVER_ERROR"`; the user sees the 5xx message, not a JSON syntax error |
| `400 VALIDATION_FAILED` with `Details`; `409 EDIT_CONFLICT` with `Details: { Current }` | A field array lands in `ApiError.FieldIssues`, mapped onto form fields by `Field` path (`frontend/forms.md`); an object stays in `ApiError.Details` for the conflict dialog; `Code` is kept either way |
| Attacker edits the request body in DevTools to add `TenantId` or `PriceMinor` | Server input schema strips unknown fields and recomputes; another tenant's id in the path answers `404` |
| Error body carries a stack trace from a misconfigured server | Parse keeps only `Code`, `Message`, `Details`, `RequestId`; nothing else is rendered or logged on the client |
| Data at 100×: list of 100 orders parsed on every refetch | One `safeParse` of 100 small objects costs well under a few ms; pages stay capped at 100 by the API; parsing runs once per response, not per render |
| Twice / parallel: two components request the same order | One request through the shared query key; one parse; both read the same cached object |

## Example — Standard, Next.js + Zod 4

```ts
import { z } from "zod"
import { OrderDto } from "@acme/contracts"

const OrderStatus = z.enum(["Pending", "Paid", "Shipped", "Cancelled"])
const MinorUnits = z.string().regex(/^-?\d{1,18}$/).transform((V) => BigInt(V))

export const OrderView = OrderDto.extend({
  Status: OrderStatus.or(z.string().max(40).transform(() => "Unknown" as const)),
  TotalMinor: MinorUnits,
})
export type TOrderView = z.output<typeof OrderView>

const SuccessBody = z.object({ Success: z.literal(true), Data: z.unknown() })
const FieldIssue = z.object({ Field: z.string().max(200), Code: z.string().max(64), Params: z.record(z.string(), z.unknown()).optional() })
const ErrorBody = z.object({
  Success: z.literal(false),
  Error: z.object({ Code: z.string().max(64), Message: z.string().max(500).catch(""), Details: z.unknown().optional(), RequestId: z.string().max(100).optional() }),
})

export class ApiError extends Error {
  readonly FieldIssues: z.output<typeof FieldIssue>[]
  constructor(readonly Status: number, readonly Code: string, message: string, readonly Details?: unknown, readonly RequestId?: string) {
    super(message)
    const Issues = z.array(FieldIssue).max(50).safeParse(Details)
    this.FieldIssues = Issues.success ? Issues.data : []
  }
}

export async function ApiFetch<S extends z.ZodType>(Path: `/api/${string}`, Schema: S, Init: RequestInit = {}): Promise<z.output<S>> {
  const Response = await fetch(Path, { ...Init, credentials: "same-origin", headers: { Accept: "application/json", ...(Init.body ? { "Content-Type": "application/json" } : {}), ...Object.fromEntries(new Headers(Init.headers)) } })
  const RequestId = Response.headers.get("X-Request-Id") ?? undefined
  const Body: unknown = await Response.json().catch(() => null)
  if (!Response.ok) {
    const Parsed = ErrorBody.safeParse(Body)
    if (Parsed.success) {
      const E = Parsed.data.Error
      throw new ApiError(Response.status, E.Code, E.Message, E.Details, E.RequestId ?? RequestId)
    }
    throw new ApiError(Response.status, Response.status >= 500 ? "SERVER_ERROR" : "UNEXPECTED_RESPONSE", "", undefined, RequestId)
  }
  const Envelope = SuccessBody.safeParse(Body)
  const Data = Envelope.success ? Schema.safeParse(Envelope.data.Data) : null
  if (!Data?.success) throw new ApiError(Response.status, "CONTRACT_MISMATCH", "", undefined, RequestId)
  return Data.data
}

export const GetOrder = (Id: string, Signal?: AbortSignal) => ApiFetch(`/api/v1/orders/${encodeURIComponent(Id)}`, OrderView, { signal: Signal })
```

`OrderDto` in the contracts package describes the wire (`TotalMinor` a digit string), so the API can still `OrderDto.parse` its own output; only the client extension converts to `bigint` and opens the enum. Typechecked with TypeScript 5.9 and Zod 4.6 (`z.uuid()` and `z.iso.datetime()` are Zod 4; on Zod 3 use `z.string().uuid()` and `z.string().datetime()`). A generic `z.object({ Data: Schema })` does not infer through a type parameter, hence the two-step parse. Other stacks: OpenAPI projects generate the client with `openapi-typescript` and still parse with schemas generated from the same document.

## Verify

- [ ] `[M]` `grep -rn "as Order\|: any" src/features` finds no casts on API data.
- [ ] `[M]` Return a response missing a required field: the view shows the error state with a request id, no crash.
- [ ] `[S]` Return an unknown status: the row renders with the neutral "Unknown" badge.
- [ ] `[S]` A `TotalMinor` above 2^53 displays exactly.
- [ ] `[S]` A `400 VALIDATION_FAILED` puts each `FieldIssues` entry under its field; a `409` with object `Details` still surfaces its `Code`.
- [ ] `[A]` A request with an old `X-Client-Version` returns `426` and the reload prompt appears.

## Pitfalls

- **Hand-written interfaces next to the schema** → they drift silently → `z.infer` only.
- **`fetch().then(r => r.json() as T)`** → type says safe, runtime says `undefined` → parse every response.
- **Converting to `bigint` or `Date` inside the shared schema** → the API's own `parse` and `JSON.stringify` break → convert in the client extension.
- **Closed enums in the client** → one new backend status crashes every open tab → open enum with `"Unknown"`.

## Related

`architecture/shared-packages.md` · `architecture/contract-first.md` · `backend/api/error-format.md` · `backend/api/enum-status-evolution.md` · `frontend/data-fetching.md` · `frontend/forms.md` · `frontend/four-states.md` · `backend/data/money.md`
