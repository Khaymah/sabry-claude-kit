# Configuration strategy

- **Situation:** "where do I put this setting", environment variable or database or constant, a value the client wants to change without a deploy, per-tenant overrides, the VAT rate or a fee in code, settings per environment, "staging is sending real SMS".
- **Skip when:** the project already has a settled configuration system; keep it and apply only the Minimum rules. Secrets handling: `security/secrets.md`; the `SystemSettings` table itself: `Stacks/Database.md` §1; rollouts: `domains/saas/feature-flags.md`.
- **Decision:** each value has exactly one home, chosen by who changes it and when: boot values (`DATABASE_URL`, `SETTINGS_ENCRYPTION_KEY`, `APP_ENV`, `PORT`) in the environment; operational settings and provider credentials in `SystemSettings`; per-tenant choices in `TenantSettings`, overriding a declared global default inside platform bounds; rates and legal values that apply to documents in an effective-dated table; rollout switches in feature flags; values only a code change should change as constants. Every setting is declared in a registry with schema, bounds, default and edit permission, and read through one typed function from memory. The owner's stated homes and the project's existing ones win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Env for boot values, `SystemSettings` for the rest, a registry with bounds |
| Standard | `TenantSettings` overrides, effective-dated rate tables, per-request snapshot, audit of changes |
| Advanced | Scheduled setting changes, config export and import between environments, drift checks |

## Rules

### Minimum — always, never cut

| Value | Home |
|---|---|
| Needed before the database is reachable | Environment, parsed once in `Config/Env.ts` |
| Provider keys, SMTP, limits, texts, business toggles for the whole platform | `SystemSettings` (secrets encrypted, write-only) |
| A choice each tenant makes (invoice footer, low-stock threshold, working days) | `TenantSettings`, bounded by a platform maximum |
| A rate or legal value that a stored document uses (VAT, withholding, commission) | Dated rows (`TaxRates` with `EffectiveFrom`), the document stores the rate it used |
| Gradual rollout, beta, kill switch | Feature flag with an owner and a removal date |
| Protocol facts, enum lists, algorithm constants | Code constant |

- `Bun.env` is read only in `Config/Env.ts`; everything else calls `GetSetting` or `GetTenantSetting`.
- Every key has a Zod schema with bounds (`MaxItemsPerOrder` 1–500), so a typo like `50000` is rejected at save with `400 VALIDATION_FAILED`.
- A tenant cannot set a value outside the platform bound for that key; the bound is part of the registry, not the UI.
- Never one "current VAT rate" setting reused to recompute old invoices (`domains/billing/vat-egypt.md`).

### Standard — adds

- Resolution order is one function: tenant override, then global setting, then registry default.
- A request or job reads its settings once at the start (snapshot), so one checkout never sees two values of one key.
- Tenant-editable keys are a declared subset; platform keys are editable only by staff with the key's permission.
- Every change writes history with who, when, old and new value (never the value for secrets) and triggers `NOTIFY` on the `system_settings` channel (`pg_notify('system_settings', Key)`, `Stacks/Database.md`) so every instance reloads.
- Each environment has its own database and so its own settings; a production copy into staging scrubs secrets and sets providers to sandbox mode.

### Advanced — adds

- Planned changes are dated rows (`EffectiveFrom`) instead of someone editing the value at midnight.
- Non-secret settings export to JSON for review and import into another environment; secrets are re-entered.

## Edge cases

| Case | Expected behaviour |
|---|---|
| VAT rate changes from 2027-01-01 (example date) | New `TaxRates` row from a reviewed migration; invoices dated before keep their stored rate; the boundary uses the tenant-local date (`DayBounds`, Africa/Cairo) |
| Tenant sets `LowStockThreshold` to 10,000,000 when the bound is 100,000 | `400 VALIDATION_FAILED` with `Details: [{ Field: "LowStockThreshold", Code: "too_big", Params: { Max: 100000 } }]` |
| Free-shipping threshold kept in an env var | Moved to `SystemSettings`: it changes without a deploy and its history is audited |
| PATCH with a key not in the registry | `400 VALIDATION_FAILED`; nothing stored |
| Attacker: tenant A sends `TenantId` of B in the settings body | Tenant comes from the session; the body field is stripped; A's settings change, B's do not |
| Attacker: tenant admin tries to edit a platform key such as `Payments.Paymob.ApiKey` | Not in the tenant-editable set: `403`; staff-only route |
| Stored tenant value from an older shape (`"true"` where a boolean is expected) | Fails the key's schema on read: logged with the key (never the value), the global default is used, the tenant's pages keep working; a migration rewrites the old shape |
| Key removed from the registry but rows remain | Ignored on read, reported by a startup check, deleted by a migration |
| Staging restored from production | Secrets scrubbed, `*.Mode` set to `Sandbox`; staging cannot send real SMS or charge cards |
| Data at 100×: 5,000 tenants × 30 settings | `TenantSettings` loaded once per tenant into an in-process LRU (TTL 60 s, invalidated by `NOTIFY` carrying the `TenantId`); never a query per `GetTenantSetting` call |
| Twice / parallel: two admins save settings at the same moment | Each save is one atomic per-key `jsonb_set` (`SetSettingKey`): different keys both land; the same key ends with the later value and both changes are in the history |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const TENANT_SETTINGS = {
  LowStockThreshold: { Schema: z.number().int().min(0).max(100_000), Global: "Inventory.LowStockThreshold", Default: 5 },
  InvoiceFooter: { Schema: z.string().trim().max(500), Global: "Billing.InvoiceFooter", Default: "" },
  WorkingDays: { Schema: z.array(z.number().int().min(0).max(6)).max(7), Global: "Calendar.WorkingDays", Default: [0, 1, 2, 3, 4] },
} as const satisfies Record<string, ITenantSettingDefinition>

type TTenantKey = keyof typeof TENANT_SETTINGS
const TenantCache = new LRUCache<string, Record<string, unknown>>({ max: 10_000, ttl: 60_000 })

async function LoadTenantDoc(TenantId: string) {
  const Hit = TenantCache.get(TenantId)
  if (Hit) return Hit
  const [Row] = await db.select({ Data: TenantSettings.Data }).from(TenantSettings).where(eq(TenantSettings.TenantId, TenantId))
  const Doc = (Row?.Data ?? {}) as Record<string, unknown>
  TenantCache.set(TenantId, Doc)
  return Doc
}

export async function GetTenantSetting<K extends TTenantKey>(TenantId: string, Key: K): Promise<z.infer<(typeof TENANT_SETTINGS)[K]["Schema"]>> {
  const Def = TENANT_SETTINGS[Key]
  const Doc = await LoadTenantDoc(TenantId)
  if (Object.hasOwn(Doc, Key)) {
    const Parsed = Def.Schema.safeParse(Doc[Key])
    if (Parsed.success) return Parsed.data
    Logger.warn({ TenantId, Key }, "invalid tenant setting, using global")
  }
  const Global = Def.Schema.safeParse(GetSetting(Def.Global))
  return Global.success ? Global.data : Def.Default
}

await Sql.listen("TenantSettings", (TenantId) => TenantCache.delete(TenantId))
```

The global keys and their bounds are declared in the `SystemSettings` registry (`Stacks/Database.md` §1); writes go through the `SetSettingKey` pattern of `backend/data/jsonb-columns.md`, with `SELECT pg_notify('TenantSettings', $1)` in the same transaction, which Postgres delivers only on commit. `Sql` is the postgres.js client behind Drizzle (`listen` keeps its own connection); the logged line names the key, never the value.

Other stacks: Laravel `config()` for code constants plus a settings table for runtime values; .NET `IOptions` for boot values only.

## Verify

- [ ] `[M]` `grep -rn "Bun.env\|process.env" Src/ | grep -v Config/Env.ts` finds nothing.
- [ ] `[M]` Saving a setting outside its bounds returns 400 and stores nothing.
- [ ] `[S]` Changing a tenant setting on one instance is visible on a second instance within a second.
- [ ] `[S]` An invoice issued before a rate change shows its stored rate after the change.
- [ ] `[A]` Exported settings JSON contains no secret values.

## Pitfalls

- **Business values in env vars** → a deploy for every price change, no audit → `SystemSettings`.
- **A query per setting read** → hundreds of queries per request → in-memory cache with `NOTIFY`.
- **Tenant overrides without platform bounds** → one tenant sets a limit that hurts everyone → bounds in the registry.
- **Overwriting a rate in place** → old documents recomputed wrongly → dated rows and stored rates.

## Related

`Stacks/Database.md` §1 · `security/secrets.md` · `domains/saas/feature-flags.md` · `backend/data/jsonb-columns.md` · `domains/billing/vat-egypt.md` · `devops/staging-environment.md`
