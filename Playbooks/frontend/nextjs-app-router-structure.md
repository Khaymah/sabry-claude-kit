# Next.js App Router structure

- **Situation:** starting or reorganising a Next.js App Router app: where pages, components, server code, schemas and env live, route groups for marketing vs app vs admin, "the folder is a mess", "a secret ended up in the browser bundle", "every page is a client component", "where does the tenant come from in the URL".
- **Skip when:** the project already has a settled layout (follow it), or the frontend is a Vite SPA with no server code (then only the feature-folder rule applies). How many apps and packages in the repo: `architecture/monorepo-structure.md`.
- **Decision:** `app/` holds routing files only and stays thin; each feature lives in `src/features/<Feature>/` split into `components/` (client or shared), `server/` (data access and actions, every file starting with `import "server-only"`) and `schemas.ts` (Zod, shared with the API through the contracts package); env is parsed once by a Zod schema in a server-only module; `"use client"` goes on leaves, never on layouts. The project's existing folder names and conventions win over these defaults; `server-only` on data access and no secret behind `NEXT_PUBLIC_` stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One app, a few screens, one role |
| Standard | Production app with several features, roles, Arabic and English, admin area |
| Advanced | Several apps sharing UI and contracts, many teams, custom domains per tenant |

## Rules

### Minimum — always, never cut

- Every module that touches the database, secrets, cookies or the session starts with `import "server-only"`; a client import of it fails the build instead of shipping the code.
- Only values meant for every visitor use the `NEXT_PUBLIC_` prefix (they are inlined into the JS at build time). Secrets, database URLs and provider keys never carry it, and never go in `next.config`'s `env` key, which inlines every entry into the browser bundle with or without the prefix.
- Env is validated by one Zod schema in `src/server/env.ts` that all server code reads (`Env.X`, never `process.env.X`); a missing or malformed value throws on first import with the variable name, never its value.
- No module-level mutable state in server code (`let CurrentUser`, a store singleton): one Node process serves many users at once. Per-request data goes through `cache()` or arguments.
- Route params are untrusted input: validate `Id` with Zod (`z.uuid()`) and call `notFound()` on failure before any query. In Next 15+ `params` and `searchParams` are Promises; await them.
- The tenant comes from the session, never from the URL segment or a header the client sends. A tenant slug in the path is cosmetic and must equal the session's tenant (`backend/data/multi-tenancy.md`).

### Standard — adds

- Route groups split shells, not URLs: `app/(marketing)`, `app/(app)`, `app/(admin)`, each with its own `layout.tsx`; one root layout sets `lang` and `dir` (`frontend/rtl-i18n.md`).
- A route file (`page.tsx`, `layout.tsx`, `route.ts`) imports from features and renders; queries, checks and mapping live in `features/*/server`. Target under ~40 lines per route file.
- Server components read through a data access layer that returns DTOs (only the fields the UI shows), never raw rows (`frontend/server-actions-rsc.md`).
- `"use client"` sits on the smallest interactive component; layouts and pages stay server components and pass serialisable props down.
- Colocate private pieces with `_components/` (underscore folders are not routes); shared design-system parts live in `src/components/ui` or the `ui` package.
- No barrel `index.ts` that re-exports both server and client modules: one client import drags server code into the graph and breaks tree-shaking.
- Each heavy segment has `loading.tsx` and `error.tsx` (`frontend/error-boundaries.md`); `not-found.tsx` at the root and per resource.
- Path alias `@/` for `src/`; features never import another feature's `server/` internals, only its public functions.

### Advanced — adds

- Custom tenant domains resolve the tenant in middleware from an allow-listed `Host` table and pass it as a request header that the server re-checks against the session (`frontend/route-protection-middleware.md`).
- Shared `ui` and `contracts` packages across `web` and `admin` apps (`architecture/shared-packages.md`); lint rule bans deep imports into another package.
- Bundle budget per route group in CI (`quality/performance/frontend-bundle-size.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| A client component imports a helper that imports `db` | Build fails with the `server-only` error naming the chain; nothing ships |
| Someone renames `STRIPE_KEY` to `NEXT_PUBLIC_STRIPE_KEY`, or adds it to `next.config` `env`, to "make it work" in the browser | The value would be inlined into public JS: CI greps the built `.next/static` for known secret prefixes (`sk_live_`, `postgres://`) and fails the build; the key is rotated if it ever shipped |
| Attacker opens `/acme/orders/<id>` while signed in to tenant `beta` | Slug differs from the session tenant → `notFound()`; the order query is scoped by the session tenant anyway, so a correct slug with another tenant's id is also 404 |
| `/orders/not-a-uuid` or a 5,000-character id | Zod fails → `notFound()`; no database call, no 500 |
| Two route groups both define `settings/page.tsx` | Build error (two pages resolve to the same path); rename one, never rely on group order |
| `"use client"` added to `app/(app)/layout.tsx` | Every page under it ships as client JS; caught by the per-route bundle budget; move the directive to the interactive leaf |
| Server code keeps `let CurrentTenant` at module level | Under two concurrent requests user A sees B's tenant; rule forbids it, review greps for top-level `let` in `server/` |
| Next 14 code reads `params.Id` synchronously after upgrade | Next 15 warns, Next 16 fails; run the codemod and await `params` |
| Data at 100×: 300 routes, 40 features | Route files stay thin; features own their code; first-load JS per route stays under the budget because client code is per leaf; layout and page share one session lookup through `cache()` |
| Twice / parallel: layout, page and three server components all call `GetSession()` in one request | `cache()` dedupes: one cookie read and one database query per request, never shared across requests |

## Example — Standard, Next.js App Router

```text
src/
  app/(app)/orders/[Id]/page.tsx
  app/(app)/orders/[Id]/error.tsx
  app/(app)/layout.tsx
  features/orders/components/OrderActions.tsx
  features/orders/server/GetOrder.ts
  features/orders/schemas.ts
  server/env.ts
  server/session.ts
```

```tsx
import "server-only"
import { cache } from "react"
import { z } from "zod"

const EnvSchema = z.object({
  DATABASE_URL: z.url(),
  SESSION_SECRET: z.string().min(32),
  NEXT_PUBLIC_APP_URL: z.url(),
})
export const Env = EnvSchema.parse(process.env)

export const GetSession = cache(async () => ReadSessionFromCookie())

export const GetOrder = cache(async (TenantId: string, Id: string) =>
  db.select({ Id: Orders.Id, Number: Orders.Number, Status: Orders.Status, TotalMinor: Orders.TotalMinor })
    .from(Orders)
    .where(and(eq(Orders.TenantId, TenantId), eq(Orders.Id, Id), eq(Orders.IsDeleted, false)))
    .then((Rows) => Rows[0] ?? null))
```

```tsx
export default async function OrderPage({ params }: { params: Promise<{ Id: string }> }) {
  const Parsed = z.uuid().safeParse((await params).Id)
  if (!Parsed.success) notFound()
  const Session = await RequireUser("Orders.Read")
  const Order = await GetOrder(Session.TenantId, Parsed.data)
  if (!Order) notFound()
  return <OrderView Order={{ ...Order, TotalMinor: Order.TotalMinor.toString() }} />
}
```

`RequireUser` is the helper from `frontend/auth-ui.md`. A `bigint` from Drizzle cannot cross into a client component, so the DTO sends it as a string (`backend/data/money.md`). The `z.url()` / `z.uuid()` top-level forms are Zod 4; Zod 3 uses `z.string().url()` / `.uuid()`. Other stacks: Remix and SvelteKit use `.server.ts` file suffixes for the same server-only guarantee.

## Verify

- [ ] `[M]` `grep -rL 'import "server-only"' src/features/*/server src/server` returns nothing.
- [ ] `[M]` `grep -r "NEXT_PUBLIC_" .env*` lists only public values; the built `.next/static` contains no secret prefix.
- [ ] `[M]` `/orders/abc` returns the 404 page with no database query in the log.
- [ ] `[S]` No `"use client"` in any `layout.tsx` or `page.tsx` (grep).
- [ ] `[S]` One `GetSession` query per request in the query log for a page with nested server components.
- [ ] `[A]` The per-route bundle budget runs in CI and fails on a deliberate heavy import.

## Pitfalls

- **Data access without `server-only`** → a refactor imports it from a client component and the bundle leaks queries or keys → the import guard.
- **`"use client"` at the top of the tree** → no server rendering benefits, large bundles → leaves only.
- **Tenant read from the URL** → editing the slug crosses tenants → session tenant.
- **Barrel files mixing server and client** → server code in the client graph → direct imports.

## Related

`frontend/server-actions-rsc.md` · `frontend/auth-ui.md` · `frontend/route-protection-middleware.md` · `frontend/error-boundaries.md` · `architecture/monorepo-structure.md` · `architecture/shared-packages.md` · `quality/performance/frontend-bundle-size.md` · `frontend/component-library-structure.md`
