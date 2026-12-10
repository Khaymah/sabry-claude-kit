# Extension points and plugins

- **Situation:** "every client wants something custom", "let customers add their own logic", a plugin system, hooks before and after an action, "send our orders to the client's ERP", integrations a tenant installs, scripting or formulas stored in the database, `if (TenantId === "acme")` creeping into code.
- **Skip when:** one client owns the whole deployment (change the code for them; an installed product with modules per license is `onprem/module-system.md`); only extra fields are needed (`backend/data/jsonb-columns.md` Advanced); one boolean per tenant (`domains/saas/feature-flags.md`).
- **Decision:** tenants extend the product only through data we validate (settings, custom fields, rule rows that pick one of our registered strategies) and through our public API and outgoing webhooks; code written by a tenant never runs in our process or our database. Our own extensions (integrations, optional features) register in one typed `Extensions` map with a config schema; synchronous "before" hooks are pure validators with no I/O, and everything that happens after a commit is an `Outbox` consumer whose failure never undoes the core action. Names, codes and limits are defaults when the project has none; no tenant code execution, tenant isolation and validation at save are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Per-tenant settings, custom fields and webhooks; no hooks |
| Standard | A registry of our extensions, installed per tenant with validated config, before-validators and after-consumers |
| Advanced | Third-party developers: OAuth apps, scopes, a public API and webhooks; a sandbox service only with an ADR |

## Rules

### Minimum — always, never cut

- No `eval`, `new Function`, `vm`, tenant-written SQL, tenant regexes or templates with logic. Tenant templates are logic-less placeholders, escaped (`domains/saas/white-label.md`).
- No tenant id in code branches. A need for one client becomes a setting, a flag, a rule row or an extension that any tenant could enable.
- Before building a hook, check the cheaper tools in order: a `TenantSettings` key, a custom field, a rule row choosing a registered strategy (`architecture/design-patterns.md`), an outgoing webhook (`backend/reliability/webhooks-outgoing.md`).
- Extension config is validated by that extension's Zod schema at save; unknown keys and wrong types → `400 VALIDATION_FAILED`. Secrets inside config are encrypted and write-only (`security/secrets.md`).

### Standard — adds

- `TenantExtensions (TenantId, Name, Config, SecretConfig, IsEnabled, Version)` unique on `(TenantId, Name)`; a second install → `409 EXTENSION_ALREADY_INSTALLED`.
- Hook points are named and few (`Orders.BeforeConfirm`, `Invoices.BeforeIssue`); a before-hook receives the loaded data and returns `{ Ok: true }` or field errors, has no I/O, and runs in a fixed `Order`, never install order.
- A before-hook rejection is `400 VALIDATION_FAILED` with its `Details`; an exception inside a hook fails the action (`500`, logged with the extension name) so a broken validator never lets bad data through; a kill switch disables one extension for all tenants.
- After-actions are `Outbox` consumers of registered events (`architecture/domain-events-catalog.md`): retried with backoff, dead-lettered, never inside the business transaction.
- The enabled extensions of a tenant are read once per request (snapshot), so one request never sees an extension half-enabled.
- A stored `Name` no longer in the registry is skipped with a warning and listed in the admin console; it never blocks every order of that tenant.

### Advanced — adds

- Third-party apps use OAuth with scopes, per-app rate limits and our public API (`backend/auth/oauth.md`, `backend/auth/api-keys.md`).
- Running foreign code is a separate sandbox service (own process or container, no database credentials, no network, CPU, memory and time caps) decided through the `architecture-decision` skill, never in the API process.

## Edge cases

| Case | Expected behaviour |
|---|---|
| "Add a tax card number field, only for us" | A custom field definition for that tenant; no migration, no code branch |
| "When an order is paid, send it to our ERP" | An ERP extension consuming `Orders.Paid` from the outbox; the order commits whatever the ERP does |
| Config `{ "Endpoint": 42, "Extra": true }` on install of `MinOrderValue` | `400 VALIDATION_FAILED` with `Details` for `Config.MinMinor` (missing) and one row per unknown key (`Config.Endpoint`, `Config.Extra`) |
| Tenant asks to validate SKUs with their own regex | Offered fixed validators (length, digits only, prefix list); no tenant regex, so no catastrophic backtracking |
| Before-hook needs to call the client's API (3 s) | Not allowed as a before-hook; becomes an after-consumer that flags the order for review |
| Extension disabled while orders are being confirmed | Requests that started keep their snapshot; new ones skip it |
| Attacker: tenant A sends tenant B's `TenantExtensionId` to update config | Loaded with A's `TenantId`: `404 EXTENSION_NOT_FOUND` |
| Attacker: webhook or ERP endpoint `http://10.0.0.5/admin` in config | Rejected by `SafeFetch` (`security/ssrf.md`) at save and at every call |
| Data at 100×: 5,000 tenants with 10 extensions each | Enabled set cached per tenant in-process (TTL 60 s, invalidated by `NOTIFY` with the `TenantId`); hooks are pure, so cost is O(enabled hooks) per action |
| Twice / parallel: two admins install the same extension | Unique `(TenantId, Name)`: one row, the other gets `409 EXTENSION_ALREADY_INSTALLED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const TenantExtensions = pgTable("TenantExtensions", {
  ...BaseColumns,
  TenantId: uuid("TenantId").notNull().references(() => Tenants.Id),
  Name: text("Name").notNull(),
  Config: jsonb("Config").notNull().default({}),
  SecretConfig: text("SecretConfig"),
  IsEnabled: boolean("IsEnabled").notNull().default(true),
  Version: integer("Version").notNull().default(1),
}, (T) => [uniqueIndex("TenantExtensionsUnique").on(T.TenantId, T.Name)])

type TBeforeConfirm = (Order: TOrderForHooks, Config: unknown) => { Field: string; Code: string }[]

export const Extensions = new Map<string, { ConfigSchema: z.ZodTypeAny; Order: number; BeforeConfirm?: TBeforeConfirm }>([
  ["MinOrderValue", {
    ConfigSchema: z.object({ MinMinor: z.string().regex(/^\d{1,15}$/) }).strict(),
    Order: 10,
    BeforeConfirm: (Order, Config) => {
      const { MinMinor } = Config as { MinMinor: string }
      return Order.TotalMinor < BigInt(MinMinor) ? [{ Field: "TotalMinor", Code: "too_small" }] : []
    },
  }],
])

export async function InstallExtension(TenantId: string, Name: string, Config: unknown) {
  const Def = Extensions.get(Name)
  if (!Def) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Name", Code: "invalid" }])
  const Parsed = Def.ConfigSchema.safeParse(Config)
  if (!Parsed.success) throw new AppError("VALIDATION_FAILED", 400, Parsed.error.issues.slice(0, 50).flatMap((I) => I.code === "unrecognized_keys"
    ? I.keys.map((K) => ({ Field: ["Config", ...I.path.map(String), K].join("."), Code: I.code }))
    : [{ Field: ["Config", ...I.path.map(String)].join("."), Code: I.code }]))
  const [Row] = await db.insert(TenantExtensions).values({ TenantId, Name, Config: Parsed.data }).onConflictDoNothing().returning({ Id: TenantExtensions.Id })
  if (!Row) throw new AppError("EXTENSION_ALREADY_INSTALLED", 409)
  return Row
}

export function RunBeforeConfirm(Order: TOrderForHooks, Enabled: { Name: string; Config: unknown }[]) {
  const Errors = Enabled
    .flatMap((E) => { const Def = Extensions.get(E.Name); return Def?.BeforeConfirm ? [{ Def, Config: E.Config }] : [] })
    .sort((A, B) => A.Def.Order - B.Def.Order)
    .flatMap(({ Def, Config }) => Def.BeforeConfirm!(Order, Def.ConfigSchema.parse(Config)))
  if (Errors.length) throw new AppError("VALIDATION_FAILED", 400, Errors.slice(0, 50))
}
```

`Enabled` comes from the per-request snapshot loaded with the tenant filter. Stored config is parsed again at run time, so a row saved under an older schema fails loudly instead of being trusted.

Other stacks: the same registry and table in any language; WordPress-style "actions and filters" are only for our own code, never tenant code.

## Verify

- [ ] `[M]` `grep -rnE "eval\(|new Function|from \"vm\"|TenantId === \"" Src/` finds nothing.
- [ ] `[M]` Installing with an unknown config key returns 400 with `Details`.
- [ ] `[S]` Disabling an extension mid-test leaves in-flight requests consistent; a throwing before-hook fails the action.
- [ ] `[S]` An after-consumer that keeps failing ends `Dead`; the order stays confirmed.
- [ ] `[A]` A third-party app without the `orders:read` scope gets 403 on the orders API.

## Pitfalls

- **`if (TenantId === …)` branches** → every client a fork, untestable → settings, flags, extensions.
- **Hooks doing I/O inside the transaction** → locks held while a client's API is slow → after-consumers.
- **Running tenant JavaScript "in a sandbox" in-process** → escape means every tenant's data → no tenant code, or a separate sandbox service.
- **Extension failure rolls back the order** → one client's ERP outage stops sales → outbox consumer.

## Related

`backend/data/jsonb-columns.md` · `domains/saas/feature-flags.md` · `onprem/module-system.md` · `backend/reliability/webhooks-outgoing.md` · `architecture/design-patterns.md` · `architecture/domain-events-catalog.md` · `security/ssrf.md`
