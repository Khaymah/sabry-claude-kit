# Publishing API docs (OpenAPI)

- **Situation:** "send the mobile team the API docs", a Swagger page for partners, docs that no longer match the code, Swagger UI open in production listing admin endpoints, example payloads copied from real customers, a "Try it" button that hits production.
- **Skip when:** generating the document from Zod and the CI breaking-change gate are already settled (`architecture/contract-first.md`, `quality/testability/contract-tests.md`); this file is about what the published document contains and who can read it. One web client sharing types in the same repo needs no published docs.
- **Decision:** the document is generated from the route schemas at build time, never edited by hand, in two outputs: an internal document (every app route) readable only by signed-in staff or outside production, and a public document generated only from the public router, published as a static, versioned file with fake examples, declared auth, documented error codes and a "Try it" that targets the sandbox. Paths, names and the UI tool are defaults when the project has none; no real data, no secrets and no anonymous access to the internal document are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A mobile or frontend team reads the docs: generated, complete, internal only |
| Standard | Partners integrate: separate public document, stable `operationId`s, examples, errors |
| Advanced | Public API product: versioned docs site, changelog from the spec diff, generated SDKs |

## Rules

### Minimum — always, never cut

- The document comes from the same Zod schemas the routes validate with (`@hono/zod-openapi`); a hand-written YAML is the drift this file exists to stop.
- Every documented route has a response schema for its success status and the shared error schema; a route missing from the document fails a test that compares the app's route list with the document's paths.
- In production, the internal document and its UI answer `404` to anyone who is not signed-in staff. Every route still enforces its own authorization; hiding the document is reconnaissance cost, not security.
- Examples are fake and recognisable as such (`Customer Test`, `01000000000`, `sk_test_xxxxxxxx`); never a row, phone, national id or key copied from a real database, log or ticket.
- Every operation declares its security scheme (session cookie for the app, `Bearer` API key for the public API).

### Standard — adds

- The public document is generated from the public router only (`backend/api/public-vs-internal-api.md`); admin, internal and screen routes are never registered on it, rather than filtered out afterwards.
- `operationId` is stable and readable (`Orders.List`, `Orders.Cancel`); renaming one is a breaking change because generated SDK methods take their names from it.
- Each operation lists the error codes it can return (`backend/api/error-format.md`); shared parameters and headers (`Cursor`, `Limit`, `Idempotency-Key`, rate-limit headers) are components referenced once.
- Money, `bigint` ids and enums are documented as they travel: strings in minor units, and enums marked open ("clients must accept values not listed") per `backend/api/enum-status-evolution.md`.
- `servers` in the public document lists the sandbox host only; "Try it" never sends a live key to production.
- The document is generated once at build or boot and served as a static file with an `ETag`, never rebuilt per request.
- The docs UI page gets its own Content-Security-Policy for its assets; the app's CSP is never relaxed for it (`security/headers-cors-csrf.md`).

### Advanced — adds

- Docs published per API version next to a changelog produced from the spec diff (`oasdiff changelog`); deprecated operations shown with `deprecated: true` and their sunset date (`backend/api/api-deprecation-sunset.md`).
- SDKs generated from the public document in CI, versioned with it.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Attacker: anonymous `GET /openapi.json` or `/docs` in production | `404`, the same as an unknown path; the public document lives at its own published URL |
| Swagger page lists `POST /admin/tenants/:Id/impersonate` to partners | Impossible by construction: admin routes are on a router that never feeds the public document |
| A new route ships without a response schema | The route-inventory test fails in CI; nothing is published |
| Example payload contains a real customer's phone from a support ticket | Rejected in review; examples come only from the fixtures folder of fake data |
| Partner presses "Try it" with a live key | The request goes to the sandbox host, where a live key is `401` |
| A response field is renamed in code | The document changes with it, and the CI contract diff fails as breaking (`quality/testability/contract-tests.md`) |
| A tenant's custom fields or names | Never in the document: it is global and describes `CustomFields` as an object, not one tenant's keys |
| Field documented as `number` but the code sends `"15050"` | Strict response validation in integration tests fails; documentation and wire type are one schema |
| Data at 100×: 800 routes, docs page opened 5,000 times a day | Document built once per release (seconds), served static with `ETag` and `304`; per-module registration keeps the build under a minute |
| Twice / parallel: two releases publish docs at the same time | Each writes its own versioned file; the "latest" pointer is swapped by an atomic rename, never a half-written file |

## Example — Standard, Bun + Hono

```ts
import { OpenAPIHono, createRoute } from "@hono/zod-openapi"

export const PublicApi = new OpenAPIHono<AppEnv>()

PublicApi.openAPIRegistry.registerComponent("securitySchemes", "ApiKey", { type: "http", scheme: "bearer" })

const ListOrdersRoute = createRoute({
  method: "get",
  path: "/orders",
  operationId: "Orders.List",
  security: [{ ApiKey: [] }],
  request: { query: ListOrdersQuery },
  responses: {
    200: { description: "Orders page", content: { "application/json": { schema: OrdersPage } } },
    400: { description: "VALIDATION_FAILED", content: { "application/json": { schema: ErrorResponse } } },
    401: { description: "AUTH_INVALID", content: { "application/json": { schema: ErrorResponse } } },
  },
})

PublicApi.openapi(ListOrdersRoute, async (c) => c.json(await ListPublicOrders(c.get("Principal").TenantId, c.req.valid("query")), 200))

export function BuildPublicDocument(Version: string) {
  return PublicApi.getOpenAPI31Document({
    openapi: "3.1.0",
    info: { title: "Public API", version: Version },
    servers: [{ url: GetSetting("PublicApi.SandboxUrl") }],
  })
}
```

The handler sits behind `ApiKeyAuth` (`backend/api/public-vs-internal-api.md`), so the tenant comes from the key. A build script writes `BuildPublicDocument(Release)` to `docs/public-openapi-<Release>.json`; the internal document is built the same way from the app router and served by a route behind `Auth` and `Require("Staff.Docs")`. `ListOrdersQuery`, `OrdersPage` and `ErrorResponse` are the contract schemas, with `.openapi({ example })` holding fake values.

Other stacks: FastAPI and NestJS generate the same document from their models; apply the same split, examples and access rules.

## Verify

- [ ] `[M]` Anonymous `GET /openapi.json` in production returns 404.
- [ ] `[M]` The route-inventory test lists no route missing from the internal document.
- [ ] `[M]` `grep` of examples finds no phone outside the `010000000xx` test range and no `sk_live_`.
- [ ] `[S]` The public document contains no `/admin` or internal path; its `servers` list only the sandbox.
- [ ] `[A]` The changelog for a release lists every changed operation from the spec diff.

## Pitfalls

- **Swagger UI mounted for every environment** → the full route map, admin included, is public → staff-only outside development.
- **Real payloads pasted as examples** → personal data in a public file forever → fixtures of fake data.
- **Filtering admin paths out of one document with a regex** → the next admin route leaks → separate routers, separate documents.

## Related

`architecture/contract-first.md` · `quality/testability/contract-tests.md` · `practices/documentation.md` · `backend/auth/api-keys.md` · `backend/api/versioning.md`
