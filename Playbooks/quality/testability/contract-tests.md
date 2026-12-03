# Contract tests for APIs and webhooks

- **Situation:** "did this change break the mobile app?", an OpenAPI spec that drifts from the code, partners integrating with our API or webhooks, a payment provider's callback format, renamed fields, a response that suddenly leaks an internal column.
- **Skip when:** one web frontend deployed together with the API and sharing its types in one repository; the typecheck is the contract.
- **Decision:** the provider's contract is an OpenAPI document (and a JSON Schema per webhook event) generated from the same Zod schemas the routes validate with; integration tests validate every real response strictly against it, CI diffs it against the last released contract and fails on breaking changes, and consumers build against generated types or recorded provider payloads, never hand-written mocks. Consumer-driven Pact is used only when separate teams deploy consumers independently.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One mobile app or partner: schema from code, strict response checks in tests |
| Standard | Released mobile versions, outgoing webhooks, third-party callbacks: breaking-change diff in CI, recorded fixtures |
| Advanced | Several independently deployed consumers or public API: Pact broker, `can-i-deploy`, partner sandbox |

## Rules

### Minimum — always, never cut

- The OpenAPI document is generated from route schemas (`@hono/zod-openapi` or the project's equivalent), never maintained by hand next to the code.
- Every integration test that calls an endpoint validates the response body against that route's schema for the returned status, error responses included; an undocumented status fails the test.
- Response validation in tests is strict (no unknown keys), so an internal column (`PasswordHash`, `CostMinor`) leaking into a response fails.
- Wire types are part of the contract: a `bigint` amount sent as a string stays a string (`backend/data/money.md`); a type change is breaking.
- Third-party payloads we receive (Paymob callback, Fawry notification, courier webhook) are kept as recorded, scrubbed fixtures; adapter tests parse them; a new provider format adds a fixture and keeps the old ones. Scrubbed means no card data, phone numbers, real names or live secrets; the fixture's signature is recomputed with a test secret.
- Each callback fixture is also run tampered (one amount changed, signature removed, old timestamp, replayed event id): the adapter rejects all four, so the contract includes the security checks, not just the shape.

### Standard — adds

- The released contract per API version is committed (`Contracts/v1/openapi.json`); CI generates the current one and runs `oasdiff breaking` against it; breaking changes fail unless they ship as a new version (`backend/api/versioning.md`).
- Released contracts stay under test while any supported app build uses them (`mobile/force-update.md`).
- Outgoing webhooks: one JSON Schema per `EventType` and `Version`, with example payloads published; tests validate every event the code emits; within a version, changes are additive only.
- Consumers generate types from the contract (`openapi-typescript`), so an incompatible change fails their typecheck; app development uses a mock server generated from the contract (Prism), not hand-written stubs.
- The documented rule for consumers: ignore unknown fields and accept unknown enum values with a fallback; providers never remove or rename within a version.
- A nightly, non-blocking smoke test calls each third-party sandbox and validates the live response against our fixtures' schema, to catch provider drift.

### Advanced — adds

- Pact with a broker and `can-i-deploy` gating deploys when consumers are owned and released by other teams.
- A partner sandbox that serves the contract's examples, with signed test webhooks.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Response field renamed `Phone` → `PhoneNumber`, or an optional request field made required | `oasdiff` reports a breaking change; CI fails unless both fields are returned (or the field stays optional) or a new version ships |
| New value added to a response enum | Flagged by the diff; allowed only because the documented consumer rule requires a fallback, and old app builds are checked |
| `TotalMinor` changed from `"15050"` to `15050` | Type change fails the diff and the strict response test |
| Validation error shape changed | Error responses are in the contract; their tests fail |
| Handler starts returning an extra internal column | Strict validation in the integration test fails |
| `null` returned where the schema says optional (absent) | Fails: nullable and optional are different in the contract |
| Payment provider adds a field to its callback | Adapter ignores it; fixture tests pass; new fixture recorded |
| Provider removes a field our adapter reads | Nightly sandbox smoke fails and alerts before production traffic does |
| Webhook consumer receives `Version: 2` it doesn't know | We keep sending v1 to subscriptions on v1 until they upgrade |
| Old rows: app build 118 still on the v1 contract | `Contracts/v1` stays in CI until `MinBuild` passes 118 |
| Data at 100×: 300 routes, 5,000 API calls per test run | The test HTTP helper validates every call automatically with strict schemas built once per route and status and cached; validation adds milliseconds, not minutes; the diff runs in seconds |
| Attacker: a forged callback with a valid shape but a wrong signature | The tampered-fixture test fails if the adapter accepts it |
| Twice / parallel: two PRs each make an additive change | Both pass; the committed contract is regenerated on release, and a merge conflict in it forces regeneration, never a hand merge |

## Example — Standard, Bun + Hono + Zod

```ts
export async function CallApi(Route: TRouteKey, Init: RequestInit & { Path: string }) {
  const Res = await App.request(Init.Path, Init)
  const Schema = CONTRACT[Route].Responses[Res.status]
  if (!Schema) throw new Error(`Undocumented status ${Res.status} for ${Route}`)
  const Body = Res.status === 204 ? undefined : await Res.clone().json()
  const Check = StrictOf(Schema).safeParse(Body)
  if (!Check.success) throw new Error(`${Route} ${Res.status} breaks its contract: ${Check.error.message}`)
  return { Res, Body }
}

const StrictCache = new Map<z.ZodTypeAny, z.ZodTypeAny>()
const StrictOf = (Schema: z.ZodTypeAny) => StrictCache.get(Schema) ?? StrictCache.set(Schema, Strict(Schema)).get(Schema)!

const Strict = (Schema: z.ZodTypeAny): z.ZodTypeAny => {
  if (Schema instanceof z.ZodObject) return z.object(Object.fromEntries(Object.entries(Schema.shape).map(([K, V]) => [K, Strict(V as z.ZodTypeAny)]))).strict()
  if (Schema instanceof z.ZodArray) return z.array(Strict(Schema.element))
  if (Schema instanceof z.ZodOptional) return Strict(Schema.unwrap()).optional()
  if (Schema instanceof z.ZodNullable) return Strict(Schema.unwrap()).nullable()
  return Schema
}
```

```bash
bun run contract:dump > /tmp/openapi.json
oasdiff breaking Contracts/v1/openapi.json /tmp/openapi.json --fail-on ERR
```

`CONTRACT` is built from the same route definitions that produce the OpenAPI document. Tests call `CallApi` instead of `App.request`, so every call is checked.

Other stacks: Express/Fastify with `zod-to-openapi` or Fastify's JSON Schemas; Laravel with Scribe or `spectator` assertions; Pact JS for consumer-driven contracts.

## Verify

- [ ] `[M]` Adding an extra key to a response in a test branch fails the integration test.
- [ ] `[M]` Each recorded provider fixture parses through its adapter.
- [ ] `[S]` Renaming a response field fails CI through `oasdiff`.
- [ ] `[S]` Every emitted webhook event validates against its published schema.
- [ ] `[A]` `can-i-deploy` blocks a provider deploy that breaks a consumer's pact.

## Pitfalls

- **Hand-written OpenAPI** → the document says one thing, the code another → generate from route schemas.
- **Loose validation in tests** → leaked columns and wrong types pass → strict schemas.
- **Mocks written by the consumer** → tests pass against an API that doesn't exist → generated types and mock server.
- **Dropping old fixtures when a provider changes format** → old in-flight callbacks fail → keep all versions.

## Related

`backend/api/versioning.md` · `architecture/contract-first.md` · `quality/testability/test-strategy.md` · `quality/testability/integration-db.md` · `backend/reliability/outbound-calls.md` · `mobile/force-update.md` · `backend/reliability/webhooks-outgoing.md`
