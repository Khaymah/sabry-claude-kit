# GraphQL API: limits, loaders, authorization

- **Situation:** the project serves GraphQL (Yoga, Apollo, Pothos), "the GraphQL endpoint is slow", resolvers that make one query per row, a nested query that took the server down, introspection open in production, a field that leaks to the wrong role, "should we use GraphQL or REST".
- **Skip when:** the API is REST (`backend/api/rest-design.md`); file layout, Pothos builder and naming are in `Stacks/GraphQL.md`. A new project with one web client and no nested reads takes REST.
- **Decision:** every operation is bounded before it executes (depth 8, 15 aliases, 2,000 tokens, a cost limit, `First` ≤ 100 on every list field, batching off), every relation resolver loads through a DataLoader created per request whose batch query carries the tenant filter, and resolvers call the same service functions as REST so authorization and validation live once; unexpected errors are masked, introspection and field suggestions are off in production, and first-party apps send persisted operations. Limits and codes are defaults when the project has none; the per-request tenant-scoped loaders, masking and the pre-execution limits are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One app on GraphQL: limits, per-request loaders, masked errors, tenant in every loader |
| Standard | Production with mobile: persisted operations, field authorization, cost-based rate limit, execution timeout |
| Advanced | Partners query the schema: published schema, `@deprecated` with usage tracking, schema diff in CI |

## Rules

### Minimum — always, never cut

- Validation rules run before any resolver: max depth 8, max aliases 15, max tokens 2,000, max directives 20, a cost limit (default 5,000); request body capped at 100 KB.
- Every list field takes `First` (1–100, default 20) and a cursor; no list field returns an unbounded array, including nested ones (`Customer.Orders`).
- Loaders are created inside the per-request context, keyed by id, with the tenant id captured at creation; a module-level loader caches one tenant's rows for the next request.
- A batch function runs one `inArray` query with the tenant filter and returns results in the order of the keys, `null` for a missing or foreign id.
- Resolvers call service functions (`OrdersService.Get(TenantId, Id)`); no query builder or permission check written inside a resolver that REST does not share.
- Another tenant's id returns `null` with error code `<ENTITY>_NOT_FOUND` (`ORDER_NOT_FOUND`), exactly like a missing id; never `FORBIDDEN`.
- Unexpected errors are masked (`Unexpected error.`, the request id in the `x-request-id` response header); only `GraphQLError`s with an `extensions.code` reach the client. Input validation errors carry `VALIDATION_FAILED` with field paths, like `backend/api/error-format.md`.
- Introspection and "Did you mean" field suggestions are off in production unless the schema is published on purpose.
- With cookie sessions, a request that a browser can send cross-site without preflight (form or `text/plain` body) must carry a custom header (Yoga's CSRF plugin), CORS allows only the app's origins, and mutations are never accepted over `GET`.
- HTTP batching (an array of operations in one request) is off; it multiplies every limit.

### Standard — adds

- First-party web and mobile builds send persisted operation hashes; production rejects arbitrary documents from them, and every hash shipped in a store build stays registered while that build is supported (`mobile/force-update.md`).
- Sensitive fields (`CostMinor`, `Salary`, phone numbers) check their permission in the field resolver: `null` plus a `FORBIDDEN` error on that path, the rest of the response still returned.
- Rate limiting counts query cost per user per minute, not requests (`backend/reliability/rate-limit.md`).
- Execution timeout 10 s per operation, and `statement_timeout` on the database role, so one heavy query cannot hold a connection.
- Mutations that move money or send messages take an idempotency key (`backend/reliability/idempotency.md`).
- Subscriptions send the hint events of `backend/api/realtime-sse.md` (`{ Type, EntityId, Version }`) and the client refetches its query; the subscription's arguments are authorized when it starts.

### Advanced — adds

- A published schema for partners: fields are removed only after `@deprecated(reason:)` and field usage per client shows zero for the window (`backend/api/api-deprecation-sunset.md`).
- CI diffs the schema against the released one and fails on breaking changes (`quality/testability/contract-tests.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| `{ Orders(First: 100) { Customer { Name } } }` | Two queries: orders, then one `WHERE "TenantId" = $t AND "Id" IN (…)` for the distinct customers; never 101 |
| Attacker: query nested 30 levels (`Customer { Orders { Customer { Orders …` | Rejected at validation by the depth or cost rule (whichever fires first); no resolver runs, no query reaches the database |
| Attacker: 500 aliases of `Search(Q: "a")` in one document | Rejected by the alias limit (15) before execution |
| A JSON array of 1,000 operations in one POST | Rejected: batching is off; one operation per request |
| `Order(Id: "<another tenant's id>")` | `null` with `ORDER_NOT_FOUND`, the same as a random id; nothing about the other tenant leaks |
| `Orders(First: 100000)` | `VALIDATION_FAILED` on `First` (max 100); nothing loaded |
| A database error inside a resolver | Client sees `Unexpected error.` (`INTERNAL_SERVER_ERROR`) and the request id in `x-request-id`; the error code and a query label are logged server-side, never the raw Drizzle message (it holds the SQL and bound values) |
| `{ __schema { types { name } } }` or a misspelt field in production | Introspection refused; the error carries no "Did you mean" suggestion |
| Cross-site form posts a mutation with the victim's session cookie | `403`: the custom CSRF header is missing |
| Cashier queries `Product { CostMinor }` without `Products.ViewCost` | `CostMinor: null` with `FORBIDDEN` on that path; the other fields returned |
| Data at 100×: 300 operations/s, each with 3 nested relations over 100 rows | 4 queries per operation whatever the row count; each loader query hits `("TenantId", "Id")` or `("TenantId", "<ForeignKey>")`; cost limit keeps the worst document bounded |
| Twice / parallel: `CreateOrder` retried after a timeout | The same `IdempotencyKey` returns the first result; one order |

## Example — Standard, Bun + Hono + Yoga

```ts
import { createYoga, maskError } from "graphql-yoga"
import { GraphQLError } from "graphql"
import { EnvelopArmorPlugin } from "@escape.tech/graphql-armor"
import { useDisableIntrospection } from "@graphql-yoga/plugin-disable-introspection"
import { useCSRFPrevention } from "@graphql-yoga/plugin-csrf-prevention"
import DataLoader from "dataloader"
import { bodyLimit } from "hono/body-limit"

export function CreateLoaders(TenantId: string) {
  return {
    CustomerById: new DataLoader<string, { Id: string; Name: string } | null>(async (Ids) => {
      const Rows = await db.select({ Id: Customers.Id, Name: Customers.Name }).from(Customers)
        .where(and(eq(Customers.TenantId, TenantId), inArray(Customers.Id, [...Ids])))
      const ById = new Map(Rows.map((R) => [R.Id, R]))
      return Ids.map((Id) => ById.get(Id) ?? null)
    }, { maxBatchSize: 500 }),
  }
}

const IsProduction = process.env.NODE_ENV === "production"

export const Yoga = createYoga<{ User: TUser }>({
  schema: Schema,
  graphqlEndpoint: "/graphql",
  graphiql: !IsProduction,
  batching: false,
  logging: false,
  maskedErrors: {
    maskError: (Err, Message, IsDev) => {
      const Original = (Err as GraphQLError).originalError
      if (Original && !(Original instanceof GraphQLError)) Logger.error({ Code: PgCode(Original) ?? "UNKNOWN", Name: Original.name, Path: (Err as GraphQLError).path }, "graphql.unexpected")
      return maskError(Err, Message, IsDev)
    },
  },
  context: ({ User }) => ({ User, TenantId: User.TenantId, Loaders: CreateLoaders(User.TenantId) }),
  plugins: [
    EnvelopArmorPlugin({
      maxDepth: { n: 8 },
      maxAliases: { n: 15 },
      maxTokens: { n: 2000 },
      maxDirectives: { n: 20 },
      costLimit: { maxCost: 5000 },
      blockFieldSuggestion: { enabled: IsProduction },
    }),
    useDisableIntrospection({ isDisabled: () => IsProduction }),
    useCSRFPrevention({ requestHeaders: ["x-graphql-csrf"] }),
  ],
})

App.on(["GET", "POST"], "/graphql", bodyLimit({ maxSize: 100 * 1024 }), Auth, (c) => Yoga.fetch(c.req.raw, { User: c.get("User") }))
```

`maskError` logs only `PgCode(Original)` (`backend/data/advisory-locks.md`, reads `cause` first) and the error class name, never `Original.message`, which for a Drizzle error holds the SQL and every parameter. `First` caps live in each list field's argument schema; the armor cost limit is static per field and does not multiply by `First`, so the cap is what bounds rows. `maxBatchSize` splits a 2,000-key batch into chunks the `IN` list can carry. Yoga's default logger prints the raw error message (a Drizzle error carries the SQL and bound values), so it is off and `maskError` logs the code and path only; the project's request logger keeps access logs. Yoga refuses mutations over `GET` (`405`) and batched arrays (`400`) by default. Checked against graphql-yoga 6 and graphql-armor 3; check your versions.

Other stacks: Apollo Server uses the same armor package (`ApolloArmor`) and `introspection: false`; Pothos resolvers read `ctx.Loaders` exactly as above.

## Verify

- [ ] `[M]` A query log in a test shows 2 queries for 100 orders with their customers.
- [ ] `[M]` A depth-30 query and a 500-alias query are rejected with no database query logged.
- [ ] `[M]` `Order(Id:)` with another tenant's id returns `null` and `ORDER_NOT_FOUND`.
- [ ] `[M]` Production rejects introspection; a thrown `Error("db password …")` reaches the client as `Unexpected error.`.
- [ ] `[S]` An unregistered document from the mobile app is refused in production; every hash of supported builds is registered.
- [ ] `[A]` Removing a field still used by a client fails the schema diff in CI.

## Pitfalls

- **`new DataLoader(…)` at module scope** → cached rows of tenant A served to tenant B, stale data for hours → create loaders per request.
- **Batch function without the tenant filter** → a corrupted foreign key pulls another tenant's record → filter inside every loader.
- **Unbounded nested list fields** → one query returns millions of rows → `First` on every list.
- **Permission checks only on top-level queries** → `Order.Customer.Phone` reachable through nesting → field-level checks on sensitive fields.

## Related

`Stacks/GraphQL.md` · `backend/api/related-resources.md` · `quality/performance/n-plus-one-orm.md` · `backend/reliability/rate-limit.md` · `security/headers-cors-csrf.md` · `backend/auth/rbac.md`
