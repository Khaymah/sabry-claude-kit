# Embedded analytics (BI inside the app)

- **Situation:** embed Metabase, Superset or Power BI dashboards in our app for each client, "let clients build their own reports", an iframe dashboard per tenant, "can the client log in to Metabase?", one BI tool serving many tenants.
- **Skip when:** BI is only for our own staff (a private BI on the replica or warehouse, `backend/reporting/read-replicas-warehouse.md`); dashboards are built in the app (`backend/reporting/dashboards-kpis.md`).
- **Decision:** tenants see BI only through short-lived signed embed tokens minted by our backend after our own permission check, with the tenant and the caller's branch list fixed inside the signed token (locked parameters or a row-level-security clause), against a BI database role that reads only reporting views; the BI secret never reaches the browser, tenants never get BI accounts on shared data, and every dashboard is proven with a two-tenant test before release. Lifetimes and names are defaults when the project has none; tenant in the signed token, server-side minting and the two-tenant test are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few fixed dashboards embedded with signed tokens and a locked tenant parameter |
| Standard | Branch scope, a reporting replica, audit, plan gating, CSP |
| Advanced | Self-service questions per tenant (sandboxing or RLS guest tokens), per-tenant schemas for large clients |

## Rules

### Minimum — always, never cut

- The browser asks our API for a dashboard by our own key (`Sales`, `Stock`); the API maps it to the BI dashboard id from a table in code, checks the user's permission, and mints the token. The client never sends a BI id or parameter value.
- Metabase static embedding: an HS256 JWT `{ resource: { dashboard: <id> }, params: { tenant_id, branch_ids }, exp }` signed with the embedding secret; both parameters are set to **Locked** in the dashboard's embedding settings (an "Editable" parameter lets the viewer change the tenant).
- Token lifetime at most 10 minutes, minted per page load; the embed URL is never stored, emailed or logged.
- Every card on an embedded dashboard filters on the locked tenant parameter; a card that ignores it shows every tenant. A two-tenant test (token for tenant A shows none of tenant B's fixture rows) runs for each dashboard before release and after every BI change.
- The BI database user reads only `Reporting.*` views over the replica, with no access to base tables, and never sees personal-data columns (phones, national ids) unless a dashboard needs them and the role permits.
- Views expose money as exact `numeric` built from minor units (`"TotalMinor"::numeric / 100` for EGP), never `float` (`backend/data/money.md`), and times converted to the tenant zone.
- The embedding secret lives in the secret store (`security/secrets.md`); a leak means rotating it in BI and our config, which invalidates every token.

### Standard — adds

- Branch-scoped users get their explicit branch list in `branch_ids` (never an empty list meaning "all"); an empty scope gets no token.
- `Content-Security-Policy: frame-src` lists only the BI host; BI runs on its own subdomain over TLS (`security/headers-cors-csrf.md`).
- The BI role has `statement_timeout` (default 30 s) and a connection limit, so one heavy dashboard cannot starve the app; BI result caching on.
- Minting is rate-limited (default 30 per minute per user) and audited with the dashboard key (`backend/data/audit-log.md`).
- Dashboards per plan come from the plan's feature list (`domains/saas/plans-limits.md`).
- Dashboard changes go through review like code; the two-tenant test is part of the release checklist.

### Advanced — adds

- Self-service exploration only with the tool's per-tenant isolation (Metabase sandboxing on its paid plans, Superset guest tokens carrying an `rls` clause built only from a validated uuid), never by giving tenants a shared database login.
- Large clients get their own schema or database connection in the BI tool.

## Edge cases

| Case | Expected behaviour |
|---|---|
| User edits `tenant_id` in the token or URL | Signature check fails; BI shows an error; no data |
| Embed URL copied and sent to someone outside | Dead after at most 10 minutes; it never contained the secret |
| A new card added without the tenant filter | The two-tenant test fails before release; until fixed the dashboard is not in the mapping table |
| Dashboard key `Payroll` requested by a user without that permission, or an unknown key | `404 DASHBOARD_NOT_FOUND` for both |
| Branch manager opens `Sales` | Token's `branch_ids` holds his branches only; totals are his branches' |
| User with an empty branch scope | No token; `404 DASHBOARD_NOT_FOUND` |
| BI server down | The iframe area shows the error state; the rest of the app unaffected |
| Tenant uses Arabic numbers and RTL | BI locale set per embed where the tool supports it; otherwise figures shown in Western digits, stated to the owner |
| Data at 100×: 50M order lines, 200 tenants opening dashboards at 9:00 | BI reads daily summary views on the replica, cached; BI role connection limit protects the primary and replica |
| Twice / parallel: the page mints two tokens | Both valid until expiry; harmless; minting rate limit stops loops |
| Embedding secret found in a frontend bundle | Treated as a breach: rotate, invalidate, check BI access logs |

## Example — Standard, Bun + Hono

```ts
import { SignJWT } from "jose"

const Secret = new TextEncoder().encode(Env.METABASE_SECRET_KEY)

const EMBEDDED: Record<string, { BiDashboardId: number; Permission: string }> = {
  Sales: { BiDashboardId: 12, Permission: "Reports.Sales.View" },
  Stock: { BiDashboardId: 15, Permission: "Reports.Stock.View" },
}

EmbedRoutes.get("/embed/:Key", Auth, RateLimit("EmbedMint", (c) => c.get("Actor").UserId), async (c) => {
  const Actor = c.get("Actor")
  const Dash = Object.hasOwn(EMBEDDED, c.req.param("Key")) ? EMBEDDED[c.req.param("Key")] : undefined
  if (!Dash || !Actor.Permissions.includes(Dash.Permission)) throw new AppError("DASHBOARD_NOT_FOUND", 404)
  const BranchIds = await BranchIdsInScope(Actor)
  if (BranchIds.length === 0) throw new AppError("DASHBOARD_NOT_FOUND", 404)
  const Token = await new SignJWT({ resource: { dashboard: Dash.BiDashboardId }, params: { tenant_id: Actor.TenantId, branch_ids: BranchIds } })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(Secret)
  await WriteAudit(db, { TenantId: Actor.TenantId, ActorId: Actor.UserId, Action: "Dashboard.EmbedMinted", EntityType: "User", EntityId: Actor.UserId, Changes: { Dashboard: [null, c.req.param("Key")] } })
  c.header("Cache-Control", "no-store")
  return c.json({ Url: `${Env.METABASE_SITE_URL}/embed/dashboard/${Token}#bordered=false&titled=false` })
})
```

`BranchIdsInScope` returns every branch of the tenant for all-branch users and the assigned ones otherwise, read through the tenant filter, so the token never relies on an empty list meaning "all". `Object.hasOwn` stops keys like `__proto__` from resolving. Each card filters on `tenant_id` and `branch_ids` (field filters wired to the view's tenant and branch columns, so a list value becomes `IN (…)`) in the BI tool's own editor, not in our code. Payload shape, locked parameters with list values and the URL fragment options are from Metabase's static-embedding docs: check them against your Metabase version.

Other stacks: Superset `POST /api/v1/security/guest_token/` with `resources` and an `rls` clause from a validated uuid; Power BI Embedded "embed for your customers" with row-level security roles and an effective identity per tenant.

## Verify

- [ ] `[M]` The two-tenant test passes for every embedded dashboard.
- [ ] `[M]` `grep -r METABASE_SECRET` finds it only in server code and the secret store, never in the frontend build.
- [ ] `[M]` A token older than 10 minutes is rejected by BI.
- [ ] `[S]` A branch manager's dashboard totals equal the in-app report for his branches.
- [ ] `[S]` The BI role cannot `SELECT` from `Orders` directly.
- [ ] `[A]` A sandboxed self-service question for tenant A returns no tenant B rows.

## Pitfalls

- **Parameter left "Editable"** → a viewer types another tenant id → lock it and test.
- **Token minted in the browser** → the secret ships in the bundle → server-side minting only.
- **One BI login per tenant on the shared database** → every tenant can write SQL over everyone → tokens or sandboxing.
- **BI on the primary with no timeout** → one dashboard slows checkout → replica, timeout, connection limit.

## Related

`backend/reporting/report-permissions.md` · `backend/reporting/read-replicas-warehouse.md` · `backend/auth/scoped-access.md` · `security/secrets.md` · `security/headers-cors-csrf.md` · `backend/data/multi-tenancy.md`
