# Shared packages

- **Situation:** "put it in a shared package", a `common` or `utils` package that keeps growing, sharing Zod schemas or types between the API and the frontend, a UI kit used by web and admin, a helper copied into three repos, publishing an internal library to a private registry.
- **Skip when:** the code is used by one app only (it stays in that app); folder layout of the repository: `architecture/monorepo-structure.md`; modules inside one backend: `quality/maintainability/module-boundaries.md`.
- **Decision:** a package exists only for code that two or more apps import today and that changes for the same reason: contracts (Zod request and response schemas), a UI kit, config presets, or pure helpers (money formatting, `NormalizePhone`, `NameKeyV2`). A package has no I/O, no secrets and no database access unless it is explicitly server-only; it exposes one `index.ts`; inside a monorepo it is consumed from source at `workspace:*`, across repositories it is published to a private registry with semver. Business rules that need data stay in the backend module that owns them, and the server re-validates everything a shared schema checked on the client. Package names are defaults when the project has its own.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One `contracts` package shared by the API and one frontend |
| Standard | Several packages split by reason to change, boundary lint, tests per package |
| Advanced | Packages published across repositories or to partners, with semver and changelogs |

## Rules

### Minimum — always, never cut

- No grab-bag package (`common`, `shared`, `utils`); each package is named for what it holds (`@acme/contracts`, `@acme/ui`, `@acme/money`).
- A package imported by a client bundle uses only Web APIs (`crypto.subtle`, `TextEncoder`, `Intl`): no `Bun.*`, `node:fs`, Drizzle, settings or secrets.
- Shared validation helps the form; the API still validates every request with the same schema at the edge, and the server's computed totals are the ones stored.
- Response schemas are DTOs written for the client; Drizzle table types and `$inferSelect` never leave the backend, so `PasswordHash` or `CostMinor` cannot reach a client type.
- A schema that needs the database (uniqueness, stock, ownership) never lives in a package: that check is a server call (`backend/api/request-validation.md`).

### Standard — adds

- One public entry per package (`exports` with `.` only); no deep imports into `Src/`.
- Split packages by reason to change: contracts change with the API, the UI kit with the design system; one package that changes for both is two packages.
- Tests live inside the package and run on every change to it, plus the typecheck of every consumer.
- `sideEffects: false` and named ESM exports, so bundlers tree-shake what a screen does not use.
- A breaking change to a source-consumed package updates every consumer in the same PR.

### Advanced — adds

- Cross-repository packages: semver, a changelog entry per release, consumers pin exact versions and take updates like any dependency (`practices/dependency-management.md`).
- A partner SDK is generated from the published OpenAPI document (`architecture/contract-first.md`), never from internal packages.

## Edge cases

| Case | Expected behaviour |
|---|---|
| The web cart wants to show totals before submit | `@acme/pricing` pure function used by web and API; the API recomputes from its own prices and stores its result; a different client figure is replaced by the server's |
| Shared schema has `.refine()` that checks email uniqueness through the API | Removed from the package; the server returns `409` for a duplicate and the form shows it |
| `@acme/contracts` starts importing `drizzle-orm` for enum values | Boundary lint fails; enum values are declared in contracts and the backend imports them, not the reverse |
| A shared helper uses `Buffer` and the web build breaks | Helper rewritten with `Uint8Array` and `TextEncoder`, or moved to a server-only package |
| Attacker: calls the API directly, skipping the client's validation | Same schema runs at the route: `400 VALIDATION_FAILED` with `Details` |
| Attacker: client sends `TotalMinor` it computed with the shared function | The route schema strips unknown fields; the server computes the total (`security/mass-assignment.md`) |
| Mobile release pinned to last month's contracts while the API moved on | Contract compatibility rules apply: additive changes only, or a new API version |
| Data at 100×: one package imported by 12 apps, every change rebuilds all | Package split by change rate so stable code (formatters) is not rebuilt with fast-changing schemas; CI runs only dependents of the changed package |
| Twice / parallel: two teams edit `@acme/ui` in the same week | `CODEOWNERS` review by the UI owner; both PRs run every consumer's checks |
| Helper used by one app "might be reused" | Stays in that app until a second app imports it |

## Example — Standard, Bun + Hono + Zod

```ts
export const CreateOrderInput = z.object({
  CustomerId: z.string().uuid(),
  Lines: z.array(z.object({
    ProductId: z.string().uuid(),
    Quantity: z.number().int().min(1).max(1_000),
  })).min(1).max(200),
  Notes: z.string().trim().max(500).optional(),
})

export const OrderStatus = z.enum(["Pending", "Paid", "Processing", "Shipped", "Delivered", "Completed", "PartiallyReturned", "Returned", "Cancelled", "Refunded"])

export const OrderDto = z.object({
  Id: z.string().uuid(),
  Number: z.string(),
  Status: OrderStatus,
  TotalMinor: z.string().regex(/^\d{1,18}$/),
  Currency: z.string().length(3),
  CreatedAt: z.string().datetime(),
})

export type TCreateOrderInput = z.infer<typeof CreateOrderInput>
export type TOrderDto = z.infer<typeof OrderDto>
```

```ts
import { CreateOrderInput, OrderDto } from "@acme/contracts"

OrdersRoutes.post("/", zValidator("json", CreateOrderInput), async (C) => {
  const Order = await OrdersService.Create(C.get("TenantId"), C.req.valid("json"))
  return C.json({ Success: true, Data: OrderDto.parse(Order), Message: "orders.created" }, 201)
})
```

```ts
import { CreateOrderInput, type TOrderDto } from "@acme/contracts"

export async function SubmitOrder(Form: unknown): Promise<TOrderDto> {
  const Input = CreateOrderInput.parse(Form)
  return ApiPost<TOrderDto>("/api/v1/orders", Input)
}
```

The same schema guards the form and the route; `OrderDto.parse` on the way out drops any column the service returned by mistake, so the service returns the response shape (amount as a digit string, `CreatedAt` as ISO text) or the route maps to it first. `OrderStatus` lists every status of `domains/commerce/order-state-machine.md` and the backend imports it; a DTO enum missing a status turns every such order into a `500`. The first block is `packages/contracts/Src/Orders.ts`; it imports only `zod`.

Other stacks: a .NET solution shares a `Contracts` project; across languages, generate clients from OpenAPI instead of sharing source.

## Verify

- [ ] `[M]` `grep -rnE "drizzle-orm|Bun\.|node:fs|GetSetting" packages/contracts packages/ui` finds nothing.
- [ ] `[M]` Posting an invalid body straight to the API returns 400 even though the form would have blocked it.
- [ ] `[S]` No package is named `common`, `shared` or `utils`; each has a single `exports` entry.
- [ ] `[S]` Removing a field from a contracts schema fails the typecheck of every consumer in CI.
- [ ] `[A]` A published package's release has a semver bump and a changelog entry.

## Pitfalls

- **`shared` package as a dumping ground** → everything depends on everything → name packages by content, split by change rate.
- **Exporting table types to the frontend** → internal columns leak into client types and responses → DTO schemas.
- **Trusting client-side validation or totals** → tampered requests stored → the route validates and the server computes.
- **Extracting for "future reuse"** → a package with one consumer and extra release steps → wait for the second consumer.

## Related

`architecture/monorepo-structure.md` · `architecture/contract-first.md` · `backend/api/request-validation.md` · `security/mass-assignment.md` · `quality/maintainability/module-boundaries.md` · `backend/data/money.md`
